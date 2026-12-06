// 规则卡证据的写侧收敛：只服务于"把卡写到持久层之前"这一刻。
//
// 为什么单独成文件：旧 settings-CAS 路径（lib/rules-layout.ts）与 SQLite 写路径
// （lib/lesson-db.ts 的 saveRulesNow）必须用**同一套**上限。此前它只挂在旧路径上，
// 于是 SQLite 的 evidence 随每次 report 无界增长；把实现留在 rules-layout 会让
// lesson-db 反向依赖"旧设置面"，现在两边都只依赖这一份。

import type { RuleCard, RuleEvidence } from "./lesson-store.ts";
import { fieldOf, isRecord, truncateCodePoints } from "@jayyuen66/dsh-plugin-shared/tool";

/** 单条证据 detail 的字符上限（按码点计，见 shared 的 truncateCodePoints）。 */
export const MAX_EVIDENCE_DETAIL_CHARS = 400;
/** 每规则保留的证据条数上限（只留最近这几条）。 */
export const MAX_EVIDENCE_ENTRIES = 5;
/** 每卡单独保留的蒸馏批次键上限。证据会按 5 条裁，幂等键不能跟着被挤掉；但键本身
 *  也要有界（一条批次键 64 位十六进制，32 条约 2 KiB），超过窗口的极旧批次仍会被
 *  当作新批次——这是与证据窗口同一类有界保留取舍。 */
export const MAX_DIGEST_KEYS = 32;

// 按码点截断的实现已收进 shared 的 `@jayyuen66/dsh-plugin-shared/tool`：detail 可能含
// 代理对（emoji 等），按 UTF-16 码元切会把截断点落在代理对中间，写到磁盘成孤立代理项
// （非法 Unicode，读回即显示为替换符）。

/** 单条证据的收敛：detail 超限时截断并补省略号，其余字段原样。 */
function capEvidenceEntry(entry: unknown): unknown {
  if (!isRecord(entry)) {
    return entry;
  }
  const detail = fieldOf(entry, "detail");
  if (typeof detail !== "string") {
    return entry;
  }
  const cappedText = truncateCodePoints(detail, MAX_EVIDENCE_DETAIL_CHARS);
  return cappedText === detail ? entry : { ...entry, detail: `${cappedText}…` };
}

/** 单条坏行的收敛：只替换 evidence，行本身的其余字段与身份原样。 */
function capDroppedRow(row: unknown): unknown {
  if (!isRecord(row)) {
    return row;
  }
  const evidence = fieldOf(row, "evidence");
  if (!Array.isArray(evidence)) {
    return row;
  }
  return {
    ...row,
    evidence: (evidence as readonly unknown[])
      .slice(-MAX_EVIDENCE_ENTRIES)
      .map((entry) => capEvidenceEntry(entry)),
  };
}

/**
 * 归一不了的行在写回前仍按同一条证据上限收敛。
 *
 * 好卡走 capEvidence，坏行此前原样整段回写，于是「evidence 是唯一无界字段」这条约束在
 * 坏行上失效：一条携带大段转储的坏行会跟着每一次 CAS 写被重新序列化，写放大与写侧
 * 截断的目的（防止 patch 文档超限被 provider 拒绝）都会重新出现。收敛只动 evidence
 * 数组里的条数与 detail，行的其余字段与身份保持原样——坏行仍按原样保留，等待人工修复。
 * 不按 ts 排序：坏行的字段语义未知，重排等于替用户改写数据。
 * @param rows load() 交出的 droppedRows 原文
 * @returns evidence 已收敛的新数组（不改入参；evidence 不是数组的行原样返回）
 */
export function capDroppedRowEvidence(rows: readonly unknown[]): unknown[] {
  return rows.map((row) => capDroppedRow(row));
}

/** `digestKeys` 的裁剪补丁：有值才落键，避免给每张卡都写一个 undefined 字段。 */
function digestKeysPatch(card: RuleCard): Pick<RuleCard, "digestKeys"> {
  const digestKeys =
    card.digestKeys === undefined ? undefined : card.digestKeys.slice(-MAX_DIGEST_KEYS);
  return digestKeys === undefined ? {} : { digestKeys };
}

/**
 * 持久化前的证据收敛：detail 截断 + 只留最近 N 条。
 *
 * 为什么要放在写入这一步：规则卡是规则库里唯一会随命中次数无界增长的字段；
 * 存量库与 SQLite 的整卡 payload 都靠这一层在落盘前收敛。读侧照旧全量解析、
 * 不做二次改写——收敛只发生在写到磁盘那一刻。
 * @param cards 本次要写的规则卡
 * @returns 证据已收敛的新数组（不改入参）
 */
export function capEvidence(cards: readonly RuleCard[]): RuleCard[] {
  const out: RuleCard[] = [];
  for (const card of cards) {
    // "最近 N 条"以 ts 为准：写入侧按上报方的 ts 追加（时钟回拨、乱序上报），
    // mergeFragment 又会把另一张卡（往往更旧）的证据整段并到尾部——数组不保证有序，
    // 直接取尾部可能留下的恰是最旧的几条。排序只作用在副本上，不改入参。
    const kept = [...card.evidence]
      .toSorted((left, right) => left.ts - right.ts)
      .slice(-MAX_EVIDENCE_ENTRIES);
    const evidence: RuleEvidence[] = [];
    for (const row of kept) {
      const cappedText = truncateCodePoints(row.detail, MAX_EVIDENCE_DETAIL_CHARS);
      const cappedRow: RuleEvidence = {
        ts: row.ts,
        source: row.source,
        // 截没截以截断结果为准，不用两种长度规则各判一次：判据按 UTF-16 码元、
        // 截断按码点，含代理对的文本会出现"没截断却补了省略号"的假截断。
        detail: cappedText === row.detail ? row.detail : `${cappedText}…`,
      };
      if (row.signature !== undefined) {
        cappedRow.signature = row.signature;
      }
      if (row.digestKey !== undefined) {
        cappedRow.digestKey = row.digestKey;
      }
      evidence.push(cappedRow);
    }
    // 卡本身：新对象（不改入参），其余字段原样。`digestKeys` 与 evidence 分开裁剪：
    // 只留最近的批次键，不能因为证据只留 5 条就把幂等键一起丢掉。
    out.push({ ...card, evidence, ...digestKeysPatch(card) });
  }
  return out;
}
