// lesson-jsonl：教训**事件流水**的写到磁配置内容（cache 里那一条 JSONL 的追加与读取）。
//
// 为什么从 lib/lesson-store.ts 拆出来：流水与规则库是两块存放位置、两套失败纪律——流水是
// dsh 定位的"可丢弃派生数据"（单写者追加，任何一步失败只日志，绝不让守卫热路径抛穿），
// 规则库是设置命名空间里的 CAS 写（失败要回 PERSIST_FAILED 回执）。两件事写在一个文件里时，
// 写到磁盘这层的返回路径只因"同文件另有一半人用"而挂着 export，`fallow --production` 因此把它们
// 判成「只被测试养着的导出」；拆开之后每枚都有真实生产消费者（lesson-store 的 report /
// recentLessons / lessonsCount），测试也按这层边界直接取用。
//
// 内容零截断是这层的承诺：`maxBytes` 只是磁盘保险丝（0 = 不设上限），裁尾那一步在
// lib/jsonl-fuse.ts，判据本体在 shared/lib/jsonl.ts，与同类实现同源。
//
// 写入不再是不加锁的 append：走 jsonl-fuse 的 `appendUnderFuse`——「先裁后写」在同一把跨进程
// 锁里（裁剪的读改写与别的进程的追加曾互相覆盖，见该文件头），本层只负责行边界与失败日志。

import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isRecord, errorText, isEnoent } from "@jayyuen66/dsh-plugin-shared/tool";
import { appendUnderFuse, trimUnderFuse } from "./jsonl-fuse.ts";

/** JSONL 单行容错解析：坏行/非对象 → null（供 readJsonl 计 bad）。 */
function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 目录在不在：交给 statSync 的 ENOENT 判断，不用单独 import existsSync。 */
function existsDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** JSONL 追加（容错：路径/建目录/裁剪/追加任一失败只日志不抛——热路径不许炸宿主）。
 *
 *  写到磁盘那一笔交给 `appendUnderFuse`：同一个临界区里先裁后写（跨进程串行，见 jsonl-fuse.ts）。
 *
 *  每条记录**前**补一个换行：文件尾已是换行时它落成一个空行（读侧按 trim 忽略），是半行
 *  （崩溃、ENOSPC 半写、外部编辑留下的残行）时正好把残行封口——新记录因此永远自成一行，
 *  不会与残行拼成一条坏行被整条丢掉。不先读文件尾部那个字节，是因为那需要 openSync +
 *  readSync（fd 读），而本仓 no-sync 的同步读白名单只列到 readFileSync/readSync 那一组，
 *  openSync/closeSync 不在其中；多一个字节换掉一次同步打开，这笔账划算。 */
export function appendJsonl(file: string, row: object, maxBytes: number): void {
  try {
    const dir = path.dirname(file);
    if (!existsDir(dir)) {
      // 目录按仅属主可进建（0o700）：流水里是工具错误原文、命令串与路径，目录面对
      // 同机其他用户收紧一档；已存在的目录不动（mode 只在创建时生效）。
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    appendUnderFuse(file, `\n${JSON.stringify(row)}\n`, maxBytes);
  } catch (error) {
    // gates-allow: 流水是派生数据，热路径不许抛穿；失败只交日志
    console.error(`[lesson-loop] lesson append failed: ${errorText(error)}`);
  }
}

/** 独立裁尾（设置项调低时由 LessonStore 触发）。
 *
 *  与 appendJsonl 同一条磁盘保险丝；没有这次触发时，只有下一条教训写入才会裁剪，
 *  "把上限调小"会一直等到下一次上报才生效。错误出口在调用方
 *  {@link LessonStore.setMaxLessonsBytes}（只日志、不抛给设置回调）。 */
export function trimJsonl(file: string, maxBytes: number): void {
  trimUnderFuse(file, maxBytes);
}

/** 上次读到的坏行数（按文件）：坏行数没变就不再重复 warn。
 *  没有这一层，一张永久坏掉的行会跟着 /stats 轮询每次全量读都刷一条——
 *  那是把"这里出过事"变成日志噪声，读的人反而找不到真正变化的那一次。 */
const lastBadCount = new Map<string, number>();

/** 上次读失败（非 ENOENT）的错误摘要（按文件）：错误没变就不重复 warn。
 *  **读成功即清**：去重表达的是"同一次故障只报一次"，不是"同一类故障一生只报一次"——
 *  权限收紧又恢复、磁盘满了又满，是两次事故，第二次必须能再报出来。 */
const lastReadError = new Map<string, string>();

/** 解析结果缓存：流水是**追加写**的（appendJsonl 每次改 size；唯一的整文件重写是保险丝
 *  裁尾，也必然改 size）。键三件套（size / mtimeMs / ctimeMs）全部取自**读取前那一次**
 *  stat：任何一次写入（追加、裁尾、外部原地重写、cp -p 恢复）都会改掉其中至少一位，
 *  键不再对应就白读一遍整份流水——白读只费一次解析，键对应错才会把旧解析结果当成当前
 *  流水（把"同长度同 mtime 的原地替换"读成旧内容，且无任何告警），所以宁可多读。
 *  ctimeMs 专防"内容换了、长度与 mtime 都被保留"的恢复/替换（ctime 不可由用户态保留）；
 *  mtimeMs 只做"同长度不同内容"这一档的旁证。上限 8 份：一个进程只有本包这一份流水，
 *  多出来的是测试里的临时文件，不随工程数增长。 */
const parseCache = new Map<
  string,
  { size: number; mtimeMs: number; ctimeMs: number; rows: Record<string, unknown>[] }
>();
const PARSE_CACHE_MAX = 8;

/** 记一份解析结果（超上限按插入序淘汰最旧的）。 */
function rememberParse(
  file: string,
  size: number,
  mtimeMs: number,
  ctimeMs: number,
  rows: Record<string, unknown>[],
): void {
  if (parseCache.has(file)) {
    // 键已存在（同一文件追加/裁尾后重新解析）：先删再 set 才把它挪到插入序队尾——
    // Map.set 对已有键不改顺序，那个文件会一直停在旧位置，成为下一轮淘汰的牺牲品。
    parseCache.delete(file);
  } else if (parseCache.size >= PARSE_CACHE_MAX) {
    // 腾一格：Map 保持插入序，首个键就是最旧的。只有**新增键**才需要腾——否则满表时
    // 一次同文件刷新会白白牺牲另一个文件的缓存。
    const [oldest = file] = parseCache.keys();
    parseCache.delete(oldest);
  }
  parseCache.set(file, { size, mtimeMs, ctimeMs, rows });
}

/** 文件消失（或从未存在）时清掉按路径留下的全部状态：流水被删后若以同样的大小与
 *  mtime 重新出现（cp -p、快照恢复、同一毫秒内的原地重写），残留的解析缓存与坏行
 *  计数会把已删除/已替换的内容当成当前流水。 */
function forgetFile(file: string): void {
  parseCache.delete(file);
  lastBadCount.delete(file);
  lastReadError.delete(file);
}

/** 非 ENOENT 的读失败：按文件去重后 warn 一次（错误没变不重复刷）。权限不足、目录
 *  被删、EBUSY、磁盘故障若与"确实没有流水"同形（都表现成 0 条），数据可见性事故
 *  会被掩盖——"读不到"与"没有"必须分得开。 */
function warnReadFailure(file: string, error: unknown): void {
  const summary = errorText(error);
  if (lastReadError.get(file) === summary) {
    return;
  }
  lastReadError.set(file, summary);
  console.warn(`[lesson-loop] lesson ledger unreadable (${summary}): ${file}`);
}

/** 整份文本 → 好行数组 + 坏行数（坏行跳过，逐行容错）。 */
function parseLedger(text: string): { rows: Record<string, unknown>[]; bad: number } {
  const rows: Record<string, unknown>[] = [];
  let bad = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      const parsed = parseJsonLine(trimmed);
      if (parsed === null) {
        bad += 1;
      } else {
        rows.push(parsed);
      }
    }
  }
  return { rows, bad };
}

