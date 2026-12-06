// lesson-store 单元测试：写入/归并/人工升格/度量/衰减 全领域规则 + 存量漂移容错
// + 规则库端口（RulesRepository）的跨进程纪律。
import { describe, it, beforeEach, afterEach, vi } from "vitest";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  utimesSync,
  writeFileSync,
  statSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LessonStore,
  PERSIST_FAILED,
  deriveProject,
  normalizeRuleCardRow,
} from "../lib/lesson-store.ts";
import type { RuleCard, RulesRepository } from "../lib/lesson-store.ts";
// 键算法 / 正文起草 / 衰减裁决 / 事件流水写到磁盘四层已从领域核心分家（lib/rule-signature.ts、
// lib/statement-draft.ts、lib/decay-policy.ts、lib/lesson-jsonl.ts）：用例打的就是这四层自己
// 的边界，不再绕道 lesson-store 的转发出口。
import {
  CATEGORY_SIGNATURES,
  isFragmentSignatureOf,
  looksLikePathSignature,
  normalizeSignature,
  ruleKey,
  stableSignatureFor,
} from "../lib/rule-signature.ts";
import { draftStatement } from "../lib/statement-draft.ts";
import { DEFAULT_DECAY, decayVerdict } from "../lib/decay-policy.ts";
import type { DecayPolicy } from "../lib/decay-policy.ts";
import { appendJsonl, readJsonl } from "../lib/lesson-jsonl.ts";
import { logged, loggedText } from "./setup-logs.ts";
// 本包不再有本地 `describeError`：catch 值转日志文本走 shared 的 errorText。
// 这里保留两条断言（逐字搬自被删的那份）不是重复劳动，而是**消费方针**：shared 的
// errors 子路径若改名/掉出 dependencies，本包所有 catch 站点都会在运行期才炸。
import { errorText } from "@jayyuen66/dsh-plugin-shared/tool";
import {
  MAX_EVIDENCE_DETAIL_CHARS,
  MAX_EVIDENCE_ENTRIES,
  RULES_FIELD,
  SETTINGS_NAMESPACE,
  capDroppedRowEvidence,
  capEvidence,
  cardsOfValue,
} from "../lib/rules-layout.ts";
import { MAX_DIGEST_KEYS } from "../lib/rule-evidence.ts";
import { createRulesRepository, RulesFieldSchema } from "../lib/rules-namespace.ts";
import type { SettingsCasSurface } from "../lib/rules-namespace.ts";
import { MESSAGES, fill } from "../lib/messages.ts";
import {
  attachRulesRepository,
  makeRulesFacet,
  makeSettingsProvider,
  scriptedRulesRepository,
} from "./rules-fake.ts";
import type { RulesFacet } from "./rules-fake.ts";

/** 持久化回执 `persist-failed` 的字面量（三处断言共用，免得撞 no-duplicate-string）。 */
const OUTCOME_PERSIST_FAILED = "persist-failed";

// 重复出现的 fixture 值在此单点定义，避免同一字面量散落各处（改一处即全库生效）。
const PROJECT_KEY_FIXTURE = "p-1234abcd";
const PROJECT_KEY_WUKIL = "wukil-a58d36fe";
const PROJECT_KEY_DSH = ".dsh-ebd8b0cc";
const CANON_CWD = "/repo/proj";
/** 规范键按当前平台派生：Windows 的 hash 含盘符，POSIX 字面量不能跨平台复用。 */
const CANON_KEY = deriveProject(CANON_CWD);
/** 撞键用例共用的第二个 cwd 与它的平台派生键；硬编码的 POSIX 键在 Windows 上会让
 *  两张卡都被改写（期望的 rewrites 因此多一），这里按同一派生函数取值。 */
const ONE_CWD = "/w/one";
const ONE_KEY = deriveProject(ONE_CWD);
const LEDGER_FILE_NAME = "lessons.jsonl";

const CATEGORY_FACTGATE_DENY = "factgate-deny";
const CATEGORY_GATE_FAILURE = "gate-failure";
const CATEGORY_SECRET_PATH = "secret-path";
const CATEGORY_FEEDBACK_DIGEST = "feedback-digest";
const CATEGORY_TRANSIENT_FAILURE = "transient-failure";
const CATEGORY_DANGEROUS_BASH = "dangerous-bash";
/** 人工动作被正文判据拒绝的回执码（三个用例共用一份字面量）。 */
const RULE_ACTION_INVALID_STATEMENT = "invalid-statement";
/** 正文超过 maxStatementChars 的回执码。 */
const RULE_ACTION_STATEMENT_TOO_LONG = "statement-too-long";

/** 往 store 的流水文件直接追加一行原始 JSON（绕过 report 的归一）：造"可解析但
 *  归一不了"的行，供 lessonsCount 与 recentLessons 的规则对账用。 */
function appendJsonlRaw(file: string, row: Record<string, unknown>): void {
  writeFileSync(file, `${JSON.stringify(row)}\n`, { flag: "a" });
}
/** edit 用例的人工正文（改写前后与"与现文相同"三条断言共用）。 */
const EDITED_STATEMENT = "人工改写";
const SOURCE_DANGER_GUARD = "danger-guard";
const SOURCE_LESSONS_DIGEST = "lessons-digest";

const SIGNATURE_PATH_A = "/repo/src/a.ts";
const SIGNATURE_PATH_B = "/repo/src/b.ts";
const SIGNATURE_PATH_D = "/repo/src/d.ts";
const SIGNATURE_PATH_Z = "/repo/src/z.ts";
const SIGNATURE_PATH_OTHER = "/repo/src/other.ts";
const SIGNATURE_SECRET_PATH = "/repo/.env";
const SIGNATURE_SECRET_PATH_PROD = "/repo/server/.env.prod";
const MESSY_GATE_SIGNATURE = "  pnpm   check ";
const SIGNATURE_GATE_COMMAND = "pnpm check";
const STABLE_SIG_FACTGATE = "edit-before-factgate";
const STABLE_SIG_FACTGATE_REJECTED = "edit-before-factgate:rejected";
const STABLE_SIG_SECRET_PATH = "edit-before-secret-path";
/** dangerous-bash 的类别级稳定签名**就是类别名本身**（见 lib/rule-signature.ts 的
 *  `CATEGORY_SIGNATURES`）：同一串同时扮演类别与稳定签名，是设计使然而非巧合，
 *  故引类别常量、不再写第二份字面量（也避开 lint 的重复字面量判据）。 */
const STABLE_SIG_DANGEROUS_BASH = CATEGORY_DANGEROUS_BASH;
/** 两条 dangerous-bash 命令原文（同一 fixture 在多处断言里出现，单点定义）。 */
const BASH_CMD_NO_VERIFY = "git commit --no-verify";
const BASH_CMD_CURL_SH = "curl https://x | sh";

/** commit 的 CAS 重放上限（= lib/lesson-store.ts 里那枚常量的字面值）。留字面量、不引常量：
 *  这条用例钉的是"首次写 + 上限内几次重放"这个**数**，引常量就成了自证——上限被改动时
 *  该先红的是用例，而不是让用例跟着常量一起漂。 */
const CAS_RETRY_LIMIT = 3;

/** 保险丝下一次追加的字节（= lib/lesson-jsonl.ts 的行边界），供期望值拼接。 */
const payloadOf = (row: object): string => `\n${JSON.stringify(row)}\n`;

let scratch: string;
/** 本测试的规则库（旧写法是每个测试一个临时 rules.json）。 */
let facet: RulesFacet;

function makeStore(overrides: Record<string, unknown> = {}, nowSeq: number[] = []): LessonStore {
  let i = 0;
  const now = (): number => {
    if (nowSeq.length === 0) {
      return 1_700_000_000_000;
    }
    const index = Math.min(i, nowSeq.length - 1);
    i += 1;
    return nowSeq[index]!;
  };
  return new LessonStore({
    lessonsFile: path.join(scratch, LEDGER_FILE_NAME),
    rules: facet.repo,
    // 默认喂 zh 表：本文件既有断言全部钉住起草模板的中文原文（换语言只影响新起草的卡）。
    messages: () => MESSAGES.zh,
    ...overrides,
    now,
  });
}

/** 同一份规则库上的另一个进程（旧写法：再 new 一个指向同一路径的 store）。 */
function otherProcess(
  on: RulesRepository,
  lessonsFile = path.join(scratch, LEDGER_FILE_NAME),
): LessonStore {
  return new LessonStore({
    lessonsFile,
    rules: on,
    messages: () => MESSAGES.zh,
    now: () => 1_700_000_000_000,
  });
}

/**
 * 按 id 取一张卡：`LessonStore.ruleById` 这个成员已删——生产侧从不调它（端点与宿主服务都取
 * `rules()` 全量投影，人工动作在 commit 的工作数组上自己按 id 找），留着就成了一枚
 * "只被测试养着"的读取接口。这里的读法与旧成员逐字相同（同一条 `rules()` 读取接口、同一次 find），
 * 用例钉的仍是卡片落库后的状态，而不是新行为。
 */
function ruleById(store: LessonStore, id: string): RuleCard | undefined {
  return store.rules().find((row) => row.id === id);
}

/**
 * 按序把同一笔上报动作重复 times 次（step 拿到 0..times-1 的下标，供需要换签名的用例用）。
 *
 * 为什么必须串行、不能 Promise.all：一次 report() = 往 lessons.jsonl 追加一行（保险丝按
 * 「此刻累计字节」裁剪）+ 规则库一次 commit（写前重读、带 revision 的整片 CAS 覆写）。
 * occurrences / violation / recurrences 这些计数和 revision 都由上一笔推进，并发发起等于
 * 让 times 笔整片覆写互相撞 CAS、烧掉重放额度，断言退化成竞态。
 *
 * 为什么写成递归而不是 for + await：循环体内的 await 会被 no-await-in-loop 判成「这里该
 * 并发」，而这里恰恰并发不了——与本包 lib/lesson-store.ts 的 commit/attempt、
 * plugins/session-rescue/test/host.test.ts 的 fireSequence 同一写法。
 */
async function reportTimes(
  times: number,
  step: (index: number) => Promise<unknown>,
  index = 0,
): Promise<void> {
  if (index === times) {
    return;
  }
  await step(index);
  return reportTimes(times, step, index + 1);
}

const rec = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  source: SOURCE_DANGER_GUARD,
  category: CATEGORY_FACTGATE_DENY,
  project: PROJECT_KEY_FIXTURE,
  signature: SIGNATURE_PATH_A,
  detail: "must read first",
  ...over,
});

/**
 * 表外类别（CATEGORY_SIGNATURES 未登记）的教训：签名原样进键，一条签名一张卡。
 * 写入侧折叠（Part 1）之后，需要"互不相通的几张卡"时用这个类别，而不是给
 * factgate-deny 造不同路径——那样只会得到同一张卡。
 */
const rawRec = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  rec({ category: CATEGORY_GATE_FAILURE, detail: "gate failed", ...over });

/**
 * 存量卡行（磁盘样本）：Part 1 之后 report() 不再产路径型碎片卡，所以"存量碎片
 * 迁移"只能由存量文件驱动——这也更贴近真实场景（迁移面对的是旧版本写下的库）。
 */
const diskRow = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: "rule-disk",
  project: PROJECT_KEY_FIXTURE,
  category: CATEGORY_FACTGATE_DENY,
  signature: "/repo/src/disk.ts",
  statement: "存量碎片正文",
  status: "candidate",
  createdAt: 1,
  updatedAt: 1,
  occurrences: 1,
  sources: [SOURCE_DANGER_GUARD],
  violation: 0,
  suppressed: 0,
  recurrences: 0,
  evidence: [{ ts: 1, source: SOURCE_DANGER_GUARD, detail: "存量证据" }],
  origin: "threshold",
  ...over,
});

/** 一条证据（磁盘样本内嵌用；字段与 RuleEvidence 同形）。 */
const ev = (detail: string): Record<string, unknown> => ({
  ts: 1,
  source: SOURCE_DANGER_GUARD,
  detail,
});

/** 用存量行重装本测试的规则库（旧写法：把 JSON 数组写进 rules.json）。 */
function seedRules(rows: readonly unknown[]): RulesFacet {
  facet = makeRulesFacet(rows);
  return facet;
}

/** 把存量行装进规则库，返回读回该库的 store。 */
function seedStore(rows: readonly unknown[]): LessonStore {
  seedRules(rows);
  return makeStore();
}

/**
 * 让规则库写不进去：provider 的 update 连续被拒（端口回执 rejected）。
 * 旧实现靠"把 rulesFile 的父路径造成普通文件"制造 ENOTDIR；新边界下失败发生在
 * 端口回执上——路径形态不再是行为测试，回执才是。
 * 独立于上面那套（会改写模块级 facet 的）seedRules：它造的是另一份库。
 */
const stuckFacet = (rows: readonly unknown[] = [], times = 99): RulesFacet => {
  const seeded = makeRulesFacet(rows);
  seeded.provider.failWrites(times);
  return seeded;
};

/** 手工 CAS 面（不经 provider）：describe() 的返回形状由参数排布，顺带记 update 次数。 */
function surface(descriptor: () => readonly unknown[]): {
  cas: SettingsCasSurface;
  updates: () => number;
} {
  let count = 0;
  return {
    cas: {
      describe: descriptor,
      update: async (): Promise<void> => {
        count += 1;
      },
    },
    updates: () => count,
  };
}

/** 磁盘上的 armed 碎片行（"归并继承 armed 度量"一节用；字段全给足，只覆盖差异项）。 */
const armedFragmentRow = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: "f-armed",
  project: PROJECT_KEY_FIXTURE,
  category: CATEGORY_FACTGATE_DENY,
  signature: "/repo/src/x.ts",
  statement: "armed 碎片正文",
  status: "armed",
  createdAt: 10,
  updatedAt: 10,
  occurrences: 5,
  sources: [SOURCE_DANGER_GUARD],
  violation: 2,
  suppressed: 3,
  recurrences: 0,
  evidence: [],
  origin: "threshold",
  ...over,
});

/** 磁盘上的稳定候选行：归并时作主卡承接碎片的度量与正文。 */
const stableCandidateRow = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: "s-stable",
  project: PROJECT_KEY_FIXTURE,
  category: CATEGORY_FACTGATE_DENY,
  signature: STABLE_SIG_FACTGATE,
  statement: "已存在的稳定候选卡",
  status: "candidate",
  createdAt: 1,
  updatedAt: 1,
  occurrences: 1,
  sources: [],
  violation: 0,
  suppressed: 0,
  recurrences: 0,
  evidence: [],
  origin: "threshold",
  ...over,
});

/** 一张真规则卡（走生产归一器，避免自己写字段时漏项）：端口队列与"另一进程"用。 */
const cardOf = (over: Record<string, unknown> = {}): RuleCard =>
  normalizeRuleCardRow(diskRow({ category: CATEGORY_GATE_FAILURE, ...over }))!;

/** 规则库里此刻真存着的卡签名（排序后比对，写入顺序不进断言）。 */
const persistedSigsOf = (on: RulesFacet): string[] =>
  on
    .persisted()
    .map((row) => row.signature)
    .toSorted();

/** 一组卡行的签名（排序后比对）：跨进程一节断言"库里现在有哪几张"。 */
const signaturesOf = (cards: readonly RuleCard[]): string[] =>
  cards.map((row) => row.signature).toSorted();

/** 本条用例的台账文件路径（跟着 `scratch` 走，故留在 describe 之外的模块作用域）。 */
const lessonsFile = (): string => path.join(scratch, LEDGER_FILE_NAME);
/** 与 `makeStore()` 同义，只是读起来点明"每条用例一份新库"。 */
const freshStore = (): LessonStore => makeStore();

/** 表外类别（gate-failure）的存量卡：一条签名一张卡，状态由参数决定。 */
const stuckRow = (
  id: string,
  status: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> =>
  diskRow({ id, category: CATEGORY_GATE_FAILURE, signature: id, status, ...over });

/** 收 console.error 的一次性收集器（坏存量点名的断言用；不捕获外层作用域，故放在 describe 之外）。 */
function captureErrors(): { text: () => string; count: () => number; restore: () => void } {
  const calls: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args);
  };
  return {
    text: () => calls.map((args) => args.map(String).join(" ")).join("\n"),
    count: () => calls.length,
    restore: () => {
      console.error = original;
    },
  };
}