/**
 * 读整个 JSONL（容错；坏行跳过，计数变化时才 warn；未变则复用上一次的解析结果）。
 *
 * 失败纪律：文件不存在（statSync 或 readFileSync 的 ENOENT）静默返回空表并清掉该路径的
 * 缓存状态；其余 IO 错误 warn 一次（按文件去重，读成功即清）后返回空表。**判"不存在"
 * 用 statSync 的 ENOENT 而不是 existsSync**：后者对 EACCES/EBUSY/ENOTDIR 同样返回 false，
 * 会把"读不到"洗成"真的没有"，而本文件的失败纪律恰恰要求这两者分开。返回的**数组**是
 * 本次的新拷贝，可自由处置；行对象与缓存共享，调用方只读不写——改行会污染缓存，后续
 * 所有命中（recentLessons / lessonsCount / 其他调用方）都会读到被改脏的数据（此为公开
 * 边界上的约定，非实现细节）。
 */
export function readJsonl(file: string): readonly Readonly<Record<string, unknown>>[] {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch (error) {
    if (isEnoent(error)) {
      forgetFile(file);
      return [];
    }
    warnReadFailure(file, error);
    return [];
  }
  const cached = parseCache.get(file);
  if (
    cached !== undefined &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs
  ) {
    // 数组浅拷贝一份数组：缓存里的那份只许本层改，行对象共享（见函数 JSDoc）。
    // 缓存命中同样是"读成功"：上一次非 ENOENT 的读故障若不清闩，权限恢复后的第二次
    // 事故会被静默吞掉（stat 成功不算读成功——路径是目录时 stat 成功、read 才 EISDIR）。
    lastReadError.delete(file);
    return [...cached.rows];
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    // 读取途中被删（statSync 之后、readFileSync 之前）与"从未存在"同待遇。
    if (isEnoent(error)) {
      forgetFile(file);
      return [];
    }
    warnReadFailure(file, error);
    return [];
  }
  // 读成功 = 上一次读故障已恢复：清掉去重记录，下次再犯同样的错误必须能再报一次。
  lastReadError.delete(file);
  const { rows, bad } = parseLedger(text);
  // 两个判据各求值一次（写成一条 && 表达式时，"没有坏行"的那次读会让第二个判据整条
  // 短路掉，覆盖门禁100% 的分支规则下会留一个永远不执行的操作数）。
  const previousBad = lastBadCount.get(file);
  if (bad > 0 && previousBad !== bad) {
    console.warn(`[lesson-loop] ${bad} malformed lesson line(s) skipped in ${file}`);
  }
  lastBadCount.set(file, bad);
  rememberParse(file, stats.size, stats.mtimeMs, stats.ctimeMs, rows);
  return [...rows];
}