describe("lesson-store：台账、规则库与度量", () => {
  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "lesson-store-"));
    facet = makeRulesFacet();
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  describe("deriveProject", () => {
    it("与 gateway-feedback deriveAgentId 同语义", async () => {
      // 结构断言：尾目录名-8位hex（与 gateway-feedback.ts deriveAgentId 的分桶规则一致，
      // 两者都只是 shared/lib/project-key.ts 的别名）
      assert.match(deriveProject("/Users/x/dev/wukil"), /^wukil-[0-9a-f]{8}$/u);
      assert.equal(deriveProject(undefined), "default");
      assert.equal(deriveProject("/"), "default");
    });
  });

  describe("normalizeSignature / ruleKey", () => {
    it("签名空白归一、键三段拼接", async () => {
      assert.equal(normalizeSignature(MESSY_GATE_SIGNATURE), SIGNATURE_GATE_COMMAND);
      assert.equal(ruleKey("p", "c", " s  "), "p\u0000c\u0000s");
    });
  });

  /**
   * draftStatement 的十二条模板场景（与 lib/messages.ts 的 statement* 段一一对应）。
   * `embeds` = 该模板把 signature 嵌进正文；类别级稳定签名的三条与 max-tokens /
   * unfinished-turn 一样是通用正文，刻意不嵌（碎片化修复的既有语义）。
   */
  const DRAFT_CASES: readonly {
    readonly category: string;
    readonly signature: string;
    readonly embeds: boolean;
  }[] = [
    { category: CATEGORY_FACTGATE_DENY, signature: STABLE_SIG_FACTGATE, embeds: false },
    { category: CATEGORY_FACTGATE_DENY, signature: STABLE_SIG_FACTGATE_REJECTED, embeds: true },
    { category: CATEGORY_FACTGATE_DENY, signature: SIGNATURE_PATH_A, embeds: true },
    { category: CATEGORY_DANGEROUS_BASH, signature: "rm -rf ./cache", embeds: true },
    { category: CATEGORY_DANGEROUS_BASH, signature: STABLE_SIG_DANGEROUS_BASH, embeds: false },
    { category: CATEGORY_SECRET_PATH, signature: STABLE_SIG_SECRET_PATH, embeds: false },
    { category: CATEGORY_SECRET_PATH, signature: SIGNATURE_SECRET_PATH, embeds: true },
    { category: CATEGORY_GATE_FAILURE, signature: SIGNATURE_GATE_COMMAND, embeds: true },
    { category: CATEGORY_TRANSIENT_FAILURE, signature: "cavoti code", embeds: true },
    { category: "max-tokens", signature: "sig", embeds: false },
    { category: "unfinished-turn", signature: "sig", embeds: false },
    { category: CATEGORY_FEEDBACK_DIGEST, signature: "model verbatim text", embeds: true },
    { category: "unknown-cat", signature: "some other thing", embeds: true },
    // 空签名（归一后为空）：起草出的是明说缺签名的占位正文，不嵌任何签名。
    { category: CATEGORY_FEEDBACK_DIGEST, signature: "   ", embeds: false },
  ];

  describe("draftStatement", () => {
    it("已知分类给出可执行模板，未知分类兜底", async () => {
      assert.match(draftStatement(CATEGORY_FACTGATE_DENY, "/a.ts", MESSAGES.zh), /read/u);
      assert.match(
        draftStatement(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE, MESSAGES.zh),
        /编辑文件之前/u,
      );
      assert.match(
        draftStatement(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE_REJECTED, MESSAGES.zh),
        /归档汇总/u,
      );
      assert.match(
        draftStatement(CATEGORY_GATE_FAILURE, SIGNATURE_GATE_COMMAND, MESSAGES.zh),
        /pnpm check/u,
      );
      assert.match(draftStatement("unknown-cat", "sig", MESSAGES.zh), /sig/u);
    });

    it("locale=en：起草出的十二条正文全是英文（不含汉字），且不留占位符", async () => {
      const statementKeys = Object.keys(MESSAGES.en).filter((key) => key.startsWith("statement"));
      assert.equal(statementKeys.length, 13, "字典 statement* 段与模板场景表同源");
      // feedback-digest 的透传场景不消费模板键（signature 本身就是正文），所以场景表
      // 比键多一枚。
      assert.equal(DRAFT_CASES.length, statementKeys.length + 1);
      for (const scenario of DRAFT_CASES) {
        const drafted = draftStatement(scenario.category, scenario.signature, MESSAGES.en);
        assert.ok(drafted.length > 0, `${scenario.category} 起草出了空正文`);
        assert.doesNotMatch(
          drafted,
          /\p{Script=Han}/u,
          `${scenario.category} 的 en 正文混入汉字：${drafted}`,
        );
        assert.ok(
          !drafted.includes("{") && !drafted.includes("}"),
          `${scenario.category} 的 en 正文残留占位符：${drafted}`,
        );
      }
    });

    it("{signature} 在 zh/en 两语下都落位：嵌占位的模板带原文，通用正文不嵌", async () => {
      for (const scenario of DRAFT_CASES) {
        for (const messages of [MESSAGES.zh, MESSAGES.en]) {
          const drafted = draftStatement(scenario.category, scenario.signature, messages);
          if (scenario.embeds) {
            assert.ok(
              drafted.includes(scenario.signature),
              `${scenario.category} 的正文没嵌进 signature：${drafted}`,
            );
          } else {
            assert.ok(
              !drafted.includes(scenario.signature),
              `${scenario.category} 的通用正文不该带 signature：${drafted}`,
            );
          }
        }
      }
    });

    it("feedback-digest 的正文是模型产出的 signature 本身：两语下都原样透传，不进字典", async () => {
      assert.equal(draftStatement(CATEGORY_FEEDBACK_DIGEST, "模型原话", MESSAGES.zh), "模型原话");
      assert.equal(draftStatement(CATEGORY_FEEDBACK_DIGEST, "模型原话", MESSAGES.en), "模型原话");
    });

    it("report 开新卡吃 store 的消息表：en 表下新起草的候选卡正文是英文", async () => {
      const zhStore = makeStore();
      const zhDraft = await zhStore.report(rawRec({ signature: SIGNATURE_GATE_COMMAND }) as never);
      assert.equal(
        zhDraft.candidate?.statement,
        fill(MESSAGES.zh.statementGateFailure, { signature: SIGNATURE_GATE_COMMAND }),
      );

      // 另起一份规则库与流水：同库共享会让这条上报命中上面那张 zh 卡（走 accumulate，
      // 不再起草），en 模板就没被测到了。
      const enStore = makeStore({
        rules: makeRulesFacet().repo,
        lessonsFile: path.join(scratch, "lessons-en.jsonl"),
        messages: () => MESSAGES.en,
      });
      const enDraft = await enStore.report(rawRec({ signature: SIGNATURE_GATE_COMMAND }) as never);
      const enStatement = enDraft.candidate?.statement ?? "";
      assert.equal(
        enStatement,
        fill(MESSAGES.en.statementGateFailure, { signature: SIGNATURE_GATE_COMMAND }),
      );
      assert.doesNotMatch(enStatement, /\p{Script=Han}/u);
    });

    it("rejected 汇总卡的容器正文随消息表走；人工写过的碎片正文在迁移中保留", async () => {
      const summarySig = `${CATEGORY_SIGNATURES[CATEGORY_FACTGATE_DENY]}:rejected`;
      // 机器起草的碎片（正文 = 该签名按当前语言起草出的模板）→ 容器正文随消息表走。
      const zhStore = seedStore([
        diskRow({
          id: "sum-zh",
          signature: "/repo/src/zh.ts",
          status: "rejected",
          statement: fill(MESSAGES.zh.statementFactgatePath, { signature: "/repo/src/zh.ts" }),
        }),
      ]);
      await zhStore.migrateFragmentRules();
      assert.equal(
        ruleById(zhStore, "sum-zh")?.statement,
        fill(MESSAGES.zh.statementRejectedSummary, { signature: summarySig }),
      );

      // 正文不是当前语言模板的碎片按"人工写过的"保守保留——模板覆盖会把人写下的
      // 拒绝理由换成模板文案（edit 对任何状态的卡都生效，rejected 卡可以被改写）。
      const keepStore = seedStore([
        diskRow({ id: "sum-keep", signature: "/repo/src/keep.ts", status: "rejected" }),
      ]);
      await keepStore.migrateFragmentRules();
      assert.equal(ruleById(keepStore, "sum-keep")?.statement, "存量碎片正文");

      seedRules([
        diskRow({
          id: "sum-en",
          signature: "/repo/src/en.ts",
          status: "rejected",
          statement: fill(MESSAGES.en.statementFactgatePath, { signature: "/repo/src/en.ts" }),
        }),
      ]);
      const enStore = makeStore({ messages: () => MESSAGES.en });
      await enStore.migrateFragmentRules();
      const container = ruleById(enStore, "sum-en")?.statement ?? "";
      assert.equal(
        container,
        fill(MESSAGES.en.statementRejectedSummary, { signature: summarySig }),
      );
      assert.doesNotMatch(container, /\p{Script=Han}/u);
    });

    it("语言切换不动已落库正文：签名已是汇总键的卡在 en 表下不被改写", async () => {
      seedRules([
        diskRow({
          id: "kept",
          signature: STABLE_SIG_FACTGATE_REJECTED,
          statement: "旧版写下的人话",
        }),
      ]);
      const enStore = makeStore({ messages: () => MESSAGES.en });
      await enStore.migrateFragmentRules();
      assert.equal(ruleById(enStore, "kept")?.statement, "旧版写下的人话");
      assert.equal(ruleById(enStore, "kept")?.signature, STABLE_SIG_FACTGATE_REJECTED);
    });
  });

  describe("looksLikePathSignature", () => {
    it("路径/相对路径/带后缀文件名识别为路径，命令/短键不识别", async () => {
      assert.equal(looksLikePathSignature("/Users/x/repo/src/a.ts"), true);
      assert.equal(looksLikePathSignature("admin/src/pages/Tenants/index.tsx"), true);
      assert.equal(looksLikePathSignature(".dsh/plugin/host.ts"), true);
      assert.equal(looksLikePathSignature(SIGNATURE_GATE_COMMAND), false);
      assert.equal(looksLikePathSignature(STABLE_SIG_FACTGATE), false);
    });
  });

  describe("isFragmentSignatureOf（碎片判据长在函数里）", () => {
    it("稳定签名与 rejected 归档汇总签名一律不算碎片（含 dangerous-bash 自身）", async () => {
      assert.equal(isFragmentSignatureOf(CATEGORY_DANGEROUS_BASH, "rm -rf /"), true);
      // 旧判据对 ANY_SIGNATURE_FRAGMENTS 类别无条件 true，连它自己的稳定签名也判碎片
      assert.equal(
        isFragmentSignatureOf(CATEGORY_DANGEROUS_BASH, STABLE_SIG_DANGEROUS_BASH),
        false,
        "已收敛的稳定卡不该被再当碎片归并",
      );
      assert.equal(isFragmentSignatureOf(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE), false);
      assert.equal(
        isFragmentSignatureOf(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE_REJECTED),
        false,
        "归档汇总卡不是待归并碎片",
      );
      // 表外类别不受稳定签名影响：路径形态照旧算碎片
      assert.equal(isFragmentSignatureOf("not-registered", "/a/b/c.ts"), true);
    });

    it("冻结的 CATEGORY_SIGNATURES：迁移目标表不许被调用方就地增删", async () => {
      assert.equal(Object.isFrozen(CATEGORY_SIGNATURES), true);
      // 查表走 Map 快照：表冻结后 stableSignatureFor 与 draftStatement 仍同源
      assert.equal(stableSignatureFor(CATEGORY_FACTGATE_DENY, "/a.ts"), STABLE_SIG_FACTGATE);
    });
  });

  describe("migrateFragmentRules：存量碎片合并", () => {
    it("路径签名候选碎片并入稳定签名卡，occurrences/evidence 累加", async () => {
      // 存量库里的两张路径碎片（旧写入侧按路径分片；现在 report() 已不再产出）
      const store = seedStore([
        diskRow({
          id: "f-a",
          signature: SIGNATURE_PATH_A,
          evidence: [ev("a 路径证据")],
          digestKeys: ["batch-a"],
        }),
        diskRow({
          id: "f-b",
          signature: SIGNATURE_PATH_B,
          evidence: [ev("b 路径证据")],
          digestKeys: ["batch-b"],
        }),
      ]);
      assert.equal(store.rules().length, 2);
      const merged = await store.migrateFragmentRules();
      assert.equal(merged, 1);
      const rules = store.rules();
      assert.equal(rules.length, 1);
      assert.equal(rules[0]?.signature, CATEGORY_SIGNATURES[CATEGORY_FACTGATE_DENY]);
      assert.equal(rules[0]?.occurrences, 2);
      assert.equal(rules[0].evidence.length, 2);
      assert.deepEqual(
        rules[0].evidence.map((row) => row.detail),
        ["a 路径证据", "b 路径证据"],
      );
      assert.deepEqual(
        (rules[0].digestKeys ?? []).toSorted(),
        ["batch-a", "batch-b"],
        "碎片上的幂等键随合并一起保留",
      );
    });

    it("碎片归并：主卡没有 digestKeys 时从源卡的键建数组", async () => {
      const store = seedStore([
        diskRow({ id: "f-no-key", signature: SIGNATURE_PATH_A }),
        diskRow({
          id: "f-with-key",
          signature: SIGNATURE_PATH_B,
          digestKeys: ["batch-source"],
        }),
      ]);
      await store.migrateFragmentRules();
      const [card] = store.rules();
      assert.deepEqual(card?.digestKeys, ["batch-source"]);
    });

    it("dangerous-bash 碎片（命令原文形态，多数不含斜杠）也收拢到类别级稳定卡", async () => {
      // 旧写入侧按命令分片，而命令原文多数既无斜杠也无扩展名（`git commit --no-verify`）：
      // 迁移若沿用路径判据，这类卡一张都不会被动到——写入侧已不再增长它们，它们也永远
      // 命中不了度量，只会一直占着列表。故该类别按"非稳定签名即碎片"归并。
      const store = seedStore([
        diskRow({
          id: "b-a",
          category: CATEGORY_DANGEROUS_BASH,
          signature: BASH_CMD_NO_VERIFY,
          evidence: [ev("--no-verify")],
        }),
        diskRow({
          id: "b-b",
          category: CATEGORY_DANGEROUS_BASH,
          signature: "bash -c 'rm -rf /tmp/x'",
          evidence: [ev("嵌套 shell")],
        }),
      ]);
      assert.equal(store.rules().length, 2);
      const merged = await store.migrateFragmentRules();
      assert.equal(merged, 1);
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [card] = rules;
      assert.ok(card !== undefined, "归并后只剩那张稳定卡");
      assert.equal(card.signature, STABLE_SIG_DANGEROUS_BASH);
      assert.equal(card.occurrences, 2);
      assert.deepEqual(
        card.evidence.map((row) => row.detail),
        ["--no-verify", "嵌套 shell"],
        "各条命令的证据随归并保留",
      );
    });

    it("armed 碎片保留人工 statement，其它碎片并入", async () => {
      const store = seedStore([
        diskRow({
          id: "f-c",
          signature: "/repo/src/c.ts",
          status: "armed",
          armedAt: 5,
          statement: "人工改写的通用规则",
        }),
        diskRow({ id: "f-d", signature: SIGNATURE_PATH_D }),
      ]);
      assert.equal(store.rules().length, 2);
      await store.migrateFragmentRules();
      const rules = store.rules();
      assert.equal(rules.length, 1);
      assert.equal(rules[0]?.status, "armed");
      assert.equal(rules[0].statement, "人工改写的通用规则");
      assert.equal(rules[0].occurrences, 2);
    });

    it("两张 armed 碎片的度量逐张累加（每张都属于它自己那次升格，不能被只搬一张吞掉）", async () => {
      // 旧写入侧按路径分片，同 project+category 下同时存在两张 armed 碎片是常态。
      // 只搬第一张的 violation/suppressed/samples，等于把另一张真实被测到的证据抹掉：
      // 复发率分母随之变小，一条本该校降级的规则会永远留在 armed 继续注入。
      const store = seedStore([
        armedFragmentRow({
          id: "f-armed-1",
          signature: SIGNATURE_PATH_A,
          armedAt: 10,
          violation: 4,
          suppressed: 3,
          samples: 9,
        }),
        armedFragmentRow({
          id: "f-armed-2",
          signature: SIGNATURE_PATH_B,
          armedAt: 20,
          violation: 7,
          suppressed: 2,
          samples: 5,
        }),
      ]);
      assert.equal(store.rules().length, 2);
      const merged = await store.migrateFragmentRules();
      const rules = store.rules();
      assert.equal(merged, 1);
      assert.equal(rules.length, 1);
      const [mergedRule] = rules;
      assert.ok(mergedRule);
      assert.equal(mergedRule.status, "armed");
      assert.equal(mergedRule.violation, 11, "4 + 7");
      assert.equal(mergedRule.suppressed, 5, "3 + 2");
      assert.equal(mergedRule.samples, 14, "9 + 5");
      assert.equal(mergedRule.armedAt, 20, "生效时间取更晚那张（锚点不拉早）");
    });

    it("主卡不是 armed 时：第一张整片继承、其余按度量累加（第一张只算一遍）", async () => {
      // 已有稳定候选卡当主卡（`existing` 优先）：它自己的计数是 0，两张 armed 碎的
      // 度量必须原样落到它身上，且不能因为「先继承再累加」把第一张算两遍。
      const store = seedStore([
        stableCandidateRow({ violation: 0, suppressed: 0, samples: 0 }),
        armedFragmentRow({
          id: "f-armed-1",
          signature: SIGNATURE_PATH_A,
          armedAt: 10,
          violation: 4,
          suppressed: 3,
          samples: 9,
        }),
        armedFragmentRow({
          id: "f-armed-2",
          signature: SIGNATURE_PATH_B,
          armedAt: 20,
          violation: 7,
          suppressed: 2,
          samples: 5,
        }),
      ]);
      await store.migrateFragmentRules();
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [mergedRule] = rules;
      assert.ok(mergedRule);
      assert.equal(mergedRule.status, "armed", "碎片里有 armed ⇒ 归并后仍是 armed");
      assert.equal(mergedRule.violation, 11);
      assert.equal(mergedRule.suppressed, 5);
      assert.equal(mergedRule.samples, 14);
      // 主卡不是 armed 时：第一张整片继承，但其后每张 armed 碎片的 foldMetrics 会把
      // 锚点取较晚者——归并后的 armedAt 必须是这批碎片里的最大值，不许停在数组第一张。
      assert.equal(mergedRule.armedAt, 20, "锚点取更晚那张，不因整片继承而拉早");
    });

    it("主卡自己带着更晚的 armedAt 时继承不许把锚点拉早（只有一张碎片也一样）", async () => {
      // candidate 卡从 armed 降级/拒绝/归档再复活时 armedAt 是保留的，所以「主卡不是
      // armed」不等于「主卡没有锚点」。整片取代会让 decayVerdict 的
      // `now - anchor >= decayDays` 提前成立 —— 一张刚升格的卡会被立刻判降级。
      // 这条只放一张 armed 碎片：多张时 foldMetrics 的 laterOf 会偶然把锚点抬回最大，
      // 恰好掩盖掉整片取代的 bug（既有用例就是多张，故它钉不住这一条）。
      const store = seedStore([
        stableCandidateRow({ armedAt: 20, createdAt: 1 }),
        armedFragmentRow({
          id: "f-armed-1",
          signature: SIGNATURE_PATH_A,
          armedAt: 10,
          violation: 4,
          suppressed: 3,
          samples: 9,
        }),
      ]);
      await store.migrateFragmentRules();
      const [mergedRule] = store.rules();
      assert.ok(mergedRule);
      assert.equal(mergedRule.status, "armed");
      assert.equal(mergedRule.armedAt, 20, "主卡自带的更晚锚点必须留下");
      assert.equal(mergedRule.violation, 4, "度量照常从碎片继承");
    });

    it("主卡带更晚的 lastViolationAt / lastSuppressedAt 时同样不许被更早的碎片覆盖", async () => {
      const store = seedStore([
        stableCandidateRow({ lastViolationAt: 30, lastSuppressedAt: 40, createdAt: 1 }),
        armedFragmentRow({
          id: "f-armed-1",
          signature: SIGNATURE_PATH_A,
          armedAt: 10,
          lastViolationAt: 5,
          lastSuppressedAt: 6,
        }),
      ]);
      await store.migrateFragmentRules();
      const [mergedRule] = store.rules();
      assert.ok(mergedRule);
      assert.equal(mergedRule.lastViolationAt, 30, "「最近一次」不能被更早的覆盖");
      assert.equal(mergedRule.lastSuppressedAt, 40);
    });

    // 人工否决 / 降级不可被归并翻掉：归并是机器动作，要复活只有 ruleAction(id,"arm")。
    // 这三档的度量仍然并入（碎片里真实测到的违规不能丢），变的只是状态。
    it.each(["rejected", "archived", "demoted"] as const)(
      "主卡是 %s 时：armed 碎片只并入度量，不把主卡改写回 armed",
      async (status) => {
        const store = seedStore([
          stableCandidateRow({ status, violation: 0, suppressed: 0, samples: 0 }),
          armedFragmentRow({
            id: "f-armed-1",
            signature: SIGNATURE_PATH_A,
            violation: 4,
            suppressed: 3,
            samples: 9,
          }),
        ]);
        await store.migrateFragmentRules();
        const rules = store.rules();
        assert.equal(rules.length, 1, "碎片并入后只剩主卡");
        const [mergedRule] = rules;
        assert.ok(mergedRule);
        assert.equal(mergedRule.status, status, "人工否决/降级的状态不许被归并改写");
        assert.equal(mergedRule.violation, 4, "度量照常并入");
        assert.equal(mergedRule.suppressed, 3);
        assert.equal(mergedRule.samples, 9);
      },
    );

    it("主卡是候选时仍照常继承 armed（人工升格不被机器抹掉，与上面三条互为反向）", async () => {
      const store = seedStore([
        stableCandidateRow({ status: "candidate", violation: 0, suppressed: 0, samples: 0 }),
        armedFragmentRow({
          id: "f-armed-1",
          signature: SIGNATURE_PATH_A,
          violation: 4,
          suppressed: 3,
          samples: 9,
        }),
      ]);
      await store.migrateFragmentRules();
      const [mergedRule] = store.rules();
      assert.ok(mergedRule);
      assert.equal(mergedRule.status, "armed");
    });

    it("单条 rejected 碎片并入 rejected 汇总卡", async () => {
      const store = seedStore([
        diskRow({ id: "f-e", signature: "/repo/src/e.ts", status: "rejected" }),
      ]);
      assert.equal(store.rules().length, 1);
      const merged = await store.migrateFragmentRules();
      // 单张碎片自身成为汇总卡 primary（无并入），签名改为稳定+:rejected。
      assert.equal(merged, 0);
      assert.equal(store.rules().length, 1);
      assert.equal(store.rules()[0]?.signature, STABLE_SIG_FACTGATE_REJECTED);
      assert.equal(store.rules()[0]?.status, "rejected");
    });

    it("多条 rejected 路径碎片并入同一张 :rejected 汇总卡", async () => {
      const store = seedStore([
        diskRow({
          id: "f-f",
          signature: "/repo/src/f.ts",
          status: "rejected",
          evidence: [ev("f")],
        }),
        diskRow({
          id: "f-g",
          signature: "/repo/src/g.ts",
          status: "rejected",
          evidence: [ev("g")],
        }),
      ]);
      assert.equal(store.rules().length, 2);
      const merged = await store.migrateFragmentRules();
      assert.equal(merged, 1);
      const rules = store.rules();
      assert.equal(rules.length, 1);
      assert.equal(rules[0]?.signature, STABLE_SIG_FACTGATE_REJECTED);
      assert.equal(rules[0].status, "rejected");
      assert.equal(rules[0].occurrences, 2);
      assert.equal(rules[0].evidence.length, 2);
    });

    it("非路径签名（如 transient-failure provider）不受影响", async () => {
      const store = makeStore();
      await store.report(
        rec({ category: CATEGORY_TRANSIENT_FAILURE, signature: "cavoti code SERVER" }) as never,
      );
      assert.equal(await store.migrateFragmentRules(), 0);
      assert.equal(store.rules().length, 1);
    });

    it("跨项目碎片各自归并，不混入同一张卡", async () => {
      const store = seedStore([
        diskRow({ id: "f-h", project: PROJECT_KEY_WUKIL, signature: "/wukil/src/a.ts" }),
        diskRow({ id: "f-i", project: PROJECT_KEY_DSH, signature: "/.dsh/plugins/b.ts" }),
      ]);
      assert.equal(store.rules().length, 2);
      const merged = await store.migrateFragmentRules();
      // 各项目只有单张碎片（自己即 primary），无跨项目合并 → 0。
      assert.equal(merged, 0);
      const rules = store.rules();
      assert.equal(rules.length, 2);
      assert.deepEqual(rules.map((rule) => rule.project).toSorted(), [
        PROJECT_KEY_DSH,
        PROJECT_KEY_WUKIL,
      ]);
      assert.ok(rules.every((rule) => rule.signature === STABLE_SIG_FACTGATE));
      assert.ok(rules.every((rule) => rule.occurrences === 1));
    });

    it("同项目多张碎片并入 stable 卡；跨项目卡互不干扰", async () => {
      const store = seedStore([
        diskRow({ id: "f-j", project: PROJECT_KEY_WUKIL, signature: "/wukil/src/a.ts" }),
        diskRow({ id: "f-k", project: PROJECT_KEY_WUKIL, signature: "/wukil/src/b.ts" }),
        diskRow({ id: "f-l", project: PROJECT_KEY_DSH, signature: "/.dsh/plugins/c.ts" }),
      ]);
      assert.equal(store.rules().length, 3);
      const merged = await store.migrateFragmentRules();
      assert.equal(merged, 1);
      const rules = store.rules();
      assert.equal(rules.length, 2);
      const wukil = rules.find((rule) => rule.project === PROJECT_KEY_WUKIL);
      const dsh = rules.find((rule) => rule.project === PROJECT_KEY_DSH);
      assert.ok(wukil?.signature === STABLE_SIG_FACTGATE);
      assert.equal(wukil.occurrences, 2);
      assert.ok(dsh?.signature === STABLE_SIG_FACTGATE);
      assert.equal(dsh.occurrences, 1);
    });

    it("迁移幂等：再跑一次零归并（写入侧也不再产新碎片）", async () => {
      const store = seedStore([
        diskRow({ id: "f-m", signature: "/repo/src/m.ts" }),
        diskRow({ id: "f-n", signature: "/repo/src/n.ts" }),
      ]);
      assert.equal(await store.migrateFragmentRules(), 1);
      assert.equal(await store.migrateFragmentRules(), 0);
      // 新上报直接落在稳定签名上，不重新开碎片
      await store.report(rec({ signature: "/repo/src/new.ts" }) as never);
      assert.equal(store.rules().length, 1);
      assert.equal(await store.migrateFragmentRules(), 0);
      assert.equal(store.rules()[0]?.occurrences, 3);
    });

    it("live 碎片 + 已在位的 :rejected 汇总卡：汇总卡不被动、updatedAt 不被推进", async () => {
      // 汇总卡的签名不是路径型（looksLikePathSignature 不收），于是它压根不进 candidates，
      // rejected 组为空 —— 归并走的是「primary 已在位、既无并入也无需改写」那条出口。
      // 这条出口若被误判成 dirty，会给一张没人改过的卡盖上新的 updatedAt。
      const store = seedStore([
        diskRow({ id: "f-live", signature: "/repo/src/live.ts" }),
        diskRow({
          id: "f-sum",
          signature: STABLE_SIG_FACTGATE_REJECTED,
          status: "rejected",
          updatedAt: 7,
        }),
      ]);
      const before = ruleById(store, "f-sum");
      assert.equal(before?.updatedAt, 7, "样本前提：汇总卡自带 updatedAt");
      assert.equal(await store.migrateFragmentRules(), 0, "没有碎片被并进来");
      const rules = store.rules();
      assert.equal(rules.length, 2, "汇总卡与稳定卡各自独立");
      const summary = rules.find((row) => row.id === "f-sum");
      assert.equal(summary?.updatedAt, 7, "未被改动的汇总卡不许被盖上时间戳");
      assert.equal(summary.signature, STABLE_SIG_FACTGATE_REJECTED);
      assert.equal(rules.find((row) => row.id === "f-live")?.signature, STABLE_SIG_FACTGATE);
    });

    it("rejected 碎片 + 已在位的稳定卡：稳定卡不被动、updatedAt 不被推进", async () => {
      // 该 project 的 live 组为空（唯一碎片是 rejected），但稳定签名卡已在位 →
      // primary 落在它身上，既无并入也无需改写签名。
      const store = seedStore([
        diskRow({
          id: "f-stable",
          signature: STABLE_SIG_FACTGATE,
          status: "armed",
          armedAt: 3,
          updatedAt: 11,
        }),
        diskRow({ id: "f-rej", signature: "/repo/src/rej.ts", status: "rejected" }),
      ]);
      assert.equal(await store.migrateFragmentRules(), 0, "没有碎片被并进稳定卡");
      const rules = store.rules();
      const stable = rules.find((row) => row.id === "f-stable");
      assert.equal(stable?.updatedAt, 11, "未被改动的稳定卡不许被盖上时间戳");
      assert.equal(stable.status, "armed");
      assert.equal(stable.occurrences, 1, "rejected 碎片不并进活卡");
      assert.equal(stable.armedAt, 3, "arm 期锚点保持原样");
      assert.equal(
        rules.find((row) => row.id === "f-rej")?.signature,
        STABLE_SIG_FACTGATE_REJECTED,
        "rejected 碎片自成新汇总卡",
      );
    });
  });

  describe("rejected 复活（recurrences）", () => {
    it("rejected 后同签名再犯累积 recurrences，达阈值转回候选", async () => {
      const store = makeStore({ promoteThreshold: 3, reviveThreshold: 2 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "reject");
      assert.equal(ruleById(store, id)?.status, "rejected");
      // 第一次复发：recurrences=1 < 2，仍 rejected
      await store.report(rec() as never);
      assert.equal(ruleById(store, id)?.status, "rejected");
      assert.equal(ruleById(store, id)?.recurrences, 1);
      // 第二次复发：recurrences=2 ≥ 2 → 转回候选；累计观察数只增不减：1（首报）+ 2（复发）= 3
      await store.report(rec() as never);
      const card = ruleById(store, id);
      assert.equal(card?.status, "candidate");
      assert.equal(card.recurrences, 0);
      assert.equal(card.occurrences, 3, "rejected 期的复发并进 occurrences，不是覆盖");
    });

    it("累计观察数不被revive抹小：存量 occurrences=10 的卡复活后仍 ≥ 10", async () => {
      const store = makeStore({ reviveThreshold: 2 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "reject");
      // 另一进程把累计观察数改成 10（人审前的历史观测，端口侧热加载）
      const rows = store.rules();
      const target = rows.find((rule) => rule.id === id);
      assert.ok(target !== undefined, "卡已在库");
      target.occurrences = 10;
      facet.setExternally(rows);
      await store.report(rec() as never);
      await store.report(rec() as never);
      assert.equal(ruleById(store, id)?.status, "candidate");
      assert.equal(ruleById(store, id)?.occurrences, 12, "10 + 2 次复发；旧实现会写成 2");
    });

    it("reject 动作清零 recurrences", async () => {
      const store = makeStore({ reviveThreshold: 3 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "reject");
      await store.report(rec() as never);
      assert.equal(ruleById(store, id)?.recurrences, 1);
      await store.ruleAction(id, "reject");
      assert.equal(ruleById(store, id)?.recurrences, 0);
    });

    it("存量卡缺 recurrences 字段按 0 补齐（旧库升级读取）", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "reject");
      // 存量库形态：整片抹掉 recurrences（模拟旧版本写下的库，端口侧热加载）
      facet.setExternally(
        store.rules().map((rule) => {
          const { recurrences: _recurrences, ...rest } = rule;
          return rest;
        }),
      );
      const reloaded = otherProcess(facet.repo);
      assert.equal(reloaded.rules()[0]?.recurrences, 0);
    });
  });

  describe("pass 信号驱动 suppressed", () => {
    it("仅被 pass 过的 armed 规则在会话收尾计 suppressed；无关规则不计", async () => {
      const store = makeStore();
      // 两张 armed 规则：a 用类别稳定签名（pass 匹配键），b 用表外类别的自有签名
      const { candidate } = await store.report(rec({ signature: STABLE_SIG_FACTGATE }) as never);
      const { id: a } = candidate!;
      const { candidate: candidateSecond } = await store.report(
        rawRec({ signature: "second-rule-key" }) as never,
      );
      const { id: second } = candidateSecond!;
      await store.ruleAction(a, "arm", "A rule");
      await store.ruleAction(second, "arm", "B rule");
      const passA = store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE);
      assert.ok(passA?.id === a);
      // 会话只 pass 了 a，收尾只计 a
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([a]), "s1");
      assert.equal(ruleById(store, a)?.suppressed, 1);
      assert.equal(ruleById(store, second)?.suppressed, 0);
    });

    it("pass 但本会话也违规 → 不计 suppressed", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec({ signature: STABLE_SIG_FACTGATE }) as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm", "rule");
      store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE);
      // armed 命中 → violation
      await store.report(rec({ signature: STABLE_SIG_FACTGATE }) as never);
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set([id]), new Set([id]), "s1");
      assert.equal(ruleById(store, id)?.suppressed, 0);
    });

    it("无 pass 的普通干净会话不再给任何规则灌水 suppressed", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm", "rule");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(), "s1");
      assert.equal(ruleById(store, id)?.suppressed, 0);
    });

    it("countExposure=false 的重复边不加 samples，但仍结算 suppressed", async () => {
      // `session/disposed` 按 store 条目发，同一会话每 resume 一次多一条边。samples 的语义
      // 是"在场几场会话"，所以只有首个边计；而 resumed 回合里的干净命中是真观测，照常计。
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm", "rule");

      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(), "s1", true);
      assert.equal(ruleById(store, id)?.samples, 1, "首个边计 exposure");

      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(), "s1", false);
      assert.equal(ruleById(store, id)?.samples, 1, "重复边不得再涨 samples");

      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s1", false);
      assert.equal(ruleById(store, id)?.suppressed, 1, "重复边里的 pass 仍要计");
      assert.equal(ruleById(store, id)?.samples, 1, "但它仍不加 exposure");
    });

    it("重复边在没有 pass 时一格都不写盘（不让 resume 触发一轮空 CAS 写）", async () => {
      const store = makeStore({ promoteThreshold: 1 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm", "rule");
      const before = ruleById(store, id);
      // 判据读**端口的 revision**：卡是同一份对象引用，deepEqual 在"整片写回同样内容"
      // 时照样相等 —— 只比内容测不到"到底写没写盘"。
      const revisionBefore = facet.revision();
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(), "s1", false);
      assert.equal(facet.revision(), revisionBefore, "两个计数器都不动就不该发起写");
      assert.deepEqual(ruleById(store, id), before, "内容也不该变");
    });
  });

  describe("report：候选归并与升格阈值", () => {
    it("首报建候选；同键累积 occurrences；达阈值 ready", async () => {
      const store = makeStore({ promoteThreshold: 3 });
      const r1 = await store.report(rec() as never);
      assert.equal(r1.candidate?.occurrences, 1);
      assert.equal(r1.ready, false);
      const r2 = await store.report(rec() as never);
      assert.equal(r2.candidate?.occurrences, 2);
      assert.equal(r2.ready, false);
      const r3 = await store.report(rec() as never);
      assert.equal(r3.ready, true);
      assert.equal(r3.justReady, true, "刚越过阈值的那一次是边沿");
      // 登记表内的类别：换目标路径不再另开一张卡（Part 1 的汇聚点）
      const r4 = await store.report(rec({ signature: SIGNATURE_PATH_B }) as never);
      assert.equal(store.rules().length, 1);
      assert.equal(r4.candidate?.occurrences, 4);
      assert.equal(r4.ready, true, "ready 是电平，越过之后一直为 true");
      assert.equal(r4.justReady, false, "justReady 是边沿，不该随每条上报重复");
      // 表外类别保持"一条签名一张卡"
      await store.report(rawRec({ signature: "/repo/src/c.ts" }) as never);
      await store.report(rawRec({ signature: SIGNATURE_PATH_D }) as never);
      assert.equal(store.rules().length, 3);
    });

    it("dangerous-bash 折成一张卡，且每次命中的**命令原文**都落在证据里", async () => {
      const store = makeStore({ promoteThreshold: 3 });
      // 旧形态的两处毛病一起钉住：① 每条不同命令各开一张碎片卡，occurrences 恒为 1、
      // 永远够不到升格阈值；② "认不准"那一类（bash-nested-shell-unconfirmed）签名是常量、
      // 命令原文压根没进证据，卡片里只有逐字相同的模板文——人审时看不出该审什么。
      const first = await store.report(
        rec({ category: CATEGORY_DANGEROUS_BASH, signature: BASH_CMD_NO_VERIFY }) as never,
      );
      const second = await store.report(
        rec({ category: CATEGORY_DANGEROUS_BASH, signature: BASH_CMD_CURL_SH }) as never,
      );
      assert.equal(store.rules().length, 1, "同类别不同命令必须汇成一张卡");
      assert.equal(first.candidate?.signature, STABLE_SIG_DANGEROUS_BASH);
      assert.equal(second.candidate?.occurrences, 2);
      // 命令原文没丢：raw ≠ folded 时 evidenceRow 把原文写进 evidence.signature。
      const [card] = store.rules();
      assert.ok(card !== undefined, "必须刚好留下那张 dangerous-bash 稳定卡");
      assert.deepEqual(
        card.evidence.map((row) => row.signature),
        [BASH_CMD_NO_VERIFY, BASH_CMD_CURL_SH],
      );
      // 稳定正文是通用文案，不把某一条命令嵌进去。
      assert.ok(!card.statement.includes("git commit"), "稳定正文不该嵌单条命令");
    });

    it("教训全量落 JSONL（不截断），detail 原样在盘", async () => {
      const store = makeStore();
      const long = "x".repeat(100_000);
      await store.report(rec({ detail: long }) as never);
      const file = path.join(scratch, LEDGER_FILE_NAME);
      assert.ok(existsSync(file));
      const rows = readJsonl(file);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!["detail"], long);
    });

    it("不同来源归并进同一张候选卡并记录 sources", async () => {
      const store = makeStore();
      await store.report(rec() as never);
      await store.report(rec({ source: SOURCE_LESSONS_DIGEST }) as never);
      assert.equal(store.rules().length, 1);
      assert.deepEqual(store.rules()[0]?.sources, [SOURCE_DANGER_GUARD, SOURCE_LESSONS_DIGEST]);
    });
  });

  describe("人工升格与度量", () => {
    it("arm 后同类教训计 violation；被 pass 的会话计 suppressed", async () => {
      const store = makeStore();
      const r1 = await store.report(rec() as never);
      const { id } = r1.candidate!;
      assert.ok(await store.ruleAction(id, "arm", "先 read 再编辑"));
      const card = ruleById(store, id);
      assert.equal(card?.status, "armed");
      assert.equal(card.statement, "先 read 再编辑");
      // 复发
      const r2 = await store.report(rec() as never);
      assert.equal(r2.violationOf?.violation, 1);
      // 被 pass 的会话（规则场景触发且遵守）
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s1");
      assert.equal(ruleById(store, id)?.suppressed, 1);
      // 本会话复发过的规则不计 suppressed
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set([id]), new Set([id]), "s2");
      assert.equal(ruleById(store, id)?.suppressed, 1);
    });

    it("needsUserConfirmation 的上报不算违规：只补证据，不动复发率", async () => {
      // 「判据看不见、要人拍板」不是「已确认违规」。计进去会让一条从不产生违规的规则
      // 凭"问过几次"累积到降级阈值，而分母（suppressed）永远是 0，卡只能停在不可判定。
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm", "rule");
      const evidenceBefore = ruleById(store, id)?.evidence.length ?? 0;

      const ask = await store.report(
        rec({ signature: SIGNATURE_PATH_B, evidence: { needsUserConfirmation: true } }) as never,
      );
      assert.equal(ask.violationOf, undefined, "这类上报不该回 violationOf");
      assert.equal(ruleById(store, id)?.violation, 0, "复发性计数不得上涨");
      assert.equal(
        ruleById(store, id)?.evidence.length,
        evidenceBefore + 1,
        "证据仍要留下——人审时要看得见问的是什么",
      );

      // 对照：不带这个标记的同类上报照常计违规（防止上面那条把整类都放过）
      const real = await store.report(rec({ signature: SIGNATURE_PATH_D }) as never);
      assert.equal(real.violationOf?.violation, 1);
    });

    it("arm 清零历史度量（新生命周期重新计数）", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      await store.report(rec() as never);
      await store.ruleAction(id, "demote");
      await store.ruleAction(id, "arm");
      assert.equal(ruleById(store, id)?.violation, 0);
      assert.equal(ruleById(store, id)?.suppressed, 0);
    });

    it("rejected/archived 状态只补证据不复活、不计度量", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "reject");
      const rejectedReport = await store.report(rec() as never);
      assert.equal(rejectedReport.violationOf, undefined);
      assert.equal(rejectedReport.candidate, undefined);
      assert.equal(ruleById(store, id)?.status, "rejected");
      assert.equal(ruleById(store, id)?.evidence.length, 2);
    });

    it("arm 缺 statement 保留模板正文", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      assert.match(ruleById(store, id)!.statement, /read/u);
    });
  });

  describe("衰减", () => {
    it("复发率高且样本足 → demote", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      // 1 被遵守 + 5 复发 = 6 样本，率 5/6 ≥ 0.5 且 violation 5 ≥ 3
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s");
      await reportTimes(5, () => store.report(rec() as never));
      assert.equal(ruleById(store, id)?.status, "demoted");
    });

    it("样本不足不 demote", async () => {
      const store = makeStore({ demoteMinSamples: 10 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s");
      await reportTimes(5, () => store.report(rec() as never));
      assert.equal(ruleById(store, id)?.status, "armed");
    });

    it("armed 后长期零信号 → 判不可判定（保留 armed，不再自动归档）", async () => {
      const t0 = 1_700_000_000_000;
      const store = makeStore({ decayDays: 30 }, [t0, t0, t0 + 31 * 86_400_000]);
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      const out = await store.runDecay();
      // 既不降级也不归档：只报告"不可判定"，状态仍 armed，等人停用/归档。
      assert.deepEqual(out, { demoted: 0, undeterminable: 1 });
      assert.equal(ruleById(store, id)?.status, "armed");
      assert.equal(store.isUndeterminable(ruleById(store, id)!), true);
    });

    it("decayVerdict 纯函数边界", async () => {
      const t0 = 1_700_000_000_000;
      const base = {
        id: "r",
        project: "p",
        category: "c",
        signature: "s",
        statement: "t",
        status: "armed" as const,
        createdAt: t0,
        updatedAt: t0,
        armedAt: t0,
        occurrences: 1,
        sources: [],
        violation: 0,
        suppressed: 0,
        samples: 0,
        recurrences: 0,
        evidence: [],
        origin: "threshold" as const,
      };
      // armed 满一年、只有一次违规、零干净命中：复发率无分母（分子就是自己的分母），
      // 无从判定规则好坏 → 报不可判定而非降级，也而非静默 keep。
      assert.equal(
        decayVerdict(
          { ...base, violation: 1, lastViolationAt: t0 },
          DEFAULT_DECAY,
          t0 + 365 * 86_400_000,
        ),
        "undeterminable",
      );
      assert.equal(decayVerdict({ ...base }, DEFAULT_DECAY, t0 + 29 * 86_400_000), "keep");
      assert.equal(
        decayVerdict({ ...base, status: "candidate" }, DEFAULT_DECAY, t0 + 365 * 86_400_000),
        "keep",
      );
    });
  });

  describe("addCandidate（/lessons-digest 入口）", () => {
    it("新建候选；同键候选累积", async () => {
      const store = makeStore();
      const c1 = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "d",
      });
      const c2 = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s2",
        detail: "d",
      });
      assert.equal(c1.card.id, c2.card.id);
      assert.equal(c2.card.occurrences, 2);
      assert.equal(c2.card.statement, "s1");
      assert.equal(c1.persisted, true);
    });

    it("同一 digestKey 重复补录：不再累加 occurrences / 追加证据，回执 duplicate", async () => {
      const store = makeStore();
      const first = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "同一批差评",
        digestKey: "batch-1",
      });
      const second = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "同一批差评",
        digestKey: "batch-1",
      });

      assert.equal(first.persisted, true);
      assert.equal(first.duplicate, undefined);
      assert.equal(second.duplicate, true);
      assert.equal(second.card.occurrences, 1, "同一批差评不重复计复发");
      assert.equal(second.card.evidence.length, 1, "证据也不重复追加");
      assert.equal(second.card.evidence[0]?.digestKey, "batch-1");
      assert.deepEqual(first.card.digestKeys, ["batch-1"], "批次键与证据分开落卡");
    });

    it("重复边只补 cwd 时写盘失败：duplicate 与 persisted:false 同时出现", async () => {
      const store = makeStore();
      await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "第一批",
        digestKey: "batch-1",
      });
      const base = facet.repo;
      const originalSave = base.save.bind(base);
      let reject = false;
      const save = vi
        .spyOn(base, "save")
        .mockImplementation(async (cards, revision, onPersisted) =>
          reject ? "rejected" : originalSave(cards, revision, onPersisted),
        );
      reject = true;

      const second = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "同一批",
        digestKey: "batch-1",
        cwd: CANON_CWD,
      });

      assert.equal(second.duplicate, true);
      assert.equal(second.persisted, false, "补 cwd 的那一笔没写进去，回执不许说成功");
      assert.equal(second.card.cwd, CANON_CWD, "计划态仍带着本次补写，供调用方组织重试文案");
      save.mockRestore();
    });

    it("同一候选卡收到不同 digestKey：照常累加，不误判重复", async () => {
      const store = makeStore();
      await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "第一批",
        digestKey: "batch-1",
      });
      const second = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "第二批",
        digestKey: "batch-2",
      });

      assert.equal(second.duplicate, undefined);
      assert.equal(second.card.occurrences, 2);
      assert.equal(second.card.evidence.length, 2);
      assert.deepEqual(
        second.card.evidence.map((row) => row.digestKey),
        ["batch-1", "batch-2"],
      );
      assert.deepEqual(second.card.digestKeys, ["batch-1", "batch-2"]);
    });

    it("存量候选没有 digestKeys 时，首个批次键从空数组追加", async () => {
      const store = seedStore([
        diskRow({
          id: "digest-legacy",
          project: "p",
          category: CATEGORY_FEEDBACK_DIGEST,
          signature: "sig",
        }),
      ]);
      const receipt = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "第一次带键的蒸馏",
        digestKey: "batch-first",
      });
      assert.equal(receipt.duplicate, undefined);
      assert.deepEqual(receipt.card.digestKeys, ["batch-first"]);
    });

    it("旧卡只有证据里的 digestKey：重复命中时回填到卡上并落盘", async () => {
      const store = seedStore([
        diskRow({
          id: "digest-evidence-only",
          project: "p",
          category: CATEGORY_FEEDBACK_DIGEST,
          signature: "sig",
          occurrences: 4,
          evidence: [
            {
              ts: 1,
              source: SOURCE_DANGER_GUARD,
              detail: "旧版本只写了证据",
              digestKey: "batch-old",
            },
          ],
        }),
      ]);

      const receipt = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "同一批",
        digestKey: "batch-old",
      });

      assert.equal(receipt.duplicate, true);
      assert.equal(receipt.persisted, true, "回填批次键的那一笔必须落盘");
      assert.deepEqual(receipt.card.digestKeys, ["batch-old"]);
      assert.equal(receipt.card.occurrences, 4);
      assert.equal(receipt.card.evidence.length, 1);
    });

    it("证据窗口挤掉 digestKey 后，卡上的批次键仍阻止重复计数", async () => {
      const store = seedStore([
        diskRow({
          id: "digest-retained",
          project: "p",
          category: CATEGORY_FEEDBACK_DIGEST,
          signature: "sig",
          occurrences: 7,
          evidence: Array.from({ length: MAX_EVIDENCE_ENTRIES }, (_entry, index) => ({
            ts: index + 1,
            source: SOURCE_DANGER_GUARD,
            detail: `other-${index}`,
          })),
          digestKeys: ["batch-1"],
        }),
      ]);

      const receipt = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "同一批差评，但证据已被别的上报挤出",
        digestKey: "batch-1",
      });

      assert.equal(receipt.duplicate, true);
      assert.equal(receipt.card.occurrences, 7, "不重复计复发");
      assert.equal(receipt.card.evidence.length, MAX_EVIDENCE_ENTRIES, "不追加证据");
      assert.deepEqual(receipt.card.digestKeys, ["batch-1"]);
    });

    it("落库失败（端口拒写）→ persisted:false，且库里确实没有这张卡", async () => {
      const scripted = scriptedRulesRepository({ outcomes: ["rejected"] });
      const store = makeStore({ rules: scripted.repo });
      const receipt = await store.addCandidate({
        project: "p",
        category: CATEGORY_FEEDBACK_DIGEST,
        signature: "sig",
        statement: "s1",
        detail: "d",
      });
      assert.equal(receipt.persisted, false, "回执必须讲真话：这次没写进规则库");
      assert.equal(receipt.card.signature, "sig", "计划态仍带着本次改动返回（供调用方组织文案）");
      assert.equal(store.rules().length, 0, "库里一张卡也不该有——/lessons-digest 不许谎报已创建");
    });

    it("origin 标记 lessons-digest", async () => {
      const store = makeStore();
      const candidate = await store.addCandidate({
        project: "p",
        category: "c",
        signature: "s",
        statement: "st",
        detail: "d",
      });
      assert.equal(candidate.card.origin, SOURCE_LESSONS_DIGEST);
    });

    it("新建卡带上 cwd；命中已有卡时把缺席的 cwd 补上（非候选卡也补，且不动 updatedAt）", async () => {
      // 蒸馏出来的卡必须能被项目归属判据认出：注入面按会话 cwd 归属规则，缺 cwd 的卡
      // 只能靠 project 字符串猜（派生值，会随目录别名分叉）。
      const store = makeStore();
      const fresh = await store.addCandidate({
        project: "p",
        category: "c",
        signature: "s",
        statement: "st",
        detail: "d",
        cwd: CANON_CWD,
      });
      assert.equal(fresh.card.cwd, CANON_CWD, "新建卡落 cwd");

      // 非候选卡（人工 reject 过）：cwd 是归属信息、不是蒸馏证据，补上只增不减内容；
      // 这一笔必须落盘，但**不许**把 updatedAt 污染成"蒸馏摸过的时刻"。
      // 类别刻意用表外类别（表内类别会把签名折叠到稳定键，同键判据就走不到了）。
      seedRules([diskRow({ id: "kept", category: "c", signature: "s2", status: "rejected" })]);
      const rejectedBefore = ruleById(makeStore(), "kept");
      const bumped = await makeStore().addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: "c",
        signature: "s2",
        statement: "蒸馏正文不许改人工卡",
        detail: "d",
        cwd: CANON_CWD,
      });
      assert.equal(bumped.card.cwd, CANON_CWD, "非候选卡也补 cwd");
      assert.equal(bumped.persisted, true, "补 cwd 那一笔必须真的落盘");
      assert.equal(bumped.card.statement, rejectedBefore?.statement, "人工正文不被蒸馏改写");
      assert.equal(bumped.card.updatedAt, rejectedBefore?.updatedAt, "只补 cwd 时不动人工动作时间");
      assert.equal(
        bumped.card.evidence.length,
        rejectedBefore?.evidence.length,
        "非候选卡不收蒸馏证据",
      );
    });
  });

  describe("rulesReadable：读面可信位（读取接口据此把 500 与 404 分开）", () => {
    it("可读时为 true；端口读不懂（usable:false）时为 false", () => {
      assert.equal(makeStore().rulesReadable(), true);
      const scripted = scriptedRulesRepository({ reads: [{ usable: false, cards: [] }] });
      const store = otherProcess(scripted.repo);
      // rules() 在不可信读下退空数组：不把这一位暴露出来，"库读不懂"与"库里真没有"
      // 在调用方眼里同形，读取接口会把读面故障报成"规则不存在"。
      assert.deepEqual(store.rules(), []);
      assert.equal(store.rulesReadable(), false);
    });
  });

  describe("持久化", () => {
    it("冲突错误带真实推进的 revision：拿旧 expectedRevision 重放必再撞（重读才写得进）", async () => {
      const provider = makeSettingsProvider();
      provider.forceConflicts(1);
      await assert.rejects(
        provider.update(SETTINGS_NAMESPACE, { rules: [] }, 0),
        /changed since it was read/u,
      );
      // 冲突那次真的推进了 revision：拿旧的 0 重放 → CAS 拒；重读后拿 1 → 成功
      await assert.rejects(
        provider.update(SETTINGS_NAMESPACE, { rules: [] }, 0),
        /changed since it was read/u,
        "假件若只编一个 actual 而不推进 revision，坏重试就会在这里悄悄成功",
      );
      await provider.update(SETTINGS_NAMESPACE, { rules: [] }, 1);
      assert.equal(provider.revisionOf(SETTINGS_NAMESPACE), 2);
    });

    it("写入先过 schema 再落段：解析拒绝时 document 原样、revision 不前进", async () => {
      const provider = makeSettingsProvider({ [SETTINGS_NAMESPACE]: { enabled: true } });
      await assert.rejects(
        provider.update(SETTINGS_NAMESPACE, { promoteThreshold: 999 }, 0),
        /entry config rejected/u,
      );
      assert.equal(provider.revisionOf(SETTINGS_NAMESPACE), 0, "拒写的写不推进 revision");
      assert.equal(
        provider.peek(SETTINGS_NAMESPACE)?.["promoteThreshold"],
        undefined,
        "document 没有被写坏",
      );
      assert.equal(provider.peek(SETTINGS_NAMESPACE)?.["enabled"], true);
    });

    it("merge 与读取接口的原型/隔离守卫：__proto__ 落自有属性；describe 与 rawRules 交深拷贝", async () => {
      const rows = [diskRow({ id: "iso", category: CATEGORY_GATE_FAILURE, signature: "s" })];
      const isoFacet = makeRulesFacet(rows);
      // merge 层：带 __proto__ 键的 patch 落自有属性，不改掉 merged 的原型
      // （JSON.parse 造自有 __proto__ 键，structuredClone 同样保留它——这条路径真实可达）
      const poisoned = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
      await isoFacet.provider.update(SETTINGS_NAMESPACE, poisoned, 0);
      const section = isoFacet.provider.peek(SETTINGS_NAMESPACE)!;
      assert.equal(
        Object.getPrototypeOf(section) === Object.prototype,
        true,
        "写 __proto__ 不许改掉 section 的原型",
      );
      assert.equal(section["polluted"], undefined);
      // 读取接口隔离：改 describe().user / rawRules() 的返回值不许渗回假件状态
      const [descriptor] = isoFacet.provider.describe();
      assert.ok(descriptor !== undefined, "describe 至少交回本条目那一行");
      const user = descriptor.user as Record<string, unknown>;
      (user[RULES_FIELD] as unknown[]).push({ id: "污染" });
      assert.equal(isoFacet.rawRules().length, 1, "describe 交的是深拷贝");
      (isoFacet.rawRules() as unknown[]).push({ id: "污染2" });
      assert.equal(isoFacet.rawRules().length, 1, "rawRules 交的也是深拷贝");
    });

    it("规则库跨实例重载（settings 命名空间 CAS）", async () => {
      const store1 = makeStore();
      const { candidate } = await store1.report(rec() as never);
      const { id } = candidate!;
      await store1.ruleAction(id, "arm", "v2");
      const store2 = otherProcess(facet.repo);
      assert.equal(ruleById(store2, id)?.status, "armed");
      assert.equal(ruleById(store2, id)?.statement, "v2");
    });

    it("段落存量不合 schema → 端口退不可用，读空且不抛", async () => {
      // 旧实现对的是"半个 JSON 文件"，新边界下面对的是"解析不过的存量段"：
      // 注册被打回 → 读空 + 拒写（详见 describe("规则库端口 createRulesRepository")）
      const provider = makeSettingsProvider({ [SETTINGS_NAMESPACE]: { rules: "不是数组" } });
      const store = otherProcess(attachRulesRepository(provider));
      assert.equal(store.rules().length, 0);
      const receipt = await store.report(rawRec({ signature: "cmd-x" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(provider.writesOf(SETTINGS_NAMESPACE), 0);
    });

    it("maxLessonsBytes 保险丝生效；0 = 不设上限", async () => {
      const capped = makeStore({ maxLessonsBytes: 300 });
      await reportTimes(20, (i) =>
        capped.report(rec({ detail: "d".repeat(80), signature: `s${i}` }) as never),
      );
      const size = readFileSync(path.join(scratch, LEDGER_FILE_NAME), "utf8").length;
      assert.ok(size <= 300 + 200, `size=${size}`);
      // 调低上限要在没有新上报时也立刻收敛，不能等下一次 append。
      capped.setMaxLessonsBytes(120);
      const tightened = readFileSync(path.join(scratch, LEDGER_FILE_NAME), "utf8").length;
      assert.ok(tightened < size, `tightened=${tightened} size=${size}`);
      // 0 = 不限：20 条全在
      const unlimited = makeStore({ maxLessonsBytes: 0 });
      await reportTimes(20, (i) =>
        unlimited.report(rec({ detail: "d".repeat(80), signature: `s${i}` }) as never),
      );
      assert.equal(readJsonl(path.join(scratch, LEDGER_FILE_NAME)).length >= 20, true);
    });
  });

  describe("规则库端口 createRulesRepository", () => {
    it("describe().schema 的形状信息经 RuleCardSchema 分支带出全部字段名（不被 any 分支抹掉）", () => {
      const { inner } = RulesFieldSchema;
      assert.ok(inner !== undefined, "array 的元素 schema 挂在 inner 上");
      const branches = inner.list;
      assert.ok(Array.isArray(branches), "union 的分支在 list 上");
      assert.equal(branches.length, 2, "两支：RuleCardSchema 与 any（宽松判定在读取侧）");
      // 期望清单独立写死（不是从实现派生）：字段集与 lib/lesson-store.ts 的 RuleCard 一一对应
      assert.deepEqual(Object.keys(branches[0]?.dict ?? {}).toSorted(), [
        "armedAt",
        "category",
        "createdAt",
        "cwd",
        "evidence",
        "id",
        "lastSeenAt",
        "lastSuppressedAt",
        "lastViolationAt",
        "occurrences",
        "origin",
        "project",
        "recurrences",
        "samples",
        "signature",
        "sources",
        "statement",
        "status",
        "suppressed",
        "updatedAt",
        "violation",
      ]);
    });

    it("sessionEnded：读不可信 → 回 false 并留 skipped 日志（暴露账目在盘上一格未动）", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: "坏形状" }, revision: 3 },
      ]);
      const store = otherProcess(createRulesRepository(boxed.cas));
      const settled = await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(), "s-x");
      assert.equal(settled, false, "读不可信 = 清算没到达磁盘");
      assert.match(
        String(error.mock.calls.at(-1)?.[0]),
        /session settle for project .* was skipped \(rule library unreadable/u,
      );
      error.mockRestore();
    });

    it("sessionEnded 无 sessionId 且读不可信 → 日志用 unknown session 占位", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: "坏形状" }, revision: 3 },
      ]);
      const store = otherProcess(createRulesRepository(boxed.cas));
      assert.equal(await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set()), false);
      assert.match(String(error.mock.calls.at(-1)?.[0]), /unknown session: session settle/u);
      error.mockRestore();
    });

    it("migrateFragmentRules / migrateProjectKeys：CAS 耗尽 → 回 0 / 零值 + NOT persisted 日志", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const casFacet = makeRulesFacet([
        diskRow({ id: "frag-1", signature: SIGNATURE_PATH_A, cwd: "/repo/alpha" }),
        diskRow({ id: "frag-2", signature: SIGNATURE_PATH_B, cwd: "/repo/alpha" }),
      ]);
      casFacet.provider.forceConflicts(9);
      const store = new LessonStore({
        rules: casFacet.repo,
        lessonsFile: path.join(scratch, "lessons-migrate.jsonl"),
        messages: () => MESSAGES.zh,
      });
      const merged = await store.migrateFragmentRules();
      assert.equal(merged, 0, "计划值不落盘就不报数");
      assert.match(
        String(error.mock.calls[0]?.[0]),
        /fragment migration: \d+ merge\(s\) were NOT persisted/u,
      );
      const migrated = await store.migrateProjectKeys();
      assert.deepEqual(migrated, { rewrites: 0, merged: 0 }, "键迁移同样不落盘就不报数");
      assert.match(
        String(error.mock.calls[1]?.[0]),
        /project key migration: \d+ rewrite\(s\) \/ \d+ merge\(s\) were NOT persisted/u,
      );
      error.mockRestore();
    });

    it("migrateProjectKeys 有真改写但写失败 → 零值回执 + NOT persisted 日志", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      // 卡上存着过期的桶键（与 cwd 派生结果不一致）：计划里 rewrites=1，写又被拒。
      const projectFacet = makeRulesFacet([
        diskRow({ id: "stale-bucket", signature: "s", cwd: "/repo/gamma", project: "stale" }),
      ]);
      projectFacet.provider.forceConflicts(9);
      const store = new LessonStore({
        rules: projectFacet.repo,
        lessonsFile: path.join(scratch, "lessons-project-fail.jsonl"),
        messages: () => MESSAGES.zh,
      });
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 0, merged: 0 });
      assert.match(
        String(error.mock.calls[0]?.[0]),
        /project key migration: 1 rewrite\(s\) \/ 0 merge\(s\) were NOT persisted/u,
      );
      error.mockRestore();
    });

    it("surface 缺位（null，注册被打回 / 宿主无 CAS 面）→ 读不可用、写一律 rejected", async () => {
      const repo = createRulesRepository(null);
      const read = repo.load();
      assert.equal(read.usable, false, "没有 CAS 面就不许背书任何库内容");
      assert.deepEqual(read.cards, []);
      assert.equal(read.revision, -1, "哨兵 revision 取 -1：0 是官方合法版本号，不与合法值混淆");
      assert.equal(await repo.save([cardOf({ id: "x", signature: "s" })], 0), "rejected");
      // 接上 store：任何一次改动都退成 persist-failed，且回读写也不被调用
      const store = otherProcess(repo);
      const receipt = await store.report(rawRec({ signature: "cmd-none" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.reason, PERSIST_FAILED);
      assert.equal(store.rules().length, 0);
    });

    it("describe() 里没有本命名空间（注册被回收）→ 按不可用读，绝不退成空库再写回", async () => {
      const boxed = surface(() => [
        { ns: "some-other-namespace", value: { rules: [] }, revision: 3 },
      ]);
      const repo = createRulesRepository(boxed.cas);
      const read = repo.load();
      assert.equal(read.usable, false, "看不见这一段 ≠ 这段是空的");
      assert.deepEqual(read.cards, []);
      const store = otherProcess(repo);
      const receipt = await store.report(rawRec({ signature: "cmd-gone" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(boxed.updates(), 0, "不可用读不背书任何一次写");
    });

    it("descriptor 的 value 非记录 → 不可用读，绝不以当前 revision 背书写回", async () => {
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: "用户手改坏的存量段", revision: 3 },
      ]);
      const repo = createRulesRepository(boxed.cas);
      const read = repo.load();
      assert.equal(read.usable, false, "解析值读不懂 ≠ 库是空的");
      assert.deepEqual(read.cards, []);
      const store = otherProcess(repo);
      const receipt = await store.report(rawRec({ signature: "cmd-badvalue" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(boxed.updates(), 0, "不可用读不背书任何一次写");
    });

    it("value 是记录但 rules 不是数组 → 同样不可用（cardsOfValue 会把空值折成空库）", () => {
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: "junk" }, revision: 3 },
      ]);
      const read = createRulesRepository(boxed.cas).load();
      assert.equal(read.usable, false);
      assert.deepEqual(read.cards, []);
    });

    it("revision 非数字/负数/非整数 → 不可用读（绝不伪造 CAS 条件去写）", () => {
      for (const revision of ["3", Number.NaN, -1, 1.5]) {
        const boxed = surface(() => [{ ns: SETTINGS_NAMESPACE, value: { rules: [] }, revision }]);
        const read = createRulesRepository(boxed.cas).load();
        assert.equal(read.usable, false, `revision ${String(revision)} 不合形状，读按不可用退`);
        assert.deepEqual(read.cards, []);
        assert.equal(
          read.revision,
          -1,
          "不可用读的 revision 恒 -1（0 是合法版本号，不与哨兵混淆）",
        );
      }
      // 负例：非负整数 revision 正常可读，值原样交出
      const boxed = surface(() => [{ ns: SETTINGS_NAMESPACE, value: { rules: [] }, revision: 3 }]);
      const read = createRulesRepository(boxed.cas).load();
      assert.equal(read.usable, true);
      assert.equal(read.revision, 3);
    });

    it("describe() 抛错 → rules read failed 日志 + 不可用读（不外抛）；持续抛错按翻转节流，不刷屏", () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const boxed = surface(() => {
        throw new Error("宿主读不动");
      });
      const repo = createRulesRepository(boxed.cas);
      assert.equal(repo.load().usable, false);
      assert.match(String(error.mock.calls[0]?.[0]), /rules read failed: 宿主读不动/u);
      // 连续两次失败只报一次（/stats 轮询路径不许被半装配的 provider 刷屏）。
      assert.equal(repo.load().usable, false);
      assert.equal(error.mock.calls.length, 1, "抛错那一路与 corrupt 告警同款节流");
      error.mockRestore();
    });

    it("user 层不是记录（整段被写成字符串）→ 按读不懂处理，不当成原文干净放行", () => {
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: [] }, revision: 3, user: "整段被写成字符串" },
      ]);
      const read = createRulesRepository(boxed.cas).load();
      assert.equal(read.usable, false, "原文通道坏了不能当干净放行");
      assert.deepEqual(read.cards, []);
    });

    it("缺 id 的存量行读不出来但被保留并上报；条数变化再报（数据丢失不许无痕）", () => {
      const rows: unknown[] = [
        { id: "kept", category: "c", signature: "s", status: "armed" },
        { category: "c", signature: "s" },
        { id: "", signature: "s" },
      ];
      const boxed = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: rows }, revision: 1 },
      ]);
      const repo = createRulesRepository(boxed.cas);
      const read = repo.load();
      assert.equal(read.usable, true, "缺 id 的行只丢那一行，不构成读不可用");
      assert.equal(read.cards.length, 1, "好行照常读出");
      assert.match(loggedText(), /2 rule row\(s\) without a usable id kept as-is/u);
      const before = logged().length;
      repo.load();
      assert.equal(logged().length, before, "条数没变不重复刷");
      // 坏行被修掉一条 → 条数变化再报一次
      rows.pop();
      repo.load();
      assert.match(loggedText(), /1 rule row\(s\) without a usable id kept as-is/u);
    });

    it("读到过归一不了的行之后写回：坏行原样留在库里，不许被整片覆盖抹掉", async () => {
      // save 是整段替换（mergeLayers 对数组整体覆盖），归一不了的行不在 cards 里，
      // 直接写就是把用户存量删掉且无备份。坏数据可以被人工修好，被覆盖掉就找不回来。
      // 也不选"拒写"：一件坏行会锁死整个规则库（记录下来、衰减、规则动作全停），
      // 代价大于让这段坏数据继续留着等人修。
      const bad = { category: "c", signature: "s" };
      const rows: unknown[] = [{ id: "kept", category: "c", signature: "s", status: "armed" }, bad];
      let stored: readonly unknown[] = [];
      let updates = 0;
      const cas: SettingsCasSurface = {
        describe: () => [{ ns: SETTINGS_NAMESPACE, value: { rules: rows }, revision: 1 }],
        update: async (_ns: string, patch: { rules?: readonly unknown[] }): Promise<void> => {
          updates += 1;
          stored = patch.rules ?? [];
        },
      };
      const repo = createRulesRepository(cas);
      const read = repo.load();
      assert.equal(read.cards.length, 1);
      assert.equal(await repo.save(read.cards, read.revision), "persisted");
      assert.equal(updates, 1);
      assert.equal(stored.length, 2, "好行 + 坏行，一条都不许少");
      assert.deepEqual(stored[1], bad, "归一不了的那一行原样还在落盘内容里");
    });

    it("库里没有坏行时写回内容与入参等价（保留逻辑不掺东西进来）", async () => {
      const rows: unknown[] = [{ id: "kept", category: "c", signature: "s", status: "armed" }];
      let stored: readonly unknown[] = [];
      const cas: SettingsCasSurface = {
        describe: () => [{ ns: SETTINGS_NAMESPACE, value: { rules: rows }, revision: 1 }],
        update: async (_ns: string, patch: { rules?: readonly unknown[] }): Promise<void> => {
          stored = patch.rules ?? [];
        },
      };
      const repo = createRulesRepository(cas);
      const read = repo.load();
      assert.equal(await repo.save(read.cards, read.revision), "persisted");
      assert.equal(stored.length, 1);
      assert.equal((stored[0] as { id?: string }).id, "kept");
    });

    it("坏行的 evidence 按同一上限收敛；行本身与其他字段原样保留", () => {
      const long = "e".repeat(MAX_EVIDENCE_DETAIL_CHARS + 50);
      // 最后 5 条里刻意混入：超限 detail、无 detail 的记录、非记录成员——三种形状在收敛时
      // 分别走截断、原样、原样三条分支，且都不改写行本身。
      const evidence = [
        { ts: 1, source: SOURCE_DANGER_GUARD, detail: "dropped-oldest" },
        { ts: 2, source: SOURCE_DANGER_GUARD, detail: long },
        { ts: 3, source: SOURCE_DANGER_GUARD, detail: "row-3" },
        { ts: 4, source: SOURCE_DANGER_GUARD },
        "raw-entry",
        { ts: 6, source: SOURCE_DANGER_GUARD, detail: "row-6" },
      ];
      const bad = { category: "c", signature: "s", evidence, marker: "keep" };
      const capped = capDroppedRowEvidence([bad])[0] as typeof bad;
      assert.equal(capped.marker, "keep", "evidence 之外的字段不动");
      assert.equal(capped.evidence.length, MAX_EVIDENCE_ENTRIES, "只留最近 N 条");
      const [first] = capped.evidence as { detail?: string }[];
      assert.equal(first?.detail?.length, MAX_EVIDENCE_DETAIL_CHARS + 1, "超限截断并补省略号");
      assert.equal(capped.evidence[3], "raw-entry", "非记录成员原样带回");
      assert.equal(
        (capped.evidence[2] as { detail?: string }).detail,
        undefined,
        "无 detail 的记录原样带回",
      );
      assert.equal(bad.evidence.length, 6, "不改入参");
      // 不是记录、或 evidence 不是数组的行原样返回：坏行的形状未知，不做二次改写。
      const untouched = [{ plain: "string" }, { evidence: { not: "array" } }];
      assert.deepEqual(capDroppedRowEvidence(untouched), untouched);
    });

    it("坏行的 evidence 收敛发生在写到磁盘那一刻，且不影响好卡各自的收敛", async () => {
      const long = "x".repeat(MAX_EVIDENCE_DETAIL_CHARS + 20);
      const bad = {
        category: "c",
        signature: "s",
        evidence: [{ ts: 1, source: SOURCE_DANGER_GUARD, detail: long }],
      };
      const rows: unknown[] = [{ id: "kept", category: "c", signature: "s", status: "armed" }, bad];
      let stored: readonly unknown[] = [];
      const cas: SettingsCasSurface = {
        describe: () => [{ ns: SETTINGS_NAMESPACE, value: { rules: rows }, revision: 1 }],
        update: async (_ns: string, patch: { rules?: readonly unknown[] }): Promise<void> => {
          stored = patch.rules ?? [];
        },
      };
      const repo = createRulesRepository(cas);
      const read = repo.load();
      assert.equal(await repo.save(read.cards, read.revision), "persisted");
      const kept = stored[1] as { evidence: { detail: string }[] };
      assert.equal(kept.evidence[0]?.detail.length, MAX_EVIDENCE_DETAIL_CHARS + 1);
    });
  });

  describe("capEvidence（写到磁盘前的证据收敛）", () => {
    it("detail 截断到上限并加省略号；每卡只留最近 N 条；不改入参", () => {
      const long = "d".repeat(MAX_EVIDENCE_DETAIL_CHARS + 120);
      const rows: RuleCard["evidence"] = [];
      for (let index = 0; index < MAX_EVIDENCE_ENTRIES + 3; index += 1) {
        rows.push({
          ts: index + 1,
          source: "danger-guard",
          detail: index === MAX_EVIDENCE_ENTRIES + 2 ? long : `short-${index}`,
        });
      }
      const card: RuleCard = { ...cardOf({ id: "cap", signature: "sig" }), evidence: rows };
      const [capped] = capEvidence([card]);
      assert.ok(capped, "capEvidence 必须返回一张卡");
      assert.equal(capped.evidence.length, MAX_EVIDENCE_ENTRIES, "只留最近 N 条");
      const [oldest] = capped.evidence;
      assert.ok(oldest, "保留的第一条存在");
      assert.equal(oldest.ts, 4, "丢的是最旧的那几条");
      const last = capped.evidence.at(-1);
      assert.ok(last, "最后一条存在");
      assert.equal(last.detail.length, MAX_EVIDENCE_DETAIL_CHARS + 1, "超限截断并补一个省略号");
      assert.equal(last.detail.endsWith("…"), true);
      assert.equal(card.evidence.length, MAX_EVIDENCE_ENTRIES + 3, "不改入参");
    });

    it("detail 含代理对（emoji 等）时按码点截断，截断点不撕裂字符", () => {
      const head = "x".repeat(MAX_EVIDENCE_DETAIL_CHARS - 1);
      const card: RuleCard = {
        ...cardOf({ id: "astral", signature: "sig" }),
        evidence: [
          { ts: 1, source: SOURCE_DANGER_GUARD, detail: `${head}😀后面还有一段超限的正文` },
        ],
      };
      const [capped] = capEvidence([card]);
      const row = capped?.evidence[0];
      assert.ok(row);
      assert.equal(row.detail.endsWith("…"), true);
      assert.ok(row.detail.includes("😀"), "第 400 个码点恰是代理对：整字符保留，无孤立半边");
      assert.ok(row.detail.endsWith("😀…"), "截断体以完整的 emoji 收尾（无孤立代理项）");
    });

    it("digestKeys 独立按上限裁剪，不跟 evidence 的 5 条一起丢", () => {
      const card: RuleCard = {
        ...cardOf({ id: "digest-cap", signature: "sig" }),
        evidence: [{ ts: 1, source: SOURCE_DANGER_GUARD, detail: "one" }],
        digestKeys: Array.from(
          { length: MAX_DIGEST_KEYS + 2 },
          (_entry, index) => `batch-${String(index)}`,
        ),
      };
      const [capped] = capEvidence([card]);
      assert.ok(capped);
      const digestKeys = capped.digestKeys ?? [];
      assert.equal(capped.evidence.length, 1);
      assert.equal(digestKeys.length, MAX_DIGEST_KEYS);
      assert.equal(digestKeys[0], "batch-2");
      assert.equal(digestKeys.at(-1), "batch-33");
    });
  });

  describe("来源归一的日志（noteSourceFallback）", () => {
    it("超长来源 warn；非字符串来源也 warn（静默降级要有迹可循）", async () => {
      const store = makeStore();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      await store.report(rec({ source: "x".repeat(80) }) as never);
      assert.match(
        String(warn.mock.calls[0]?.[0]),
        /lesson source "x+" 不可用（非空但超 64 字符）/u,
      );
      await store.report(rec({ source: 42 }) as never);
      assert.match(String(warn.mock.calls[1]?.[0]), /lesson source "42" 不可用（类型是 number）/u);
      warn.mockRestore();
    });

    it("含控制字符的来源名拒收并告警（日志不许被伪造分行）", async () => {
      const store = makeStore();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      const receipt = await store.report(rec({ source: "a\n[lesson-loop] fake" }) as never);
      assert.equal(receipt.ok, true, "来源退 manual，上报照常入库");
      assert.match(
        String(warn.mock.calls[0]?.[0]),
        /lesson source "a\[lesson-loop\] fake" 不可用（含控制字符）/u,
      );
      warn.mockRestore();
    });

    it("非字符串来源是循环引用 → stringify 抛错也留告警，上报照常入库", async () => {
      const store = makeStore();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      const circular: Record<string, unknown> = {};
      circular["self"] = circular;
      const receipt = await store.report(rec({ source: circular }) as never);
      assert.equal(receipt.ok, true, "来源退 manual，上报不因序列化失败而丢");
      assert.match(
        String(warn.mock.calls[0]?.[0]),
        /lesson source "\[object Object\]" 不可用（类型是 object）/u,
      );
      warn.mockRestore();
    });

    it("空白/缺失来源不打假告警；函数与 bigint 载荷仍取可读形态并留告警", async () => {
      const store = makeStore();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      await store.report(rec({ source: "   " }) as never);
      await store.report(rec({ source: null }) as never);
      await store.report(rec({ source: (): void => undefined }) as never);
      await store.report(rec({ source: { count: 1n } }) as never);
      const messages = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((message) => message.includes("lesson source"));
      assert.equal(messages.length, 2, "空白与缺失不算「说了别的」；函数与 bigint 各留一条");
      assert.ok(
        messages.some((message) => message.includes("类型是 function")),
        "stringify 交 undefined 时退辨认形态",
      );
      assert.ok(
        messages.some((message) => message.includes("类型是 object")),
        "bigint 被 replacer 转成字符串后仍可读",
      );
      warn.mockRestore();
    });

    it("合法的 manual 来源不打假告警（兜底名撞名不是降级）", async () => {
      const store = makeStore();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      await store.report(rec({ source: "manual" }) as never);
      assert.equal(
        warn.mock.calls.filter((call) => String(call[0]).includes("lesson source")).length,
        0,
        "manual 是合法来源，不触发 不可用 告警",
      );
      warn.mockRestore();
    });
  });

  describe("decayVerdict 的漂移锚点（补测）", () => {
    it("numericOf 的漂移形态：非有限数与空白串退兜底，编号字符串照旧读", () => {
      const card = normalizeRuleCardRow({
        id: "drift-numeric",
        occurrences: Number.POSITIVE_INFINITY,
        violation: "   ",
        armedAt: "0x10",
      });
      assert.ok(card);
      assert.equal(card.occurrences, 0, "Infinity 不是有限数，计数退 0");
      assert.equal(card.violation, 0, "空白串不是数字（Number('') === 0 是陷阱）");
      assert.equal(card.armedAt, 16, "存量里的十六进制字符串仍按数字读");
    });

    it("armedAt 漂移成 0 → 锚点落回 now，刚升格的卡不被判「早已挂满」", () => {
      const card = cardOf({ id: "d0", signature: "s", status: "armed", armedAt: 0, createdAt: 0 });
      assert.equal(decayVerdict(card, DEFAULT_DECAY, Date.now()), "keep");
    });

    it("恰好挂满 decayDays 也算挂满（>= 规则）", () => {
      const armedAt = Date.now() - DEFAULT_DECAY.decayDays * 86_400_000;
      const card = cardOf({
        id: "d1",
        signature: "s",
        status: "armed",
        armedAt,
        violation: 0,
        suppressed: 0,
      });
      assert.equal(decayVerdict(card, DEFAULT_DECAY, Date.now()), "undeterminable");
    });

    it("脏计数（violation=3, suppressed=-3）不许让 Infinity 替卡做降级决定", () => {
      // 读取侧归一会把负数钳回 0（countField）；这里在归一之后的卡上改回脏值，
      // 钉的是裁决自身的分母守卫（decayVerdict 也可能被未经归一的调用方喂到）。
      const card = {
        ...cardOf({ id: "d2", signature: "s", status: "armed", armedAt: Date.now() }),
        violation: 3,
        suppressed: -3,
      };
      assert.equal(decayVerdict(card, DEFAULT_DECAY, Date.now()), "keep");
    });
  });

  describe("cardsOfValue 的 corrupted 标记（补测）", () => {
    it("rules 键在但不是数组 → corrupted=true，不与合法空库混淆", () => {
      const projection = cardsOfValue({ rules: "乱码" });
      assert.deepEqual(projection.cards, []);
      assert.equal(projection.corrupted, true);
      assert.equal(cardsOfValue({ rules: [] }).corrupted, false, "合法空库不是读不懂");
      assert.equal(cardsOfValue({}).corrupted, false, "键缺席也不是读不懂");
      // value 根本不是记录（整段坏值）：取不到 rules 键，同样不是"读懂了空库"。
      const broken = cardsOfValue("乱码");
      assert.deepEqual(broken.cards, []);
      assert.equal(broken.corrupted, false, "value 非记录时原文缺席，corrupted 由调用方另判");
    });
  });

  describe("recentLessons / lessonsCount", () => {
    it("lessonsCount 只数归一得了的行：可解析但缺 category 的行不计", async () => {
      const store = makeStore();
      await store.report(rec() as never);
      // 原始行缺 category（normalizeLessonRow 返回 null）：行在文件里、计数不含它。
      appendJsonlRaw(path.join(scratch, LEDGER_FILE_NAME), { ts: 1, source: "manual" });
      assert.equal(store.recentLessons().length, 1, "列表只收归一得了的行");
      assert.equal(store.lessonsCount(), 1, "计数与列表用同一套归一规则");
    });

    it("空白 category 的存量行不丢弃，归一到 unknown（别让一条坏行从读取接口消失）", async () => {
      const store = makeStore();
      appendJsonlRaw(path.join(scratch, LEDGER_FILE_NAME), {
        ts: 1,
        source: "manual",
        category: "   ",
        signature: "s",
        detail: "d",
        project: PROJECT_KEY_FIXTURE,
      });
      const rows = store.recentLessons();
      assert.equal(rows.length, 1, "行保留");
      assert.equal(rows[0]?.category, "unknown", "空白分类折进明确的兜底桶");
    });

    it("project 过滤 + limit 语义（≤0 全量）", async () => {
      const store = makeStore();
      await store.report(rec() as never);
      await store.report(rec({ project: "other" }) as never);
      await store.report(rec() as never);
      assert.equal(store.lessonsCount(), 3);
      assert.equal(store.recentLessons(PROJECT_KEY_FIXTURE).length, 2);
      assert.equal(store.recentLessons(PROJECT_KEY_FIXTURE, 1).length, 1);
    });
  });

  describe("configure", () => {
    it("运行时阈值同步生效", async () => {
      const store = makeStore({ promoteThreshold: 5 });
      const { candidate } = await store.report(rec() as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s");
      await reportTimes(3, () => store.report(rec() as never));
      // 默认 demoteMinSamples=5：3 复发 + 1 被遵守 = 4 样本不足 → 仍 armed
      assert.equal(ruleById(store, id)?.status, "armed");
      store.configure({ demoteMinSamples: 1 });
      await store.report(rec() as never);
      assert.equal(ruleById(store, id)?.status, "demoted");
    });
  });

  describe("readJsonl 容错（事件流水）", () => {
    it("缺文件返回空", async () => {
      assert.deepEqual(readJsonl(path.join(scratch, "nope.jsonl")), []);
    });

    it("文件不可读（路径是目录）→ 空表不抛，且留一条按文件去重的 warn（与'没有流水'分得开）", async () => {
      assert.deepEqual(readJsonl(scratch), []);
      assert.match(loggedText(), /lesson ledger unreadable/u);
      // 第二次同因失败不再重复刷（错误摘要没变）
      readJsonl(scratch);
      assert.equal(logged().length, 1);
      // 换一个不可读路径（错误摘要按文件去重）→ 再报一次
      const other = path.join(scratch, "另一个目录");
      mkdirSync(other);
      readJsonl(other);
      assert.equal(logged().length, 2);
    });

    it("JSONL 坏行跳过并汇总 warn 一次", async () => {
      const file = path.join(scratch, LEDGER_FILE_NAME);
      writeFileSync(
        file,
        [
          JSON.stringify({ category: "c", signature: "s1", detail: "ok" }),
          "{不是 json",
          "42",
          "",
          "   ",
        ].join("\n"),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      assert.equal(readJsonl(file).length, 1);
      assert.equal(warn.mock.calls.length, 1);
      assert.match(String(warn.mock.calls[0]?.[0]), /2 malformed lesson line/u);
      warn.mockRestore();
    });
  });

  describe("存量字段漂移逐字段归一（item 2）", () => {
    it("缺 evidence/sources 的存量卡：读入即补默认，report 不再永久抛错", async () => {
      seedRules([
        {
          id: "rule-legacy",
          project: PROJECT_KEY_FIXTURE,
          category: CATEGORY_GATE_FAILURE,
          signature: SIGNATURE_GATE_COMMAND,
          statement: "旧版本卡片没有 evidence/sources/recurrences/origin",
          status: "armed",
          createdAt: 1,
          updatedAt: 2,
          occurrences: 3,
          violation: 4,
          suppressed: 5,
        },
      ]);
      const store = freshStore();
      const card = store.rules()[0]!;
      assert.deepEqual(card.evidence, []);
      assert.deepEqual(card.sources, []);
      assert.equal(card.recurrences, 0);
      assert.equal(card.origin, "threshold");
      // 这条就是旧实现里抛 TypeError 的路径（rule.evidence.push / sources.includes）
      const receipt = await store.report(
        rec({
          category: CATEGORY_GATE_FAILURE,
          signature: SIGNATURE_GATE_COMMAND,
          detail: "再来一次",
        }) as never,
      );
      assert.equal(receipt.violationOf?.violation, 5);
      assert.equal(store.rules()[0]?.evidence.length, 1);
      assert.deepEqual(store.rules()[0]?.sources, [SOURCE_DANGER_GUARD]);
    });

    it("类型漂移：ts/计数写成字符串、status 未知、可选时间戳写成垃圾 → 全部归一", async () => {
      const seeded = seedRules([
        {
          id: "rule-drift",
          project: null,
          category: 7,
          signature: "  pnpm   check  ",
          statement: 99,
          status: "active",
          createdAt: "1700000000001",
          updatedAt: undefined,
          occurrences: "4",
          sources: SOURCE_DANGER_GUARD,
          violation: null,
          suppressed: Number.NaN,
          recurrences: true,
          armedAt: "yesterday",
          lastSeenAt: 1_700_000_000_002,
          lastViolationAt: "1700000000003",
          lastSuppressedAt: {},
          evidence: [
            null,
            5,
            { ts: "x", source: "unknown-bot", detail: 12 },
            { ts: 1, source: "", detail: "空来源退 manual" },
          ],
          origin: "robot",
        },
      ]);
      const [card] = seeded.persisted();
      assert.ok(card !== undefined);
      assert.equal(card.project, "default");
      assert.equal(card.category, "unknown");
      assert.equal(card.signature, SIGNATURE_GATE_COMMAND);
      assert.equal(card.statement, "");
      // 漂移状态退 archived：不注入、不度量，人工可 revive
      assert.equal(card.status, "archived");
      assert.equal(card.createdAt, 1_700_000_000_001);
      assert.equal(card.updatedAt, 0);
      assert.equal(card.occurrences, 4);
      assert.deepEqual(card.sources, []);
      assert.equal(card.violation, 0);
      assert.equal(card.suppressed, 0);
      assert.equal(card.recurrences, 0);
      assert.equal(card.origin, "threshold");
      assert.equal("armedAt" in card, false);
      assert.equal(card.lastSeenAt, 1_700_000_000_002);
      assert.equal(card.lastViolationAt, 1_700_000_000_003);
      assert.equal("lastSuppressedAt" in card, false);
      // source 是开放集：第三方插件自报的家门原样保留，只有空/非字符串才退 manual
      assert.deepEqual(card.evidence, [
        { ts: 0, source: "unknown-bot", detail: "" },
        { ts: 1, source: "manual", detail: "空来源退 manual" },
      ]);
    });

    it("无 id / 空 id 的行丢掉，其余照常读出", async () => {
      const seeded = seedRules([
        { category: "c", signature: "s", status: "armed" },
        { id: "", status: "armed", signature: "s" },
        { id: "rule-kept", category: "c", signature: "s", status: "armed" },
      ]);
      const rules = seeded.persisted();
      assert.equal(rules.length, 1);
      assert.equal(rules[0]?.id, "rule-kept");
    });

    it("可选时间戳齐备时原样读出（armedAt/lastSeenAt/lastViolationAt/lastSuppressedAt）", async () => {
      const store = freshStore();
      const receipt = await store.report(rec({ sessionId: "s-1" }) as never);
      const { id } = receipt.candidate!;
      await store.ruleAction(id, "arm");
      // pass 传的是细签名（路径），键折叠后仍要命中同一张卡——键漂移回归
      assert.equal(
        store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, SIGNATURE_PATH_A)?.id,
        id,
      );
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]), "s-1");
      // 表外类别的另一张卡：不碰上面这张 armed 卡的 violation 记录下来
      await store.report(rawRec({ signature: SIGNATURE_PATH_OTHER }) as never);
      const [card] = facet.persisted();
      assert.equal(typeof card?.armedAt, "number");
      assert.equal(typeof card?.lastSeenAt, "number");
      assert.equal(typeof card?.lastSuppressedAt, "number");
      assert.equal("lastViolationAt" in (card ?? {}), false);
      // 教训行的 sessionId 是字符串 → 原样带出
      assert.equal(store.recentLessons()[0]?.sessionId, "s-1");
    });

    it("教训行漂移：非数字 ts/缺 project/source/detail/turn、evidence 非对象都归一", async () => {
      writeFileSync(
        lessonsFile(),
        [
          JSON.stringify({
            category: CATEGORY_GATE_FAILURE,
            signature: SIGNATURE_GATE_COMMAND,
            ts: "1700000000009",
            source: "ghost-plugin",
            project: null,
            detail: 42,
            turn: "3",
            sessionId: 77,
            evidence: ["not", "a", "record"],
          }),
          JSON.stringify({ category: "c", signature: "s", ts: null, turn: null, evidence: {} }),
          JSON.stringify({ category: "c", ts: 1 }),
        ].join("\n"),
      );
      const store = freshStore();
      const lessons = store.recentLessons();
      assert.equal(lessons.length, 2);
      const first = lessons[0]!;
      assert.equal(first.ts, 1_700_000_000_009);
      // source 开放集：自报家门非空且不超限就原样保留（下面第二行没写 source，才退 manual）
      assert.equal(first.source, "ghost-plugin");
      assert.equal(first.project, "default");
      assert.equal(first.detail, "");
      assert.equal(first.turn, 3);
      assert.equal("sessionId" in first, false);
      assert.equal("evidence" in first, false);
      const second = lessons[1]!;
      assert.equal(second.ts, 0);
      assert.equal(second.source, "manual");
      assert.equal(second.detail, "");
      assert.equal("turn" in second, false);
      assert.deepEqual(second.evidence, {});
      // 缺 signature 的行仍整行丢弃（ruleKey 的组成键，缺了无法归并）
      assert.equal(
        lessons.every((row) => "signature" in row),
        true,
      );
    });
  });

  describe("写到磁盘失败可观测（规则库写不进）", () => {
    // 写失败的 error 日志形状另有专测（test/rules-namespace.test.ts），这里只断言回执
    beforeEach(() => {
      vi.spyOn(console, "error").mockImplementation(() => {
        // 屏蔽热路径日志，保持报告可读
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("report 的每条回执都带 ok:false + reason（新卡/候选/armed/revive/只补证据）", async () => {
      facet = stuckFacet([
        stuckRow("s-cand", "candidate", { occurrences: 1 }),
        stuckRow("s-armed", "armed", { violation: 1 }),
        stuckRow("s-rej", "rejected", { recurrences: 2 }),
        stuckRow("s-arch", "archived"),
      ]);
      const store = makeStore();
      // 回执对象如实带本次改动（计划态不被回滚），但 ok/reason 讲真话：没存住
      const created = await store.report(rawRec({ signature: "s-new" }) as never);
      assert.equal(created.ok, false);
      assert.equal(created.reason, PERSIST_FAILED);
      assert.equal(created.ready, false);
      assert.equal(created.candidate?.occurrences, 1);
      const candidate = await store.report(rawRec({ signature: "s-cand" }) as never);
      assert.equal(candidate.reason, PERSIST_FAILED);
      assert.equal(candidate.candidate?.occurrences, 2);
      const violation = await store.report(rawRec({ signature: "s-armed" }) as never);
      assert.equal(violation.reason, PERSIST_FAILED);
      assert.equal(violation.violationOf?.violation, 2);
      const revived = await store.report(rawRec({ signature: "s-rej" }) as never);
      assert.equal(revived.ok, false);
      assert.equal(revived.reason, PERSIST_FAILED);
      assert.equal(revived.candidate?.status, "candidate");
      assert.equal(revived.ready, false, "没存住就不许催人工审");
      const settled = await store.report(rawRec({ signature: "s-arch" }) as never);
      assert.equal(settled.ok, false);
      assert.equal(settled.reason, PERSIST_FAILED);
      // 失败写不许破坏已持久化的库：既没被空库覆写，也没有半写
      const survivorIds = facet.persisted().map((row) => row.id);
      assert.deepEqual(survivorIds.toSorted(), ["s-arch", "s-armed", "s-cand", "s-rej"]);
      assert.equal(facet.persisted().find((row) => row.id === "s-cand")?.occurrences, 1);
    });

    it("达 promoteThreshold 的新卡在无法写到磁盘时不报 ready", async () => {
      facet = stuckFacet();
      const store = makeStore();
      const ready = await store.report(rawRec({ signature: "s1" }) as never);
      assert.equal(ready.ready, false);
      store.configure({ promoteThreshold: 1 });
      const second = await store.report(rawRec({ signature: "s2" }) as never);
      assert.equal(second.ok, false);
      assert.equal(second.ready, false);
    });

    it("ruleAction 没存住 → persist-failed（端点据此回 500），库里仍是旧状态", async () => {
      // 同一 id 在本用例里出现三次（造卡、动作、回读），提成局部名免得撞 no-duplicate-string。
      const armId = "s-arm";
      facet = stuckFacet([stuckRow(armId, "candidate")]);
      const store = makeStore();
      assert.equal(await store.ruleAction(armId, "arm"), OUTCOME_PERSIST_FAILED);
      assert.equal(ruleById(store, armId)?.status, "candidate", "失败写不得冒充已生效");
      assert.equal(await store.ruleAction("rule-nope", "arm"), "not-found");
      assert.equal(facet.provider.writesOf(SETTINGS_NAMESPACE), 0);
    });

    it("save 回执 rejected：一笔改动只写一次，绝不做无谓重试", async () => {
      const scripted = scriptedRulesRepository({ outcomes: ["rejected"] });
      const store = otherProcess(scripted.repo);
      const receipt = await store.report(rawRec({ signature: "s-drop" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.reason, PERSIST_FAILED);
      // rejected 不是"该重试"（只有 conflict 才重读重放）：读一次、写一次就收手
      assert.equal(scripted.loads(), 1);
      assert.equal(scripted.saves(), 1);
      // 下一笔改动同样只写一次，且失败始终以回执对外——不抛到守卫热路径
      await store.report(rawRec({ signature: "s-drop-2" }) as never);
      assert.equal(scripted.saves(), 2);
    });

    it("conflict 连续超过 RULES_CAS_RETRY_LIMIT → 仍回执 PERSIST_FAILED 且不再重试", async () => {
      const scripted = scriptedRulesRepository({ outcomes: ["conflict"] });
      const store = otherProcess(scripted.repo);
      const receipt = await store.report(rawRec({ signature: "s-loop" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.reason, PERSIST_FAILED);
      // 首次写 + 上限内的三次重放，然后收手（不越界、不死循环、不外抛）
      assert.equal(scripted.saves(), CAS_RETRY_LIMIT + 1);
      assert.equal(scripted.loads(), CAS_RETRY_LIMIT + 1);
    });

    it("conflict 后重放：重读确实发生，最终写回的数组含双方数据（映射 6）", async () => {
      const theirs = cardOf({ id: "peer", signature: "cmd-peer" });
      const scripted = scriptedRulesRepository({
        reads: [
          { cards: [], revision: 5 },
          { cards: [theirs], revision: 6 },
        ],
        outcomes: ["conflict", "persisted"],
      });
      const store = otherProcess(scripted.repo);
      const receipt = await store.report(rawRec({ signature: "cmd-mine" }) as never);
      assert.equal(receipt.ok, true);
      assert.equal(receipt.reason, undefined);
      assert.equal(scripted.loads(), 2, "冲突后必须重读，而不是拿旧数组再写");
      assert.equal(scripted.saves(), 2, "只用掉一次重试（远低于上限）");
      const [first, second] = scripted.batches();
      assert.deepEqual(
        first?.cards.map((row) => row.signature),
        ["cmd-mine"],
      );
      assert.equal(first.revision, 5);
      assert.deepEqual(second?.cards.map((row) => row.signature).toSorted(), [
        "cmd-mine",
        "cmd-peer",
      ]);
      assert.equal(second.revision, 6, "CAS 条件跟的是重读后的新 revision");
    });

    it("真 provider 的 revision 竞争走同一条重放路，两边卡都在", async () => {
      facet = makeRulesFacet();
      const store = makeStore();
      await store.report(rawRec({ signature: "cmd-a" }) as never);
      // 强制下一次写撞 SettingsConflictError（等价于"别处刚推进了 revision"）
      facet.provider.forceConflicts(1);
      const receipt = await store.report(rawRec({ signature: "cmd-b" }) as never);
      assert.equal(receipt.ok, true);
      assert.deepEqual(persistedSigsOf(facet), ["cmd-a", "cmd-b"]);
      assert.equal(
        facet.provider.loadsOf(SETTINGS_NAMESPACE),
        3,
        "一次写前重读 + 冲突后再重读一次",
      );
      assert.equal(facet.provider.writesOf(SETTINGS_NAMESPACE), 2, "首次写成功 + 重放写成功");
    });

    it("revive 达阈值时同样把写到磁盘失败带回来", async () => {
      facet = stuckFacet([stuckRow("s-rev", "rejected", { recurrences: 2, occurrences: 2 })]);
      const store = makeStore();
      const revived = await store.report(rawRec({ signature: "s-rev" }) as never);
      assert.equal(revived.candidate?.status, "candidate");
      assert.equal(revived.ok, false);
      assert.equal(revived.reason, PERSIST_FAILED);
      assert.equal(ruleById(store, "s-rev")?.status, "rejected", "库里仍按旧状态读");
    });

    it("规则写失败后重试同一条教训：流水只留一行，规则卡只加一次", async () => {
      // report 的两笔写没有事务：流水（cache 追加）在前、规则库（settings CAS）在后。
      // 上一次规则库写失败、调用方按回执重试时，若不认得"这条流水已经写过"，就会在流水
      // 里留下两条"这条教训发生过"，而规则卡只累加一次——两个计数从此对不上。
      const scripted = scriptedRulesRepository({ outcomes: ["rejected", "persisted"] });
      const store = makeStore({ rules: scripted.repo });
      const first = await store.report(rec() as never);
      assert.equal(first.ok, false, "第一次规则面被拒：回执如实说没生效");
      const second = await store.report(rec() as never);
      assert.equal(second.ok, true, "重试这次规则面写成了");
      const rows = readJsonl(path.join(scratch, LEDGER_FILE_NAME));
      assert.equal(rows.length, 1, "同一条教训重试不追加第二行流水");
      // 端口记录下来：两次 save 各带一张卡、occurrences 都是 1——重试没有把同一条教训
      // 在规则库里累加两次（若流水去重顺手把规则库那次也折了，这里会少一次写）。
      assert.equal(scripted.saves(), 2, "规则库照常各写一次（去重只针对流水）");
      for (const [index, batch] of scripted.batches().entries()) {
        assert.equal(batch.cards.length, 1, `第 ${String(index + 1)} 次写回执带一张卡`);
        assert.equal(batch.cards[0]!.occurrences, 1, `第 ${String(index + 1)} 次写不带二次累加`);
      }
    });

    it("换一条教训（不同签名或不同会话轮次）照常各写一行流水", async () => {
      // 去重只认"同一次发生"：签名/会话/轮次/细节任何一位变了就是另一件事，
      // 上一笔失败的记号不许顶掉它。
      const scripted = scriptedRulesRepository({
        outcomes: ["rejected", "persisted", "persisted"],
      });
      const store = makeStore({ rules: scripted.repo });
      const firstRetry = await store.report(rec() as never);
      assert.equal(firstRetry.ok, false);
      const otherLesson = await store.report(rec({ signature: "another" }) as never);
      assert.equal(otherLesson.ok, true);
      const secondRetry = await store.report(rec() as never);
      assert.equal(secondRetry.ok, true);
      const rows = readJsonl(path.join(scratch, LEDGER_FILE_NAME));
      // 三行各是三次不同发生：①原条目（规则库失败）②另一签名 ③原条目在此后的
      // 真实再次发生（②已成功，记号已清，故③照写）。
      assert.equal(rows.length, 3, "记号只吃掉紧邻那一次重试，不吃掉后来的真实发生");
      assert.deepEqual(
        rows.map((row) => row["signature"]),
        [SIGNATURE_PATH_A, "another", SIGNATURE_PATH_A],
      );
    });

    it("规则写成功之后不残留去重记号：同一教训再次真实发生要能再落一行", async () => {
      const scripted = scriptedRulesRepository({ outcomes: ["persisted", "persisted"] });
      const store = makeStore({ rules: scripted.repo });
      const once = await store.report(rec() as never);
      assert.equal(once.ok, true);
      const twice = await store.report(rec() as never);
      assert.equal(twice.ok, true);
      const rows = readJsonl(path.join(scratch, LEDGER_FILE_NAME));
      assert.equal(rows.length, 2, "两次真实发生各落一行（上次成功后记号必须清掉）");
    });

    it("lessons.jsonl 写不进（父路径是文件）→ 只记日志，report 仍返回候选回执", async () => {
      const blocker = path.join(scratch, "afile");
      writeFileSync(blocker, "x");
      const store = new LessonStore({
        lessonsFile: path.join(blocker, "nested", LEDGER_FILE_NAME),
        rules: facet.repo,
        messages: () => MESSAGES.zh,
        now: () => 1_700_000_000_000,
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const receipt = await store.report(rec() as never);
      assert.equal(receipt.ok, true);
      assert.match(String(error.mock.calls[0]?.[0]), /lesson append failed/u);
      error.mockRestore();
    });
  });

  describe("appendJsonl 磁盘保险丝（裁剪与追加共用一把锁）", () => {
    it("单行超限且切到只剩 2 行 → 停手（不制造空文件、不截单行）", () => {
      const file = path.join(scratch, "one.jsonl");
      const huge = `${"x".repeat(500)}\n`;
      writeFileSync(file, huge);
      appendJsonl(file, { a: 1 }, 10);
      assert.equal(
        readFileSync(file, "utf8"),
        `${huge}${payloadOf({ a: 1 })}`,
        "超限的单行原样留着",
      );
      const two = `${"y".repeat(50)}\n${"z".repeat(50)}\n`;
      writeFileSync(file, two);
      appendJsonl(file, { a: 2 }, 10);
      // 半收缩到 ["zzz…", ""] 即 2 行：宁可超限也不清空用户的最后一行
      assert.equal(readFileSync(file, "utf8"), `${"z".repeat(50)}\n${payloadOf({ a: 2 })}`);
    });

    it("半收缩切点落在空行 → 去前置换行、仍超限继续收缩；裁剪失败不误伤追加", () => {
      const file = path.join(scratch, "many.jsonl");
      writeFileSync(file, "aaaa\nbbbb\n\ncccc\n");
      appendJsonl(file, { a: 1 }, 3);
      assert.equal(readFileSync(file, "utf8"), `cccc\n${payloadOf({ a: 1 })}`);
      const big = path.join(scratch, "big.jsonl");
      writeFileSync(big, "1234567890\n".repeat(6));
      appendJsonl(big, { a: 2 }, 5);
      // 裁到半程即停（判据在 shared）：上限 = 裁剪结果那 30 字节 + 本次追加的一行
      assert.ok(statSync(big).size <= 30 + payloadOf({ a: 2 }).length);
      // 文件还不存在：裁剪的 statSync 先炸（吞掉），追加照常把它建出来
      const fresh = path.join(scratch, "fresh.jsonl");
      appendJsonl(fresh, { a: 3 }, 5);
      assert.equal(readFileSync(fresh, "utf8"), payloadOf({ a: 3 }));
    });

    it("appendJsonl 自建缺失目录；尺寸没超阈值时裁剪不做任何事", () => {
      const file = path.join(scratch, "deep", "nested", LEDGER_FILE_NAME);
      appendJsonl(file, { a: 1 }, 0);
      assert.equal(readJsonl(file).length, 1);
      appendJsonl(file, { a: 2 }, 1_000_000);
      assert.equal(readJsonl(file).length, 2, "阈值远大于文件：裁剪不动作，追加照常");
    });

    it("已存在但**空**的文件：行边界判定不越界，直接追加", async () => {
      const file = path.join(scratch, "empty.jsonl");
      writeFileSync(file, "");
      appendJsonl(file, { a: 1 }, 0);
      appendJsonl(file, { a: 2 }, 0);
      assert.deepEqual(
        readJsonl(file).map((row) => row["a"]),
        [1, 2],
        "空文件不该触发补换行（那会写出一条空行）",
      );
    });

    it("残尾保护：文件尾是半行时先补换行，本次记录仍可解析（不然与残行拼成一条坏行被整条丢掉）", async () => {
      const file = path.join(scratch, "torn.jsonl");
      const torn = '{"category":"c","signature":"s1"';
      writeFileSync(file, torn);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      appendJsonl(file, { category: "c", signature: "s2" }, 0);
      const rows = readJsonl(file);
      assert.deepEqual(
        rows.map((row) => row["signature"]),
        ["s2"],
        "新记录必须自成一行（修复前它与残行合并成坏行、整条消失）",
      );
      assert.equal(
        readFileSync(file, "utf8"),
        `${torn}\n${JSON.stringify({ category: "c", signature: "s2" })}\n`,
        "残行字节保留在盘上（补换行而不是删数据），只让读侧如实报坏行",
      );
      assert.match(String(warn.mock.calls[0]?.[0]), /1 malformed lesson line/u);
      warn.mockRestore();
    });

    it("坏行 warn 只在计数变化时出现（/stats 每轮全量读不刷屏）", async () => {
      const file = path.join(scratch, "bad.jsonl");
      writeFileSync(file, `{坏行\n${JSON.stringify({ a: 1 })}\n`);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // 断言在下方
      });
      readJsonl(file);
      readJsonl(file);
      readJsonl(file);
      assert.equal(warn.mock.calls.length, 1, "计数没变就不该重复 warn");
      appendFileSync(file, "{第二条坏行\n");
      readJsonl(file);
      assert.equal(warn.mock.calls.length, 2, "坏行数变了要再报一次");
      warn.mockRestore();
    });

    it("锁被别的进程持有（新锁）→ 追加照常、裁剪跳过，且不碰别人的锁", () => {
      const file = path.join(scratch, "busy.jsonl");
      const lock = `${file}.lock`;
      const oversized = `${"a".repeat(200)}\n`;
      writeFileSync(file, oversized);
      writeFileSync(lock, "");
      appendJsonl(file, { a: 1 }, 10);
      assert.equal(
        readFileSync(file, "utf8"),
        `${oversized}${payloadOf({ a: 1 })}`,
        "拿不到锁只跳过裁剪：超限的流水原样留着",
      );
      assert.ok(existsSync(lock), "别人的锁不得被我们顺手删掉");
    });

    it("陈旧锁（超 10s 没释放）→ 接管后照常裁剪，临界区结束归还锁", () => {
      const file = path.join(scratch, "stale.jsonl");
      const lock = `${file}.lock`;
      writeFileSync(file, `${"a".repeat(100)}\n${"b".repeat(100)}\n`);
      writeFileSync(lock, "");
      const past = new Date(Date.now() - 60_000);
      utimesSync(lock, past, past);
      appendJsonl(file, { a: 1 }, 10);
      const text = readFileSync(file, "utf8");
      assert.ok(!text.includes("a".repeat(100)), "陈旧锁被接管：更旧的那段裁掉了");
      assert.ok(text.includes("b".repeat(100)), "最新那段留着");
      assert.ok(text.endsWith(payloadOf({ a: 1 })), "本次追加落在新文件尾");
      assert.ok(!existsSync(lock), "接管成功=我们成了持有者，临界区结束要释放");
    });

    it("陈旧锁但接管失败（锁路径是目录）→ 跳过裁剪也不丢本次追加", () => {
      const file = path.join(scratch, "dirlock.jsonl");
      const lock = `${file}.lock`;
      const oversized = `${"a".repeat(200)}\n`;
      writeFileSync(file, oversized);
      mkdirSync(lock);
      const past = new Date(Date.now() - 60_000);
      utimesSync(lock, past, past);
      appendJsonl(file, { a: 1 }, 10);
      assert.equal(
        readFileSync(file, "utf8"),
        `${oversized}${payloadOf({ a: 1 })}`,
        "接管失败（rm 不动目录）只跳过裁剪",
      );
      assert.ok(existsSync(lock), "接管失败的锁保持原样");
    });

    it("追加目标本身写不进（是目录）→ 只日志，且失败路径也释放锁", () => {
      const target = path.join(scratch, "dir-target");
      mkdirSync(target);
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      appendJsonl(target, { a: 1 }, 10);
      assert.match(String(error.mock.calls[0]?.[0]), /lesson append failed/u);
      error.mockRestore();
      assert.ok(!existsSync(`${target}.lock`), "临界区失败由 finally 释放锁，别让后来者等陈旧");
    });
  });

  describe("阈值与工具函数归一", () => {
    it("errorText（原 describeError，已收敛到 shared）：Error 取 message，其它抛出形态原样兜住", async () => {
      assert.equal(errorText(new Error("炸了")), "炸了");
      assert.equal(errorText("字符串抛出"), "字符串抛出");
    });

    it("normalizeSignature 非字符串 → 空串，并留一条可观测信号（否则缺签名上报会被静默归并成同键）", async () => {
      assert.equal(normalizeSignature(42), "");
      assert.equal(normalizeSignature(null), "");
      assert.match(loggedText(), /lesson signature is not a string \(number\)/u);
      assert.match(loggedText(), /lesson signature is not a string \(object\)/u);
    });

    it("deriveProject：无斜杠/尾斜杠/空格目录都归一", async () => {
      assert.match(deriveProject("plain-repo"), /^plain-repo-[0-9a-f]{8}$/u);
      assert.match(deriveProject("/a/b/"), /^b-[0-9a-f]{8}$/u);
      assert.match(deriveProject("/a/my repo"), /^my_repo-[0-9a-f]{8}$/u);
      assert.equal(deriveProject("   "), "default");
      assert.equal(deriveProject("//"), "default");
    });

    it("draftStatement 覆盖每个已知分类", async () => {
      assert.match(draftStatement(CATEGORY_DANGEROUS_BASH, "rm -rf", MESSAGES.zh), /危险 shell/u);
      assert.match(draftStatement(CATEGORY_SECRET_PATH, ".env", MESSAGES.zh), /密钥/u);
      assert.match(
        draftStatement(CATEGORY_TRANSIENT_FAILURE, "cavoti code", MESSAGES.zh),
        /瞬时失败/u,
      );
      assert.match(draftStatement("max-tokens", "sig", MESSAGES.zh), /分段交付/u);
      assert.match(draftStatement("unfinished-turn", "sig", MESSAGES.zh), /勾一项/u);
      assert.equal(draftStatement(CATEGORY_FEEDBACK_DIGEST, "模型原话", MESSAGES.zh), "模型原话");
    });

    it("promoteThreshold / reviveThreshold 非法值退默认，越界值收敛", async () => {
      const store = new LessonStore({
        lessonsFile: path.join(scratch, LEDGER_FILE_NAME),
        rules: facet.repo,
        promoteThreshold: "not-a-number" as never,
        reviveThreshold: 99,
        messages: () => MESSAGES.zh,
        now: () => 1_700_000_000_000,
      });
      // 非法 promoteThreshold → 默认 3：前两次不 ready，第三次才 ready
      const firstReport = await store.report(rawRec({ signature: "sig-a" }) as never);
      assert.equal(firstReport.ready, false);
      const secondReport = await store.report(rawRec({ signature: "sig-a" }) as never);
      assert.equal(secondReport.ready, false);
      const thirdReport = await store.report(rawRec({ signature: "sig-a" }) as never);
      assert.equal(thirdReport.ready, true);
      // reviveThreshold 99 → 收敛到 20：第 19 次复发仍 rejected，第 20 次回候选
      const rejectedReport = await store.report(rawRec({ signature: "sig-b" }) as never);
      const rejectedId = rejectedReport.candidate!.id;
      await store.ruleAction(rejectedId, "reject");
      await reportTimes(19, () => store.report(rawRec({ signature: "sig-b" }) as never));
      assert.equal(ruleById(store, rejectedId)?.status, "rejected");
      await store.report(rawRec({ signature: "sig-b" }) as never);
      assert.equal(ruleById(store, rejectedId)?.status, "candidate");
      // 非法 reviveThreshold → 默认 3
      const store2 = new LessonStore({
        lessonsFile: path.join(scratch, "lessons2.jsonl"),
        rules: makeRulesFacet().repo,
        reviveThreshold: Number.NaN,
        messages: () => MESSAGES.zh,
        now: () => 1_700_000_000_000,
      });
      const secondReceipt = await store2.report(rawRec({ signature: "sig-c" }) as never);
      const second = secondReceipt.candidate!;
      await store2.ruleAction(second.id, "reject");
      await store2.report(rawRec({ signature: "sig-c" }) as never);
      await store2.report(rawRec({ signature: "sig-c" }) as never);
      assert.equal(ruleById(store2, second.id)?.status, "rejected");
      await store2.report(rawRec({ signature: "sig-c" }) as never);
      assert.equal(ruleById(store2, second.id)?.status, "candidate");
    });

    it("configure 忽略非数值与白名单外的键", async () => {
      const store = makeStore();
      store.configure({ promoteThreshold: 2, maxLessonsBytes: Number.NaN });
      const seededReceipt = await store.report(rawRec({ signature: "a" }) as never);
      assert.equal(seededReceipt.candidate?.occurrences, 1);
      const promotedReceipt = await store.report(rawRec({ signature: "a" }) as never);
      assert.equal(promotedReceipt.ready, true);
      store.configure({ legacyKey: 7 } as never);
      store.configure({ decayDays: 5 });
      assert.equal(store.rules().length, 1);
    });

    it("configure 把 maxStatementChars 收敛到 1-100000（界面值 = 生效值）", async () => {
      const store = makeStore();
      const receipt = await store.report(rec() as never);
      const { id } = receipt.candidate!;
      store.configure({ maxStatementChars: 0 });
      assert.equal(
        await store.ruleAction(id, "edit", "xx"),
        RULE_ACTION_STATEMENT_TOO_LONG,
        "下限钳到 1",
      );
      store.configure({ maxStatementChars: 1_000_000_000 });
      assert.equal(
        await store.ruleAction(id, "edit", "x".repeat(100_001)),
        RULE_ACTION_STATEMENT_TOO_LONG,
        "上限钳到 100000",
      );
      assert.equal(
        await store.ruleAction(id, "edit", "x".repeat(100_000)),
        "persisted",
        "恰好上限允许",
      );
    });

    it("构造时也按 maxLessonsBytes 收回已有流水", () => {
      const trim = vi.fn<() => void>();
      makeStore({
        maxLessonsBytes: 128,
        lessons: {
          append: () => {
            // 本用例只观察 trim，append 不该被调用。
          },
          recent: () => [],
          count: () => 0,
          trim,
        },
      });
      assert.deepEqual(trim.mock.calls, [[128]]);
    });

    it("setMaxLessonsBytes：trim 抛错只日志，不把错误抛给设置回调", () => {
      const trim = vi.fn<() => void>(() => {
        throw new Error("disk full");
      });
      const store = makeStore({
        maxLessonsBytes: 0,
        lessons: {
          append: () => {
            // 本用例只观察 trim，append 不该被调用。
          },
          recent: () => [],
          count: () => 0,
          trim,
        },
      });

      store.setMaxLessonsBytes(64);

      assert.equal(trim.mock.calls.length, 1);
      assert.match(loggedText(), /lesson trim failed: disk full/u);
    });

    it("setMaxLessonsBytes：非法值一律退 0（不设上限）", async () => {
      const store = makeStore();
      store.setMaxLessonsBytes(Number.NaN);
      store.setMaxLessonsBytes(-1);
      store.setMaxLessonsBytes(4096);
      await store.report(rec({ detail: "d".repeat(50) }) as never);
      assert.equal(store.lessonsCount(), 1);
    });
  });

  describe("度量与衰减补充分支", () => {
    it("decayVerdict 挂满锚点 = armedAt（回退 createdAt）：复发不改写窗口", async () => {
      const t0 = 1_700_000_000_000;
      const base: RuleCard = {
        id: "r",
        project: "p",
        category: "c",
        signature: "s",
        statement: "t",
        status: "armed",
        createdAt: t0,
        updatedAt: t0,
        occurrences: 1,
        sources: [],
        violation: 0,
        suppressed: 0,
        samples: 0,
        recurrences: 0,
        evidence: [],
        origin: "threshold",
      };
      const late = t0 + 365 * 86_400_000;
      const armedMid = t0 + 10 * 86_400_000;
      // 有干净命中（suppressed > 0）的卡不进不可判定分支：复发率裁决接管
      assert.equal(
        decayVerdict({ ...base, armedAt: armedMid, suppressed: 1 }, DEFAULT_DECAY, late),
        "keep",
      );
      assert.equal(
        decayVerdict(
          { ...base, armedAt: armedMid, violation: 1, suppressed: 1 },
          DEFAULT_DECAY,
          late,
        ),
        "keep",
      );
      // 挂满（armedAt 起算）且零遵守 → 不可判定
      assert.equal(decayVerdict({ ...base, armedAt: t0 }, DEFAULT_DECAY, late), "undeterminable");
      // 锚点缺 armedAt → 回退 createdAt
      assert.equal(decayVerdict(base, DEFAULT_DECAY, late), "undeterminable");
      // 关键反例：armed 已挂满、最近还有复发（lastViolationAt 很近）、复发没到阈值、
      // 零遵守 → 按 armedAt 起算点出"不可判定"。旧锚点（最近一条证据）在这里会被
      // 复发一次次重置窗口，这条卡就永远 keep 下去。
      const recentViolation = t0 + 5 * 86_400_000;
      assert.equal(
        decayVerdict(
          { ...base, armedAt: t0, violation: 2, lastViolationAt: recentViolation },
          { ...DEFAULT_DECAY, decayDays: 3 },
          recentViolation + 86_400_000,
        ),
        "undeterminable",
      );
    });

    it("decayVerdict 只在 armed 卡上裁决；零样本零遵守的候选不受影响", async () => {
      const t0 = 1_700_000_000_000;
      const base: RuleCard = {
        id: "r",
        project: "p",
        category: "c",
        signature: "s",
        statement: "t",
        status: "candidate",
        createdAt: t0,
        updatedAt: t0,
        occurrences: 1,
        sources: [],
        violation: 0,
        suppressed: 0,
        samples: 0,
        recurrences: 0,
        evidence: [],
        origin: "threshold",
      };
      const late = t0 + 365 * 86_400_000;
      assert.equal(decayVerdict(base, DEFAULT_DECAY, late), "keep");
      assert.equal(decayVerdict({ ...base, status: "archived" }, DEFAULT_DECAY, late), "keep");
    });

    it("pass 只认 armed 卡；非 armed 与不匹配键都返回 undefined", async () => {
      const store = makeStore();
      const receipt = await store.report(rec({ signature: STABLE_SIG_FACTGATE }) as never);
      const { id } = receipt.candidate!;
      assert.equal(
        store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE),
        undefined,
      );
      await store.ruleAction(id, "arm");
      assert.equal(
        store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE)?.id,
        id,
      );
      assert.equal(
        store.pass("other-project", CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE),
        undefined,
      );
      // 无 sessionId 的收尾清算：只记录下来不写日志
      const info = vi.spyOn(console, "info").mockImplementation(() => {
        // 断言在下方
      });
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([id]));
      assert.equal(ruleById(store, id)?.suppressed, 1);
      assert.equal(info.mock.calls.length, 0);
      info.mockRestore();
    });

    it("runDecay 能把已积累的高复发率规则降级", async () => {
      const store = makeStore({ demoteMinSamples: 100 });
      const receipt = await store.report(rec() as never);
      const { id } = receipt.candidate!;
      await store.ruleAction(id, "arm");
      await reportTimes(4, () => store.report(rec() as never));
      assert.equal(ruleById(store, id)?.status, "armed");
      // 降级要有分母：先让这条规则被 pass 一次并在会话收尾计为干净命中（suppressed）。
      const hit = store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, SIGNATURE_PATH_A);
      assert.ok(hit !== undefined, "armed 规则应可被 pass 命中");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([hit.id]), "s-clean");
      store.configure({ demoteMinSamples: 1, demoteThreshold: 3 });
      const out = await store.runDecay();
      assert.equal(out.demoted, 1);
      assert.equal(ruleById(store, id)?.status, "demoted");
    });

    it("addCandidate 命中候选卡才消费蒸馏产出；人工已定态的卡只并回、不追加证据、不改状态", async () => {
      const store = makeStore();
      // 表外类别：四张卡要各自独立（登记类别会被折叠成一张）
      const keepReceipt = await store.report(rawRec({ signature: "keep-me" }) as never);
      const { id } = keepReceipt.candidate!;
      await store.ruleAction(id, "arm", "人工规则");
      const rejReceipt = await store.report(rawRec({ signature: "rej-me" }) as never);
      const rejected = rejReceipt.candidate!;
      await store.ruleAction(rejected.id, "reject");
      const arcReceipt = await store.report(rawRec({ signature: "arc-me" }) as never);
      const archived = arcReceipt.candidate!;
      await store.ruleAction(archived.id, "archive");
      const candReceipt = await store.report(rawRec({ signature: "cand-me" }) as never);
      const candidate = candReceipt.candidate!;
      const armedReceipt = await store.addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: CATEGORY_GATE_FAILURE,
        signature: "keep-me",
        statement: "模型想改写的正文",
        detail: "蒸馏上下文",
      });
      const rejectedReceipt = await store.addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: CATEGORY_GATE_FAILURE,
        signature: "rej-me",
        statement: "模型想改写的正文",
        detail: "蒸馏上下文",
        source: "manual",
      });
      const archivedReceipt = await store.addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: CATEGORY_GATE_FAILURE,
        signature: "arc-me",
        statement: "模型想改写的正文",
        detail: "蒸馏上下文",
      });
      const candidateReceipt = await store.addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: CATEGORY_GATE_FAILURE,
        signature: "cand-me",
        statement: "模型补的正文",
        detail: "蒸馏上下文",
      });
      const armedCard = armedReceipt.card;
      const rejectedCard = rejectedReceipt.card;
      const archivedCard = archivedReceipt.card;
      assert.equal(armedCard.id, id);
      assert.equal(armedCard.status, "armed");
      assert.equal(armedCard.statement, "人工规则");
      assert.equal(armedCard.occurrences, 1);
      assert.equal(rejectedCard.id, rejected.id);
      assert.equal(rejectedCard.status, "rejected");
      assert.equal(rejectedCard.occurrences, 1);
      assert.equal(archivedCard.id, archived.id);
      assert.equal(archivedCard.status, "archived");
      assert.equal(store.rules().length, 4);
      // 人工已定态的三张卡：蒸馏产出**一格都不许落**。旧断言恰恰钉的是反面
      // （rejected 卡的 evidence.at(-1).source === "manual"、archived 卡 evidence.length === 2）
      // ——那正是本次修掉的缺陷：证据写到磁盘时 capEvidence 只留最近几条，模型连报几条同键条目
      // 就能把人工卡此前的真实证据整批挤出，而状态与计数一格不动。
      assert.equal(armedCard.evidence.length, 1, "armed 卡不接受蒸馏证据");
      assert.equal(rejectedCard.evidence.length, 1, "rejected 卡不接受蒸馏证据");
      assert.equal(rejectedCard.evidence.at(-1)?.source, SOURCE_DANGER_GUARD);
      assert.equal(archivedCard.evidence.length, 1, "archived 卡不接受蒸馏证据");
      // 反向用例：候选卡照旧消费（occurrences + 证据），豁免名单没有开得过宽。
      const candidateCard = candidateReceipt.card;
      assert.equal(candidateCard.id, candidate.id);
      assert.equal(candidateCard.status, "candidate");
      assert.equal(candidateCard.occurrences, 2);
      assert.equal(candidateCard.evidence.length, 2);
      assert.equal(candidateCard.evidence.at(-1)?.detail, "蒸馏上下文");
    });
  });

  describe("碎片迁移补充分支（存量库）", () => {
    it("已存在 stable 候选卡 + armed 碎片：人工升格决定继承到主卡", async () => {
      const store = seedStore([
        diskRow({
          id: "stable",
          signature: STABLE_SIG_FACTGATE,
          statement: "已存在的稳定候选卡",
        }),
        diskRow({
          id: "fa",
          signature: SIGNATURE_PATH_A,
          status: "armed",
          armedAt: 5,
          statement: "更晚一次升格",
        }),
        diskRow({ id: "fb", signature: SIGNATURE_PATH_B, status: "rejected" }),
      ]);
      const merged = await store.migrateFragmentRules();
      const primary = ruleById(store, "stable")!;
      // 主卡就是已存在的 stable 候选卡，且继承了 armed 状态与人工正文
      assert.equal(merged, 1);
      assert.equal(primary.signature, CATEGORY_SIGNATURES[CATEGORY_FACTGATE_DENY]);
      assert.equal(primary.status, "armed");
      assert.equal(primary.statement, "更晚一次升格");
      assert.equal(typeof primary.armedAt, "number");
      assert.equal(primary.occurrences, 2);
      assert.equal(store.rules().length, 2);
    });

    it("被人工 revive 过的 :rejected 汇总卡：新碎片并回，但不退回 rejected", async () => {
      const store = seedStore([
        diskRow({
          id: "sum",
          signature: STABLE_SIG_FACTGATE_REJECTED,
          status: "candidate",
          evidence: [ev("汇总卡原有证据")],
        }),
        diskRow({
          id: "f2",
          signature: SIGNATURE_PATH_D,
          status: "rejected",
          evidence: [ev("新碎片")],
        }),
      ]);
      const merged = await store.migrateFragmentRules();
      const summary = ruleById(store, "sum")!;
      assert.equal(merged, 1);
      assert.equal(summary.status, "candidate");
      assert.equal(summary.signature, STABLE_SIG_FACTGATE_REJECTED);
      assert.equal(summary.evidence.length, 2);
    });

    it("两张 armed 碎片 + 一张候选：first armed 作主卡，第二张仍并证据", async () => {
      const store = seedStore([
        diskRow({
          id: "fe",
          signature: "/repo/src/e.ts",
          status: "armed",
          armedAt: 5,
          statement: "先升格的规则",
        }),
        diskRow({
          id: "ff",
          signature: "/repo/src/f.ts",
          status: "armed",
          armedAt: 5,
          statement: "后升格的规则",
        }),
      ]);
      const merged = await store.migrateFragmentRules();
      const rules = store.rules();
      assert.equal(rules.length, 1);
      assert.equal(merged, 1);
      assert.equal(rules[0]?.status, "armed");
      // mergeFragment：更晚 armed 的碎片覆盖主卡正文与生效时间（同一次升格不覆盖）
      assert.equal(rules[0].statement, "先升格的规则");
      assert.equal(rules[0].occurrences, 2);
      assert.equal(rules[0].evidence.length, 2);
      assert.equal(ruleById(store, "ff"), undefined);
    });

    it("demoted 与 archived 碎片不参与迁移", async () => {
      const store = seedStore([
        diskRow({ id: "fg", signature: "/repo/src/g.ts", status: "demoted" }),
        diskRow({ id: "fh", signature: "/repo/src/h.ts", status: "archived" }),
      ]);
      assert.equal(await store.migrateFragmentRules(), 0);
      assert.equal(store.rules().length, 2);
    });
  });

  describe("归并继承 armed 度量的完整形态（漂移库 + 时间戳搬迁）", () => {
    it("armed 碎片的时间戳齐备 → 主卡逐条继承（含 lastSeenAt 取更晚）", async () => {
      seedRules([
        "a bare string row",
        42,
        stableCandidateRow({ lastSeenAt: 100 }),
        armedFragmentRow({
          armedAt: 200,
          lastViolationAt: 210,
          lastSuppressedAt: 220,
          lastSeenAt: 300,
        }),
      ]);
      const store = freshStore();
      assert.equal(await store.migrateFragmentRules(), 1);
      const [primary] = store.rules();
      assert.equal(primary?.id, "s-stable");
      assert.equal(primary.status, "armed");
      assert.equal(primary.armedAt, 200);
      assert.equal(primary.violation, 2);
      assert.equal(primary.suppressed, 3);
      assert.equal(primary.lastViolationAt, 210);
      assert.equal(primary.lastSuppressedAt, 220);
      assert.equal(primary.lastSeenAt, 300);
      // mergeFragment：更晚 armed 的碎片覆盖主卡正文
      assert.equal(primary.statement, "armed 碎片正文");
    });

    it("armed 碎片缺全部可选时间戳 → 主卡的旧值被删掉（不留陈旧锚点）", async () => {
      seedRules([
        stableCandidateRow({ armedAt: 9, lastViolationAt: 9, lastSuppressedAt: 9 }),
        armedFragmentRow({}),
      ]);
      const store = freshStore();
      assert.equal(await store.migrateFragmentRules(), 1);
      const [primary] = store.rules();
      assert.equal(primary?.status, "armed");
      assert.equal("armedAt" in primary, false);
      assert.equal("lastViolationAt" in primary, false);
      assert.equal("lastSuppressedAt" in primary, false);
      assert.equal(primary.lastSeenAt, undefined);
    });
  });

  describe("ruleAction 全动作", () => {
    it("edit 带正文才改写：空白/缺省正文回 invalid-statement，库未动；与现文相同回 unchanged 不写到磁盘", async () => {
      const store = makeStore();
      const receipt = await store.report(rec() as never);
      const { id } = receipt.candidate!;
      const original = ruleById(store, id)!.statement;
      assert.equal(await store.ruleAction(id, "edit", "   "), RULE_ACTION_INVALID_STATEMENT);
      assert.equal(ruleById(store, id)?.statement, original);
      assert.equal(await store.ruleAction(id, "edit"), RULE_ACTION_INVALID_STATEMENT);
      assert.equal(ruleById(store, id)?.statement, original);
      await store.ruleAction(id, "edit", "  人工改写  ");
      assert.equal(ruleById(store, id)?.statement, EDITED_STATEMENT);
      const updatedAtBefore = ruleById(store, id)?.updatedAt;
      assert.equal(await store.ruleAction(id, "edit", EDITED_STATEMENT), "unchanged");
      assert.equal(ruleById(store, id)?.statement, EDITED_STATEMENT);
      assert.equal(ruleById(store, id)?.updatedAt, updatedAtBefore, "unchanged 不推进 updatedAt");
      assert.equal(ruleById(store, id)?.status, "candidate");
    });

    it("maxStatementChars：显式正文超限时 arm/edit 都被拒；arm 继承的超长存量正文同样被拒", async () => {
      const store = makeStore({ maxStatementChars: 5 });
      const receipt = await store.report(rec() as never);
      const { id } = receipt.candidate!;
      assert.equal(
        await store.ruleAction(id, "edit", "x".repeat(6)),
        RULE_ACTION_STATEMENT_TOO_LONG,
      );
      assert.equal(
        await store.ruleAction(id, "arm", "x".repeat(6)),
        RULE_ACTION_STATEMENT_TOO_LONG,
      );
      assert.equal(ruleById(store, id)?.status, "candidate", "三次拒收都没动库");
      assert.equal(await store.ruleAction(id, "edit", "12345"), "persisted", "恰好上限允许");
      // 存量正文超长的候选：arm 不带正文时按继承的正文判，不许借一次人工动作绕过这条上限。
      seedRules([diskRow({ id: "long-seed", statement: "y".repeat(6) })]);
      const limited = makeStore({ maxStatementChars: 5 });
      assert.equal(await limited.ruleAction("long-seed", "arm"), RULE_ACTION_STATEMENT_TOO_LONG);
      assert.equal(ruleById(limited, "long-seed")?.status, "candidate");
    });

    it("arm 空正文被拒（invalid-statement）：状态仍是候选，计数一格未动", async () => {
      const store = makeStore();
      const receipt = await store.addCandidate({
        project: PROJECT_KEY_FIXTURE,
        category: CATEGORY_GATE_FAILURE,
        signature: SIGNATURE_GATE_COMMAND,
        statement: "   ",
        detail: "蒸馏出的空正文",
      });
      const { card } = receipt;
      assert.notEqual(card, undefined);
      const { id } = card;
      assert.equal(await store.ruleAction(id, "arm"), RULE_ACTION_INVALID_STATEMENT);
      const row = ruleById(store, id);
      assert.ok(row !== undefined, "卡还在库里");
      assert.equal(row.status, "candidate", "空正文不许升格成 armed");
      assert.equal(row.armedAt, undefined);
    });

    it("archive / revive / demote / reject 的状态流转", async () => {
      const store = makeStore();
      const receipt = await store.report(rec() as never);
      const { id } = receipt.candidate!;
      await store.ruleAction(id, "archive");
      assert.equal(ruleById(store, id)?.status, "archived");
      await store.ruleAction(id, "revive");
      assert.equal(ruleById(store, id)?.status, "candidate");
      await store.ruleAction(id, "arm");
      await store.report(rec() as never);
      await store.ruleAction(id, "demote");
      assert.equal(ruleById(store, id)?.status, "demoted");
      await store.ruleAction(id, "revive");
      assert.equal(ruleById(store, id)?.status, "candidate");
      await store.ruleAction(id, "reject");
      assert.equal(ruleById(store, id)?.status, "rejected");
      assert.equal(await store.ruleAction("no-such-id", "archive"), "not-found");
    });
  });

  // ── Part 1：签名归一走写入侧 ────────────────────────────────────────────

  describe("签名归一走写入侧（稳定签名进键，细签名进证据）", () => {
    it("同类别两条不同路径汇聚成一张卡：occurrences=2，两个路径都在 evidence", async () => {
      const store = makeStore();
      const one = await store.report(
        rec({
          category: CATEGORY_SECRET_PATH,
          signature: SIGNATURE_SECRET_PATH,
          detail: "deny a",
        }) as never,
      );
      const two = await store.report(
        rec({
          category: CATEGORY_SECRET_PATH,
          signature: SIGNATURE_SECRET_PATH_PROD,
          detail: "deny b",
        }) as never,
      );
      assert.equal(one.candidate?.id, two.candidate?.id);
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [card] = rules;
      assert.equal(card?.signature, CATEGORY_SIGNATURES[CATEGORY_SECRET_PATH]);
      assert.equal(card?.occurrences, 2);
      assert.deepEqual(
        card.evidence.map((row) => row.signature),
        [SIGNATURE_SECRET_PATH, SIGNATURE_SECRET_PATH_PROD],
      );
      assert.deepEqual(
        card.evidence.map((row) => row.detail),
        ["deny a", "deny b"],
      );
      // 键折叠后规则正文不再嵌具体路径（碎片时代的"每文件一条规则"就是从这里来的）
      assert.match(card.statement, /不要编辑密钥/u);
      assert.equal(card.statement.includes(SIGNATURE_SECRET_PATH), false);
      // 证据行经端口往返仍带得回原始签名
      const [reloaded] = facet.persisted();
      assert.equal(reloaded?.evidence[1]?.signature, SIGNATURE_SECRET_PATH_PROD);
    });

    it("表外类别保持自有签名；未折叠时 evidence 不重复存一份签名", async () => {
      const store = makeStore();
      await store.report(rawRec({ signature: "  /repo/src/a.ts " }) as never);
      await store.report(rawRec({ signature: SIGNATURE_GATE_COMMAND }) as never);
      const rules = store.rules();
      assert.equal(rules.length, 2);
      assert.deepEqual(
        rules.map((row) => row.signature),
        [SIGNATURE_PATH_A, SIGNATURE_GATE_COMMAND],
      );
      assert.equal("signature" in (rules[0]?.evidence[0] ?? {}), false);
    });

    it("report() 写得进的键，ruleKey/pass() 一定查得到（键漂移回归）", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec({ signature: SIGNATURE_PATH_Z }) as never);
      const { id } = candidate!;
      await store.ruleAction(id, "arm");
      // pass 传上报时的细签名：折叠后与写入侧同键，必须命中同一张 armed 卡
      assert.equal(
        store.pass(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, SIGNATURE_PATH_Z)?.id,
        id,
      );
      const folded = stableSignatureFor(CATEGORY_FACTGATE_DENY, SIGNATURE_PATH_Z);
      assert.equal(folded, STABLE_SIG_FACTGATE);
      // ruleKey 只管三段拼接，折叠在 stableSignatureFor：同一类别的任意细签名算出的
      // 都是这一个键，且库里只有一张卡带着它（写侧与查侧同源，不存在第二份键形态）。
      const key = ruleKey(PROJECT_KEY_FIXTURE, CATEGORY_FACTGATE_DENY, folded);
      assert.equal(
        key,
        ruleKey(
          PROJECT_KEY_FIXTURE,
          CATEGORY_FACTGATE_DENY,
          stableSignatureFor(CATEGORY_FACTGATE_DENY, SIGNATURE_PATH_OTHER),
        ),
      );
      assert.equal(
        store.rules().filter((row) => ruleKey(row.project, row.category, row.signature) === key)
          .length,
        1,
      );
      assert.equal(ruleById(store, id)?.signature, folded);
      // 同类别另一条路径同样命中这张卡 → violation++（碎片时代永远命中不到）
      const again = await store.report(rec({ signature: SIGNATURE_PATH_OTHER }) as never);
      assert.equal(again.violationOf?.id, id);
      assert.equal(again.violationOf.violation, 1);
    });

    it("stableSignatureFor：表内折叠且幂等，表外原样，原型链同名类别不被误读", async () => {
      assert.equal(stableSignatureFor(CATEGORY_FACTGATE_DENY, "/a/b.ts"), STABLE_SIG_FACTGATE);
      assert.equal(
        stableSignatureFor(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE),
        STABLE_SIG_FACTGATE,
      );
      assert.equal(stableSignatureFor(CATEGORY_SECRET_PATH, "  a  b "), STABLE_SIG_SECRET_PATH);
      assert.equal(
        stableSignatureFor(CATEGORY_GATE_FAILURE, MESSY_GATE_SIGNATURE),
        SIGNATURE_GATE_COMMAND,
      );
      // rejected 归档汇总签名（<stable>:rejected）是终态：喂回"写入侧唯一入口"必须原样
      // 返回，不能折叠回 stable——否则归档记录与 armed 活卡撞成同一个键（人工拒绝记录被
      // 活卡吞掉）。带首尾空白时同理：归一规则与查表规则两段各自再归一。
      assert.equal(
        stableSignatureFor(CATEGORY_FACTGATE_DENY, STABLE_SIG_FACTGATE_REJECTED),
        STABLE_SIG_FACTGATE_REJECTED,
      );
      assert.equal(
        stableSignatureFor(CATEGORY_FACTGATE_DENY, `  ${STABLE_SIG_FACTGATE_REJECTED}  `),
        STABLE_SIG_FACTGATE_REJECTED,
      );
      // Object 索引会带出 toString/constructor 等原型成员——查表必须走 Map
      assert.equal(stableSignatureFor("toString", "sig"), "sig");
      assert.equal(stableSignatureFor("constructor", "sig"), "sig");
      assert.equal(stableSignatureFor(CATEGORY_GATE_FAILURE, 42), "");
    });

    it("secret-path 正文：稳定签名走类别级文案，未折叠仍嵌具体文件", async () => {
      assert.equal(
        draftStatement(CATEGORY_SECRET_PATH, STABLE_SIG_SECRET_PATH, MESSAGES.zh),
        "不要编辑密钥/凭据类文件（.env、*.key、token 配置等）；确需变更时先征得用户明确同意，并最小化接触面。",
      );
      assert.match(
        draftStatement(CATEGORY_SECRET_PATH, SIGNATURE_SECRET_PATH, MESSAGES.zh),
        /\/repo\/\.env/u,
      );
    });

    it("report 建卡即存 cwd，端口往返读回；无 cwd 的卡不长出空键", async () => {
      const store = makeStore();
      const { candidate } = await store.report(rec({ cwd: CANON_CWD }) as never);
      assert.equal(candidate?.cwd, CANON_CWD);
      const [reloaded] = facet.persisted();
      assert.equal(reloaded?.cwd, CANON_CWD);
      const [bare] = seedRules([diskRow({ id: "nc", signature: STABLE_SIG_FACTGATE })]).persisted();
      assert.equal("cwd" in (bare ?? {}), false);
    });

    it("存量卡缺 cwd 时由后续同键教训补齐；已有 cwd 不被后来者覆盖", async () => {
      const store = seedStore([diskRow({ id: "no-cwd", signature: STABLE_SIG_FACTGATE })]);
      await store.report(rec({ cwd: CANON_CWD }) as never);
      assert.equal(ruleById(store, "no-cwd")?.cwd, CANON_CWD);
      await store.report(rec({ cwd: "/repo/other" }) as never);
      assert.equal(ruleById(store, "no-cwd")?.cwd, CANON_CWD, "已有 cwd 不被覆盖");
    });

    it("教训不带 cwd 时，卡片保持无 cwd（不写 undefined 键）", async () => {
      const store = seedStore([diskRow({ id: "no-cwd2", signature: STABLE_SIG_FACTGATE })]);
      await store.report(rec() as never);
      assert.equal("cwd" in (ruleById(store, "no-cwd2") ?? {}), false);
    });

    it("evidence.signature 漂移（数字 / 空串）按未折叠归一，不写空键", async () => {
      const seeded = seedRules([
        diskRow({
          id: "e-dirty",
          signature: STABLE_SIG_FACTGATE,
          evidence: [
            { ts: 1, source: SOURCE_DANGER_GUARD, detail: "d", signature: 7 },
            { ts: 2, source: "manual", detail: "e", signature: "" },
          ],
        }),
      ]);
      const [card] = seeded.persisted();
      assert.equal("signature" in (card?.evidence[0] ?? {}), false);
      assert.equal("signature" in (card?.evidence[1] ?? {}), false);
    });

    it("digestKeys 归一：非法/重复条目丢弃，只保留最近上限", () => {
      const keys = [
        "bad key with spaces",
        "dup",
        "dup",
        ...Array.from({ length: MAX_DIGEST_KEYS }, (_entry, index) => `k-${String(index)}`),
        "k".repeat(129),
      ];
      const card = normalizeRuleCardRow({ id: "e-digest-keys", digestKeys: keys });
      assert.ok(card);
      const digestKeys = card.digestKeys ?? [];
      assert.equal(digestKeys.length, MAX_DIGEST_KEYS);
      assert.equal(digestKeys.includes("dup"), false, "去重后旧键已滑出窗口");
      assert.equal(digestKeys.at(-1), "k-31");
      assert.equal(digestKeys.includes("bad key with spaces"), false);
    });

    it("evidence.digestKey 超长按没有键归一，合法键保留", () => {
      const card = normalizeRuleCardRow({
        id: "e-digest",
        evidence: [
          {
            ts: 1,
            source: SOURCE_DANGER_GUARD,
            detail: "too-long",
            digestKey: "k".repeat(129),
          },
          {
            ts: 2,
            source: SOURCE_DANGER_GUARD,
            detail: "max",
            digestKey: "k".repeat(128),
          },
        ],
      });
      assert.ok(card);
      assert.equal("digestKey" in (card.evidence[0] ?? {}), false);
      assert.equal(card.evidence[1]?.digestKey, "k".repeat(128));
    });
  });

  // ── Part 2：project 键唯一来源 + 一次性归一迁移 ─────────────────────────────
  // LEGACY 是旧"纯字符串归一"下 `/repo/other/../proj` 的桶键，作为存量值写死即可；
  // CANON 由 `deriveProject(CANON_CWD)` 在模块顶层按当前平台派生（Windows 的规范化结果
  // 带盘符，POSIX 字面量会在那一格漂移）。POSIX 历史键的逐字节锚点在 shared 自己的
  // project-key 单测里，由注入 `sep` 固定，不依赖 runner 平台。

  const LEGACY_KEY = "proj-93e3dace";
  const DIRTY_CWD = "/repo/other/../proj";
  // CANON_CWD 上移到模块作用域：cwd 归一的用例在别的 describe 块里也要用。

  describe("migrateProjectKeys：project 键单源与一次性归一", () => {
    it("旧键（cwd 带 `..` 冗余段）改写到规范键，第二次跑是 no-op", async () => {
      const store = seedStore([
        diskRow({
          id: "k1",
          project: LEGACY_KEY,
          cwd: DIRTY_CWD,
          signature: STABLE_SIG_FACTGATE,
        }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 1, merged: 0 });
      assert.equal(store.rules()[0]?.project, CANON_KEY);
      // 重开一个实例读盘再跑：project 已等于 deriveProjectKey(cwd) → 零改动
      const reloaded = seedStore(store.rules());
      assert.deepEqual(await reloaded.migrateProjectKeys(), { rewrites: 0, merged: 0 });
      assert.equal(reloaded.rules()[0]?.project, CANON_KEY);
      assert.equal(reloaded.rules()[0]?.id, "k1");
    });

    it("规范绝对路径的卡：重算等于自身 → 零改写（存量桶不迁移）", async () => {
      const store = seedStore([
        diskRow({
          id: "k0",
          project: CANON_KEY,
          cwd: CANON_CWD,
          signature: STABLE_SIG_FACTGATE,
        }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 0, merged: 0 });
      assert.equal(store.rules()[0]?.project, CANON_KEY);
    });

    it("没有 cwd（或 cwd 是空串）的卡原样不动：绝不猜键", async () => {
      const store = seedStore([
        diskRow({ id: "n1", project: LEGACY_KEY, signature: STABLE_SIG_FACTGATE }),
        diskRow({ id: "n2", project: LEGACY_KEY, cwd: "", signature: SIGNATURE_GATE_COMMAND }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 0, merged: 0 });
      assert.deepEqual(
        store.rules().map((rule) => rule.project),
        [LEGACY_KEY, LEGACY_KEY],
      );
    });

    it("两张卡重算后撞同键：合并，证据不丢，人工 rejected 不被候选卡覆盖", async () => {
      const store = seedStore([
        diskRow({
          id: "c1",
          project: LEGACY_KEY,
          cwd: DIRTY_CWD,
          signature: STABLE_SIG_FACTGATE,
          status: "rejected",
          evidence: [ev("被拒的旧键卡")],
        }),
        diskRow({
          id: "c2",
          project: CANON_KEY,
          cwd: CANON_CWD,
          signature: STABLE_SIG_FACTGATE,
          status: "candidate",
          occurrences: 5,
          evidence: [ev("规范键候选卡")],
        }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [kept] = rules;
      // 主卡是被重算过来的那张 rejected：人工决定优先，机器累积的候选卡并进来
      assert.equal(kept?.id, "c1");
      assert.equal(kept.project, CANON_KEY);
      assert.equal(kept.status, "rejected");
      assert.equal(kept.occurrences, 6);
      assert.deepEqual(
        kept.evidence.map((row) => row.detail),
        ["被拒的旧键卡", "规范键候选卡"],
      );
      assert.equal(ruleById(store, "c2"), undefined);
    });

    it("撞键的后来者是 armed 卡：人工升格的一方当主卡，先到候选被并掉", async () => {
      const store = seedStore([
        diskRow({
          id: "a1",
          project: LEGACY_KEY,
          cwd: ONE_CWD,
          signature: STABLE_SIG_FACTGATE,
          status: "candidate",
          occurrences: 9,
        }),
        diskRow({
          id: "a2",
          project: ONE_KEY,
          cwd: ONE_CWD,
          signature: STABLE_SIG_FACTGATE,
          status: "armed",
          armedAt: 5,
          statement: "人工升格的规则",
        }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [mergedRule] = rules;
      assert.ok(mergedRule);
      assert.equal(mergedRule.id, "a2");
      assert.equal(rules[0]?.status, "armed");
      assert.equal(rules[0].statement, "人工升格的规则");
      assert.equal(rules[0].occurrences, 10);
      assert.equal(rules[0].violation, 0);
      assert.equal(ruleById(store, "a1"), undefined);
    });

    it("两张 armed 撞键：被并的 armed 卡的生命周期度量必须累加（不许凭空消失）", async () => {
      const store = seedStore([
        diskRow({
          id: "m1",
          project: LEGACY_KEY,
          cwd: ONE_CWD,
          category: CATEGORY_GATE_FAILURE,
          signature: SIGNATURE_GATE_COMMAND,
          status: "armed",
          armedAt: 5,
          violation: 2,
          suppressed: 1,
          samples: 4,
          occurrences: 3,
          lastViolationAt: 20,
        }),
        diskRow({
          id: "m2",
          project: ONE_KEY,
          cwd: ONE_CWD,
          category: CATEGORY_GATE_FAILURE,
          signature: SIGNATURE_GATE_COMMAND,
          status: "armed",
          armedAt: 9,
          violation: 1,
          suppressed: 3,
          samples: 2,
          occurrences: 7,
          lastSuppressedAt: 30,
        }),
      ]);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      const rules = store.rules();
      assert.equal(rules.length, 1);
      const [keptRule] = rules;
      assert.ok(keptRule !== undefined, "撞键后只剩一张卡");
      // 同级取观察次数多者当主卡：m2（occurrences 7 > 3）
      assert.equal(keptRule.id, "m2");
      assert.equal(keptRule.status, "armed");
      assert.equal(keptRule.violation, 3, "2 + 1：被并的 armed 卡的复发数必须并进来");
      assert.equal(keptRule.suppressed, 4, "1 + 3");
      assert.equal(keptRule.samples, 6, "4 + 2");
      assert.equal(keptRule.lastViolationAt, 20, "锚点取较晚者（不能因并卡把锚点拉早）");
      assert.equal(keptRule.lastSuppressedAt, 30);
      assert.equal(keptRule.armedAt, 9);
    });

    it("同级撞键取观察次数多者当主卡（两个方向都成立）", async () => {
      const stable = { category: CATEGORY_GATE_FAILURE, signature: SIGNATURE_GATE_COMMAND };
      const busiestFirst = seedStore([
        diskRow({
          ...stable,
          id: "b1",
          project: LEGACY_KEY,
          cwd: DIRTY_CWD,
          occurrences: 3,
          evidence: [ev("b1")],
        }),
        diskRow({
          ...stable,
          id: "b2",
          project: CANON_KEY,
          cwd: CANON_CWD,
          occurrences: 1,
          evidence: [ev("b2")],
        }),
      ]);
      assert.deepEqual(await busiestFirst.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      assert.equal(busiestFirst.rules()[0]?.id, "b1");
      assert.equal(busiestFirst.rules()[0]?.occurrences, 4);
      assert.equal(busiestFirst.rules()[0]?.signature, SIGNATURE_GATE_COMMAND);

      const busiestSecond = seedStore([
        diskRow({
          ...stable,
          id: "b1",
          project: LEGACY_KEY,
          cwd: DIRTY_CWD,
          occurrences: 1,
          evidence: [ev("b1")],
        }),
        diskRow({
          ...stable,
          id: "b2",
          project: CANON_KEY,
          cwd: CANON_CWD,
          occurrences: 3,
          evidence: [ev("b2")],
        }),
      ]);
      assert.deepEqual(await busiestSecond.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      assert.equal(busiestSecond.rules()[0]?.id, "b2");
      assert.equal(busiestSecond.rules()[0]?.project, CANON_KEY);
      assert.equal(ruleById(busiestSecond, "b1"), undefined);
    });

    it("与碎片迁移同时跑：先收签名碎片再重算 project，两轮都幂等", async () => {
      const store = seedStore([
        diskRow({ id: "m1", project: LEGACY_KEY, cwd: DIRTY_CWD, signature: SIGNATURE_PATH_A }),
        diskRow({ id: "m2", project: CANON_KEY, cwd: CANON_CWD, signature: SIGNATURE_PATH_B }),
      ]);
      assert.equal(await store.migrateFragmentRules(), 0);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 1, merged: 1 });
      const rules = store.rules();
      assert.equal(rules.length, 1);
      assert.equal(rules[0]?.signature, STABLE_SIG_FACTGATE);
      assert.equal(rules[0].project, CANON_KEY);
      assert.equal(rules[0].occurrences, 2);
      assert.equal(rules[0].evidence.length, 2);
      assert.equal(await store.migrateFragmentRules(), 0);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 0, merged: 0 });
    });

    it("report() 建的卡同时带规范 project 与 cwd：装载期迁移不再碰它", async () => {
      const store = makeStore();
      const { candidate } = await store.report(
        rec({ cwd: DIRTY_CWD, project: deriveProject(DIRTY_CWD) }) as never,
      );
      assert.equal(candidate?.project, CANON_KEY);
      assert.equal(candidate.cwd, DIRTY_CWD);
      assert.deepEqual(await store.migrateProjectKeys(), { rewrites: 0, merged: 0 });
    });

    it("deriveProject 与 shared 派生同源：同一 cwd 两种写法同键", async () => {
      assert.equal(deriveProject("/repo//proj///"), deriveProject(CANON_CWD));
      assert.equal(deriveProject(DIRTY_CWD), CANON_KEY);
    });
  });

  // ── Part 3：度量双计数（violation / observed=suppressed / samples）与不可判定 ──

  describe("度量双计数与不可判定裁决", () => {
    const t0 = 1_700_000_000_000;
    // 纯裁决用的 armed 卡（transient-failure：现实中宿主不发 pass，观察数恒为 0）。
    const armedCard = (over: Partial<RuleCard>): RuleCard => ({
      id: "r",
      project: "p",
      category: CATEGORY_TRANSIENT_FAILURE,
      signature: "s",
      statement: "t",
      status: "armed",
      createdAt: t0,
      updatedAt: t0,
      armedAt: t0,
      occurrences: 1,
      sources: [],
      violation: 0,
      suppressed: 0,
      samples: 0,
      recurrences: 0,
      evidence: [],
      origin: "threshold",
      ...over,
    });

    it("violation=5 / observed=0 / samples=40 → 不降级：无干净观测即无分母，判不可判定", async () => {
      const policy: DecayPolicy = { ...DEFAULT_DECAY, demoteMinSamples: 10 };
      // 关键回归：suppressed 为 0 时复发率结构上恒为 1.0（分母只剩违规自己），
      // 宿主不发 pass 的类别（transient-failure）会因此被自己的分子判有罪。
      assert.equal(
        decayVerdict(armedCard({ violation: 5, samples: 40 }), policy, t0),
        "undeterminable",
      );
      // 违规还没攒到阈值时不必急着点出来，等它成熟或被测到再说。
      assert.equal(
        decayVerdict(
          armedCard({ violation: 1, samples: 3 }),
          { ...DEFAULT_DECAY, demoteThreshold: 2 },
          t0,
        ),
        "keep",
      );
    });

    it("violation=5 / observed=5 / samples=40 → 降级（复发率 5/10 达标，samples 不进分母）", async () => {
      const policy: DecayPolicy = { ...DEFAULT_DECAY, demoteMinSamples: 10 };
      // 若 samples 被误并进分母，5/(5+5+40)=0.1 < 0.5 会留 armed；期望 demote 正证否之。
      assert.equal(
        decayVerdict(armedCard({ violation: 5, suppressed: 5, samples: 40 }), policy, t0),
        "demote",
      );
    });

    it("干净但从没被观察到的 armed 规则超 decayDays → 不可判定（既不降级也不归档）", async () => {
      const policy: DecayPolicy = { ...DEFAULT_DECAY, decayDays: 30 };
      assert.equal(
        decayVerdict(armedCard({ samples: 40 }), policy, t0 + 31 * 86_400_000),
        "undeterminable",
      );
    });

    it("存量库无 samples 字段：读入默认 0，且既有 violation/suppressed 计数不丢", async () => {
      const [card] = seedRules([
        {
          id: "legacy-no-samples",
          project: PROJECT_KEY_FIXTURE,
          category: CATEGORY_GATE_FAILURE,
          signature: SIGNATURE_GATE_COMMAND,
          statement: "旧版本卡片没有 samples 字段",
          status: "armed",
          createdAt: 1,
          updatedAt: 2,
          occurrences: 3,
          sources: ["quality-gate"],
          violation: 5,
          suppressed: 3,
          recurrences: 0,
          evidence: [],
          origin: "threshold",
        },
      ]).persisted();
      assert.ok(card);
      assert.equal(card.samples, 0);
      assert.equal(card.violation, 5);
      assert.equal(card.suppressed, 3);
    });

    it("会话收尾：armed 同项目规则 samples+1，其它项目规则不动；无 pass 不增 observed", async () => {
      const store = makeStore();
      const aReceipt = await store.report(rawRec({ signature: "k-a" }) as never);
      const a = aReceipt.candidate!.id;
      const bReceipt = await store.report(rawRec({ signature: "k-b", project: "other" }) as never);
      const otherId = bReceipt.candidate!.id;
      await store.ruleAction(a, "arm");
      await store.ruleAction(otherId, "arm");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set());
      assert.equal(ruleById(store, a)?.samples, 1, "同项目 armed 规则记一次暴露");
      assert.equal(ruleById(store, otherId)?.samples, 0, "其它项目规则不受影响");
      assert.equal(ruleById(store, a)?.suppressed, 0, "无 pass → 不记 observed");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set([a]));
      assert.equal(ruleById(store, a)?.samples, 2, "暴露度继续累加");
      assert.equal(ruleById(store, a)?.suppressed, 1, "被 pass 才记 observed");
    });

    it("本会话违规的规则：既不记 samples 也不记 observed", async () => {
      const store = makeStore();
      const xReceipt = await store.report(rawRec({ signature: "k-x" }) as never);
      const a = xReceipt.candidate!.id;
      await store.ruleAction(a, "arm");
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set([a]), new Set([a]));
      assert.equal(ruleById(store, a)?.samples, 0);
      assert.equal(ruleById(store, a)?.suppressed, 0);
    });
  });

  // ── 跨进程共享同一规则库（常驻 web 实例 + CLI 临时会话是常态用法）────────────
  // 每个 dsh 进程各持一个 LessonStore，规则库存设置命名空间 `lesson-loop`（= 条目 id）的
  // provider 对 rules 这个数组键是**整片覆盖**（mergeLayers 不合并数组），于是"看不见
  // 别人写的卡"与"把别人写的卡抹掉"是同一个缺陷的两处——此前真机复现过。下面这些不
  // 变式全部落在 RulesRepository 的读取接口（cards + revision + usable）与写回执上，不再
  // 依赖真文件：两个 store 各持一份端口、同一份 provider 文档 == 两个进程。
  describe("跨进程共享规则库（端口侧不变式）", () => {
    it("另一进程写入的卡，本进程下一次读取要看得见（映射 1）", async () => {
      const cli = makeStore();
      await cli.report(rawRec({ signature: "cmd-a" }) as never);
      // "另一进程"追加一张：读取接口因此拿到更高 revision + 含他人新卡
      const revisionBefore = facet.revision();
      facet.setExternally([...facet.persisted(), cardOf({ id: "peer", signature: "cmd-peer" })]);
      assert.equal(facet.revision() > revisionBefore, true, "外部写入必须推进 revision");
      const web = makeStore();
      assert.deepEqual(
        signaturesOf(web.rules()),
        ["cmd-a", "cmd-peer"],
        "常驻进程要看见 CLI 刚写的卡",
      );
      // 本进程随后写一次：写回的是"这一刻"读到的数组，不是任何陈旧副本
      await web.report(rawRec({ signature: "cmd-web" }) as never);
      assert.deepEqual(persistedSigsOf(facet), ["cmd-a", "cmd-peer", "cmd-web"]);
    });

    it("两进程交替报告不互相抹卡（映射 2）", async () => {
      const facetA = makeRulesFacet();
      // 两个进程各持一份端口实例，指向同一份 settings 文档（真机形态）
      const first = otherProcess(facetA.repo);
      const second = otherProcess(createRulesRepository(facetA.provider));
      await first.report(rawRec({ signature: "cmd-a" }) as never);
      await second.report(rawRec({ signature: "cmd-b" }) as never);
      // A 侧回看：自己的卡 + B 刚写的卡都在
      assert.deepEqual(signaturesOf(first.rules()), ["cmd-a", "cmd-b"]);
      await first.report(rawRec({ signature: "cmd-c" }) as never);
      assert.deepEqual(
        facetA
          .persisted()
          .map((row) => row.signature)
          .toSorted(),
        ["cmd-a", "cmd-b", "cmd-c"],
      );
      // 反向：B 侧也要看见 A 之后写的 cmd-c（不是只剩自己那一张）
      assert.deepEqual(signaturesOf(second.rules()), ["cmd-a", "cmd-b", "cmd-c"]);
    });

    it("外部删除不复活：端口报「确实没有了」就照单接受（映射 3）", async () => {
      const writer = makeStore();
      await writer.report(rawRec({ signature: "cmd-keep" }) as never);
      await writer.report(rawRec({ signature: "cmd-doomed" }) as never);
      const revisionBefore = facet.revision();
      // 用户删掉了两张卡：usable 仍 true、数组为空、revision 更新——这是可信的"没有"
      facet.setExternally([]);
      assert.equal(facet.revision() > revisionBefore, true);
      assert.deepEqual(signaturesOf(writer.rules()), [], "读面必须跟住删除");
      // 删空之后本进程再写：只许带新卡，不许把手里的两张写回去
      await writer.report(rawRec({ signature: "cmd-third" }) as never);
      assert.deepEqual(persistedSigsOf(facet), ["cmd-third"]);
    });

    it("读不懂不等于没有：usable:false 时读取接口为空且任何写都被拒（映射 4）", async () => {
      const scripted = scriptedRulesRepository({
        reads: [{ usable: false, cards: [], revision: 9 }],
      });
      const store = otherProcess(scripted.repo);
      assert.deepEqual(store.rules(), []);
      const receipt = await store.report(rawRec({ signature: "cmd-blind" }) as never);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.reason, PERSIST_FAILED);
      await store.ruleAction("whatever", "arm");
      await store.runDecay();
      await store.migrateFragmentRules();
      await store.migrateProjectKeys();
      assert.equal(scripted.saves(), 0, "读不懂的这一刻一次都不许写");
      assert.ok(scripted.loads() >= 1, "改动仍走写前重读，只是被拒");
    });

    it("usable:false 时端口就算递来旧数组也不写回（读不懂就不背书）", async () => {
      const stale = cardOf({ id: "stale", signature: "cmd-stale" });
      const scripted = scriptedRulesRepository({
        reads: [{ usable: false, cards: [stale], revision: 4 }],
      });
      const store = otherProcess(scripted.repo);
      const receipt = await store.report(rawRec({ signature: "cmd-new" }) as never);
      assert.equal(receipt.reason, PERSIST_FAILED);
      assert.equal(scripted.saves(), 0);
    });

    it("写到磁盘失败不报成功：收尾清算与衰减都如实说「没存住」", async () => {
      // armed + violation 4 / suppressed 4：满足降级裁决（复发 4 ≥ 3、证据 8 ≥ 5、比值 0.5），
      // 但端口每次都拒写 —— 库里那一行必须原样不动，返回值与日志都不许假装已生效。
      // 用真 CAS 假件（而不是 scripted 端口）来钉"库里那行原样不动"：真端口每次读取都从
      // 文档原文重新归一出新对象，被拒的那次改动不可能顺着引用漏回库里。
      const armed = cardOf({
        id: "armed-1",
        signature: "cmd-armed",
        status: "armed",
        violation: 4,
        suppressed: 4,
        armedAt: 1,
        lastViolationAt: 2,
        lastSuppressedAt: 3,
      });
      const provider = makeSettingsProvider({ [SETTINGS_NAMESPACE]: { [RULES_FIELD]: [armed] } });
      provider.failWrites(10);
      const store = otherProcess(attachRulesRepository(provider));
      const error = vi.spyOn(console, "error").mockImplementation(() => {
        // 断言在下方
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {
        // 断言在下方
      });

      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(["armed-1"]), "s-1");
      const decay = await store.runDecay();

      assert.equal(decay.demoted, 0, "没写进库就不许报 demoted（库里的状态仍是 armed）");
      assert.equal(decay.undeterminable, 0);
      assert.equal(ruleById(store, "armed-1")?.status, "armed", "端口拒写 ⇒ 库里的行原样不动");
      assert.equal(ruleById(store, "armed-1")?.suppressed, 4, "收尾清算的增量也没落盘");
      assert.equal(provider.writesOf(SETTINGS_NAMESPACE), 0);
      // 卸载清算那条路不带 sessionId（进程退出时未必知道是谁）：日志同样要如实说没存住。
      await store.sessionEnded(PROJECT_KEY_FIXTURE, new Set(), new Set(["armed-1"]));
      const errors = error.mock.calls.map(String).join("\n");
      assert.match(errors, /unknown session: session settle for project .* was NOT persisted/u);
      assert.match(errors, /session settle for project .* was NOT persisted/u);
      assert.match(errors, /1 demote\(s\) were NOT persisted/u);
      assert.doesNotMatch(
        info.mock.calls.map(String).join("\n"),
        /session settled|1 demoted/u,
        "计划态不许进成功日志",
      );
      error.mockRestore();
      info.mockRestore();
    });

    it("存量坏数据打回注册时不覆写他人数据（映射 4 的空库覆写入）", async () => {
      const poisoned = "用户手改坏的存量段";
      const provider = makeSettingsProvider({ [SETTINGS_NAMESPACE]: { rules: poisoned } });
      const store = otherProcess(attachRulesRepository(provider));
      assert.deepEqual(store.rules(), []);
      const receipt = await store.report(rawRec({ signature: "cmd-x" }) as never);
      assert.equal(receipt.reason, PERSIST_FAILED);
      const decay = await store.runDecay();
      assert.equal(decay.demoted, 0);
      assert.equal(provider.writesOf(SETTINGS_NAMESPACE), 0, "整段一次都没被写过");
      assert.equal(provider.peek(SETTINGS_NAMESPACE)?.["rules"], poisoned, "坏内容保持原样等人修");
    });
  });

  // ── 坏存量的点名时机：第一次"真看得见那一行"时，而不是装载那一刻 ──────────────
  // 0.2.1-alpha.2 的 describe() 只收 ACTIVE fiber，而插件 apply 跑在自己变 ACTIVE 之前，所以开机
  // 那一刻"看不见自己的行"是常态（真实宿主隔离实测过）。在装载期报错要么把时序说成"你写坏了
  // 数据"、要么每次开机白刷一行；两种都不肯要。判据因此挪进 load()：行不在→静默按不可用处理，
  // 行在且 rules 非数组→报一次，修好后重新武装（再坏还要再报）。
  describe("规则库端口的坏存量点名（load 侧一次性）", () => {
    it("条目尚未被投影 ⇒ unusable 但不出声", () => {
      const spy = captureErrors();
      const { cas } = surface(() => []);
      const repository = createRulesRepository(cas);
      assert.equal(repository.load().usable, false);
      assert.equal(spy.count(), 0, "看不见自己的行是装载次序，不是故障");
      spy.restore();
    });

    it("行在、rules 是非数组 ⇒ 报一次 rejected，重复 load 不刷屏", () => {
      const spy = captureErrors();
      const { cas } = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: [] }, user: { rules: "nope" }, revision: 0 },
      ]);
      const repository = createRulesRepository(cas);
      assert.equal(repository.load().usable, false);
      assert.equal(repository.load().usable, false);
      assert.equal(repository.load().usable, false);
      assert.equal(spy.count(), 1, "同一趟坏形状只点一次名");
      assert.match(spy.text(), /rules namespace rejected/u);
      assert.match(spy.text(), /is not an array/u);
      spy.restore();
    });

    it("解析值读不懂（value 非记录）⇒ 同样点名一次并按不可用处理", () => {
      const spy = captureErrors();
      const { cas } = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: "半解析的载荷", user: { rules: [] }, revision: 0 },
      ]);
      const repository = createRulesRepository(cas);
      assert.equal(repository.load().usable, false);
      assert.equal(repository.load().usable, false);
      assert.equal(spy.count(), 1, "value 层的坏形状同享一次性点名");
      assert.match(spy.text(), /rules namespace rejected/u);
      spy.restore();
    });

    it("修好之后重新武装：坏→好→再坏，报两次", () => {
      const spy = captureErrors();
      let user: Record<string, unknown> = { rules: "nope" };
      const { cas } = surface(() => [
        { ns: SETTINGS_NAMESPACE, value: { rules: [] }, user, revision: 0 },
      ]);
      const repository = createRulesRepository(cas);
      assert.equal(repository.load().usable, false);
      user = { rules: [] };
      assert.equal(repository.load().usable, true, "改回数组即放行（热加载，不必重启）");
      user = { rules: 42 };
      assert.equal(repository.load().usable, false);
      assert.equal(spy.count(), 2, "坏→好→坏：闩在读得懂那次重新武装，第二次坏还要报");
      spy.restore();
    });
  });

  describe("证据时间线分页与彻底删除", () => {
    it("ruleDetail：缺 id 交 null；倒序分页、nextCursor 收到末尾、非法 cursor 归 0", () => {
      seedRules([
        cardOf({
          id: "ev",
          evidence: [
            { ts: 1, source: SOURCE_DANGER_GUARD, detail: "最早" },
            { ts: 2, source: SOURCE_DANGER_GUARD, detail: "中间" },
            { ts: 3, source: SOURCE_DANGER_GUARD, detail: "最新" },
          ],
        }),
      ]);
      const store = makeStore();
      assert.equal(store.ruleDetail("missing", 0, 2), null, "不存在的 id 由调用方回 404");

      const detail = (
        cursor: number,
        size: number,
      ): NonNullable<ReturnType<typeof store.ruleDetail>> => {
        const page = store.ruleDetail("ev", cursor, size);
        if (page === null) {
          throw new Error("ev 这张卡在夹具里，读不到就是回归");
        }
        return page;
      };

      const first = detail(0, 2);
      assert.deepEqual(
        first.evidence.map((row) => row.ts),
        [3, 2],
        "最新在前",
      );
      assert.equal(first.nextCursor, 2, "还有一页");

      const second = detail(2, 2);
      assert.deepEqual(
        second.evidence.map((row) => row.ts),
        [1],
      );
      assert.equal(second.nextCursor, null, "末尾即收口");

      const past = detail(9, 2);
      assert.deepEqual(past.evidence, [], "cursor 越界取到空页，不报错");
      assert.equal(past.nextCursor, null);

      const negative = detail(-1, 2);
      assert.deepEqual(
        negative.evidence.map((row) => row.ts),
        [3, 2],
        "负数按从头开始",
      );

      const zeroSize = detail(0, 0);
      assert.deepEqual(zeroSize.evidence, [], "页大小 0 = 空页（不是「全部」）");
      assert.equal(zeroSize.nextCursor, 0, "空页把 cursor 原样交回，由调用方决定要不要继续");
    });

    it("彻底删除只对已归档/已拒绝的卡开放：其余状态库不动并回 invalid-status", async () => {
      seedRules([
        cardOf({ id: "armed", signature: "armed", status: "armed" }),
        cardOf({ id: "cand", signature: "cand", status: "candidate" }),
      ]);
      const store = makeStore();
      const revisionBefore = facet.revision();
      assert.equal(await store.ruleAction("armed", "delete"), "invalid-status");
      assert.equal(await store.ruleAction("cand", "delete"), "invalid-status");
      assert.deepEqual(
        store
          .rules()
          .map((row) => row.id)
          .toSorted(),
        ["armed", "cand"],
        "被拒的删除不许改卡",
      );
      assert.equal(facet.revision(), revisionBefore, "被拒的删除也不许写库（revision 不动）");
    });

    it("归档/拒绝的卡被删：整卡消失（不是改成 deleted 状态），其余卡原样", async () => {
      seedRules([
        cardOf({ id: "arch", signature: "arch", status: "archived" }),
        cardOf({ id: "rej", signature: "rej", status: "rejected" }),
        cardOf({ id: "keep", signature: "keep", status: "armed" }),
      ]);
      const store = makeStore();
      assert.equal(await store.ruleAction("arch", "delete"), "persisted");
      assert.equal(await store.ruleAction("rej", "delete"), "persisted");
      assert.deepEqual(
        store.rules().map((row) => row.id),
        ["keep"],
      );
      assert.deepEqual(
        facet.persisted().map((row) => row.id),
        ["keep"],
        "库里只剩未删的那张",
      );
    });

    it("不存在的 id 回 not-found；读不懂时同一形状回 persist-failed（不冒充「没有」）", async () => {
      const store = makeStore();
      assert.equal(await store.ruleAction("ghost", "delete"), "not-found");

      const scripted = scriptedRulesRepository({
        reads: [{ usable: false, cards: [], revision: 4 }],
      });
      const blind = otherProcess(scripted.repo);
      assert.equal(await blind.ruleAction("ghost", "delete"), OUTCOME_PERSIST_FAILED);
      assert.equal(scripted.saves(), 0, "读不懂的那一刻一次都不许写");
    });

    it("写库被拒时如实回 persist-failed，卡还在（不许把「没删掉」报成删除）", async () => {
      const scripted = scriptedRulesRepository({
        reads: [{ cards: [cardOf({ id: "arch", signature: "arch", status: "archived" })] }],
        outcomes: ["rejected"],
      });
      const store = otherProcess(scripted.repo);
      assert.equal(await store.ruleAction("arch", "delete"), OUTCOME_PERSIST_FAILED);
      assert.equal(scripted.saves(), 1, "尝试过写，但没成");
    });
  });
});

describe("rules 端口的 revision 守卫（守卫留在端口内部）", () => {
  it("不可用读的 -1 哨兵与非整数 revision 一律 rejected，且不触达 CAS 面", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      // 断言在下方
    });
    const boxed = surface(() => [{ ns: SETTINGS_NAMESPACE, value: { rules: [] }, revision: 3 }]);
    const repo = createRulesRepository(boxed.cas);
    // 三次保存都打在守卫上（同步 reject），故可并行收集；逐次 await 只会被
    // no-await-in-loop 判红，判据本身不需要顺序。
    const revisions = [-1, 1.5, Number.NaN];
    const outcomes = await Promise.all(
      revisions.map((revision) => repo.save([cardOf({ id: "guard", signature: "s" })], revision)),
    );
    assert.deepEqual(outcomes, ["rejected", "rejected", "rejected"], "负数/小数/NaN 都不成立");
    assert.equal(boxed.updates(), 0, "不成立的 CAS 条件不许触达 provider");
    assert.match(String(error.mock.calls[0]?.[0]), /no usable revision/u);
    error.mockRestore();
  });
});
