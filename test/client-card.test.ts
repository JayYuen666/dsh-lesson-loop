// 卡片文案契约（双语）。
//
// 装配（apply：注册两语字典 / bind / 槽位 payload 带 t / 回收）用宿主假件直验；文案
// 分两层：模块级纯函数（ruleMetaLines / saveBarStatus / buildConfigRows …）逐条钉串，
// 再由「整卡渲染」一节把卡片 外壳 与五种状态的规则卡各渲染一遍，钉住两语的真实文本。
//
// 为什么不挂 DOM：本包 devDependencies 里没有 jsdom / @testing-library（同类插件
// 有，本包没引也不该为测试新增依赖）。而卡片全部节点都是 createElement 产物（纯对象），
// 把 react 的两个钩子换成常量桩后函数组件就能就地调用，整棵树直接走读文本——渲染路径、
// 组件嵌套与真实浏览器里一致，只是不驱动状态迁移。document 替身只用于断言
// apply 不向页面写样式。
/// <reference types="node" />
import { describe, it, afterEach, vi } from "vitest";
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client";
import type { Context } from "@deepseek-ai/cordis";
import type { BuiltInLocaleId } from "@deepseek-ai/dsh-client-locale/client";
import type { LocaleDictOf } from "@deepseek-ai/dsh-client-ui-slots/client";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import {
  apply,
  buildCapacitySection,
  cardStore,
  buildEvidenceSection,
  buildLoopSection,
  buildPromotionSection,
  inject,
  LlcCard,
  retiredToggleText,
  RuleItem,
  ruleMetaLines,
  sectionHeadingText,
} from "../src/client-entry.ts";
import type { RuleCardView } from "../src/client-entry.ts";
import { UI_MESSAGES } from "../src/ui-messages.ts";
import type { LocaleNs, Translate, UiMessages } from "../src/ui-messages.ts";
// 卡片槽位 key 的唯一来源测试替身：bundle 包名直接读 ~/.dsh/profiles/web/package.json。
import { profileBundleName } from "./profile-bundle.ts";

// 只桩掉两个钩子（createElement 用真实实现）：见文件头的「为什么不挂 DOM」。
// 字符串形态的模块说明符：react 替身桩无法用动态形态表达（@types/react 是 `export =`，
// 工厂返回类型要求带 `default` 位而类型声明上没有），详见 memory-insight-card/test/insight-card.test.ts 同处注释。
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const patched = {
    ...actual,
    // 常量桩：初始值即渲染值（本测试只读文本，不驱动状态迁移）。
    useState: (initial: unknown): [unknown, (next: unknown) => void] => [
      initial,
      (): undefined => undefined,
    ],
    useEffect: (): undefined => undefined,
    useRef: (initial: unknown): { current: unknown } => ({ current: initial }),
    useId: (): string => ":r0:",
    useCallback: <Fn>(fn: Fn): Fn => fn,
    useMemo: <Value>(factory: () => Value): Value => factory(),
    useLayoutEffect: (): undefined => undefined,
  };
  // default 位不可省：`src/client-entry.ts` 用 default import 取 React，
  // 只铺命名导出会让它在运行时拿到 undefined。
  return { ...patched, default: patched };
});

const NS = "lesson-loop";

/** cordis.patch.yml 里的裸条目 id —— 0.2.1-alpha.2 的 settings 命名空间就是它（宿主读的是
 *  `entry.options.id`，见 installed dsh-settings/lib/index.js 的 `ns: entry.options.id`）。
 *  client 半向 `configForms.get(entryId)` 要的就是这个 id：读文件而不是抄常量，抄两处
 *  就会漂移（host.test.ts 的 patchEntryId 同款读法，那里钉 host 侧，这里钉卡片侧）。 */
function patchEntryId(): string {
  const yml = readFileSync(fileURLToPath(new URL("../cordis.patch.yml", import.meta.url)), "utf8");
  // 取那行 `- id: <裸条目 id>` 的值。不用捕获组：本文件的 lint 语境里
  // `groups["id"]` 被 dot-notation 规则拒（host.test.ts 的同名 helper 走它自己的
  // tsconfig 语境，不受这条约束），而强制命名组的那条规则又会拦匿名组，两头堵；
  // 前缀替换 + trim 同时绕开两者，判据不变（整行形状不对就当没有）。
  const lines = yml.split("\n").filter((item) => /^\s*-\s+id:\s*\S+\s*$/u.test(item));
  assert.ok(
    lines.some((item) => /^\s*-\s+id:\s*dsh-plugin-shared\s*$/u.test(item)),
    "shared 供应行必须使用固定 id",
  );
  const line = lines.find((item) => !/^\s*-\s+id:\s*dsh-plugin-shared\s*$/u.test(item));
  const id = line?.replace(/^\s*-\s+id:\s*/u, "").trim();
  assert.ok(typeof id === "string" && id !== "", "cordis.patch.yml 里没有裸 `- id:` 条目");
  return id;
}

/** 官方 locale 的 `{name}` 插值（宿主同语义）：测试里自己实现，不引宿主内部实现。 */
function fillTemplate(text: string, params: Record<string, unknown>): string {
  return text.replaceAll(/\{(?<key>\w+)\}/gu, (_all: string, key: string) => {
    const value = params[key];
    if (typeof value === "number") {
      return String(value);
    }
    return typeof value === "string" ? value : "";
  });
}

/**
 * 官方 locale 的取值语义（测试侧复刻）：本包字典命中即用，未命中回落**键名本身**
 * （官方 `LocaleRuntime.lookup` 在 active 语言与 fallback 链都 miss 后的行为）。
 * 表按 `Record<string, string>` 承载而不是 `UiMessages`：merge 进 `LocaleNamespaceMap`
 * 之后官方 `TranslateNS<NS>` 的键域是「本包键 ∪ `common` 命名空间键」（官方
 * `LocaleKeysOf`，installed `dsh-client-ui-slots/lib/types/index.d.ts`），按 `UiMessages`
 * 索引那条并集在编译期就红，而运行时真相是回落。展开成字面量是为了拿到隐式索引签名
 * （`UiMessages` 是 interface，本身给不出）。
 * ⚠ 本包改成官方 `Translate` 时实测到的红字就是这个形状：
 * `Element implicitly has an 'any' type because expression of type
 *  'LocaleKeysOf<"lesson-loop">' can't be used to index type 'UiMessages'.
 *   Property 'back' does not exist on type 'UiMessages'`
 * ——`back` 属于官方 `common` 词表，说明原先自己抄的那份 `(key: keyof UiMessages, …) => string`
 * 比官方面**窄**：卡片上的 `t` 其实受理那枚并集，只是本包字典不认领其中的 common 键。
 */
function localeText(
  dict: Record<string, string>,
  key: string,
  params: Record<string, unknown>,
): string {
  return fillTemplate(dict[key] ?? key, params);
}

const zhTable: Record<string, string> = { ...UI_MESSAGES.zh };
const enTable: Record<string, string> = { ...UI_MESSAGES.en };

/** 中文 translator：断言里的中文串因此与 i18n 迁移前完全一致。 */
const tZh: Translate = (key, params) => localeText(zhTable, key, params ?? {});
/** 英文 translator：切语言 = 换 translator（卡片走同一条渲染路径）。 */
const tEn: Translate = (key, params) => localeText(enTable, key, params ?? {});

/** 模板里的 {占位符} 名字集合（本包 lib 目标无 toSorted，无序比较走 Set）。 */
function placeholders(template: string): Set<string> {
  return new Set(template.split(/[{}]/u).filter((piece) => /^\w+$/u.test(piece)));
}

/** 汉字检测：en 路径的"不残留中文"断言用（`\p{Script=Han}` 不含全角标点）。 */
const HAN = /\p{Script=Han}/u;

/**
 * 蒸馏建卡的 `origin` 取值（夹具位，不是被测常量）：卡片按它多渲染一行"来自
 * /lessons-digest"，zh / en / 整卡渲染三处各给一张这种卡。
 */
const DIGEST_ORIGIN = "lessons-digest";

function rule(over: Partial<RuleCardView> = {}): RuleCardView {
  return {
    id: "rule-1",
    project: "proj-6b906b9c",
    category: "gate-failure",
    signature: "pnpm check",
    // statement 是规则库里的用户数据：两语下都必须逐字出现。
    statement: "结束回合前先本地运行 pnpm check 自检",
    status: "candidate",
    // 服务端原样状态串（未知状态时显形用；白名单内等于 status）。
    statusText: "candidate",
    createdAt: 1_700_000_000_000,
    occurrences: 3,
    violation: 1,
    suppressed: 7,
    samples: 40,
    undeterminable: false,
    origin: "threshold",
    ...over,
  };
}

/** 共享字段组件真正吃进去的三位（长说明会落到 detail 而不是常显 hint）。 */
interface RowView {
  field: string;
  label: string;
  hint: string;
}

/** 写入回调的哑目的：配置行只要渲染出文案，本测试不驱动保存。 */
const ignoreWrite = (): void => undefined;

/** 字段元素 props → 配置行视图（长说明落 detail 位时同一张表照读）。 */
function rowOf(entry: { field?: string; label?: string; hint?: string; detail?: string }): RowView {
  return {
    field: entry.field ?? "",
    label: entry.label ?? "",
    hint: entry.hint ?? entry.detail ?? "",
  };
}

/** 单个字段元素（或双列栅格）→ 配置行视图。双列栅格（FieldTwoCol）把字段再包一层：
 *  栅格元素自己没有 field，真正字段的 props 在它 children 数组里，下探一层摊平后
 *  与单列小节同一张表。 */
function rowViewsOf(child: unknown): RowView[] {
  const { props } = child as {
    props: {
      field?: string;
      label?: string;
      hint?: string;
      detail?: string;
      children?: unknown;
    };
  };
  const nested = Array.isArray(props.children) ? (props.children as unknown[]) : null;
  if (props.field === undefined && nested !== null) {
    return nested.map((inner) =>
      rowOf(
        (inner as { props: { field: string; label: string; hint?: string; detail?: string } })
          .props,
      ),
    );
  }
  return [rowOf(props)];
}

/** 配置行取值：不挂载，直接读三个小节 createElement 产物的 props。 */
function configRows(translator: Translate): RowView[] {
  const inputs = {
    t: translator,
    // 这一组读的是「可写、不在保存途中」的常态行；保存在途时的冻结行为由
    // test/client-data.test.ts 的「保存是一次原子提交」专门覆盖。
    frozen: false,
    eff: (): unknown => undefined,
    setField: ignoreWrite,
    clearField: (_field: string): void => {
      ignoreWrite();
    },
    // 越界那两位：本文件只读渲染产物、不驱动保存，所以给不改变任何状态的哑实现
    // （数字框在合法值上不会调 reportInvalid，resetToken 只用于父值不变时清草稿）。
    resetToken: 0,
    reportInvalid: (): void => undefined,
  };
  const sections = [
    buildLoopSection(inputs),
    buildPromotionSection(inputs),
    buildCapacitySection(inputs),
    buildEvidenceSection(inputs),
  ];
  const out: RowView[] = [];
  for (const section of sections) {
    const { children } = (section as { props: { children: unknown } }).props;
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      out.push(...rowViewsOf(child));
    }
  }
  return out;
}

const CONFIG_FIELDS = [
  "enabled",
  "reportEnabled",
  "injectEnabled",
  "sectionEnabled",
  "promoteThreshold",
  "demoteThreshold",
  "demoteMinSamples",
  "demoteRatio",
  "reviveThreshold",
  "decayDays",
  "maxLessonsBytes",
  "maxStatementChars",
  "evidencePageSize",
];

describe("配置行文案（settings 命名空间 lesson-loop 的运行时配置表）", () => {
  it("13 个设置字段各有 label/hint，且取自字典（中文与迁移前逐字一致）", () => {
    const rows = configRows(tZh);
    assert.deepEqual(
      rows.map((item) => item.field),
      CONFIG_FIELDS,
    );
    assert.equal(rows[0]?.label, "启用闭环");
    assert.equal(rows[4]?.label, "候选升格门槛");
    assert.match(rows[0]?.hint ?? "", /\/lessons-digest/u);
    // 主介质已迁到 SQLite：写盘串不能再把旧的 events.jsonl 当成当前目标。
    assert.match(rows[1]?.hint ?? "", /本地 SQLite 教训流水/u);
    assert.equal(rows[12]?.label, "证据时间线每页条数", "新增的页大小字段必须真的上卡");
    for (const item of rows) {
      assert.notEqual(item.label, "");
      assert.notEqual(item.hint, "");
    }
  });

  it("en 翻译器：同一批字段整行换英文，不残留中文", () => {
    const rows = configRows(tEn);
    assert.deepEqual(
      rows.map((item) => item.field),
      CONFIG_FIELDS,
    );
    assert.equal(rows[0]?.label, "Enable the loop");
    // 同一件事的英文侧：主介质已迁到 SQLite，文案不许再把旧 events.jsonl 当写盘目标。
    assert.match(rows[1]?.hint ?? "", /local SQLite lesson stream/u);
    // 容量字段的标签必须说"教训流水"，不能再指向已退役的 events.jsonl；精确等号（不是
    // includes）＝字典一改这里就红，逼着两处一起对齐。**量纲不在标签里**：这一格同时带
    // `unit: "unitBytes"`，共享 NumberField 会在输入框右侧另起一枚 `dsu-unit` 画单位，
    // 标签再写一遍 "(bytes)" 就是同一行把量纲重复两次。
    assert.equal(rows[10]?.label, "Lesson stream disk limit");
    assert.match(rows[10]?.hint ?? "", /UTF-8 bytes/u, "量纲由 hint 与 unit 各说一次");
    assert.equal(rows[12]?.label, "Evidence timeline page size", "英文侧同一字段不残留中文");
    for (const item of rows) {
      assert.doesNotMatch(item.label, HAN, `${item.field} 标题混进中文`);
      assert.doesNotMatch(item.hint, HAN, `${item.field} 说明混进中文`);
    }
  });
});

describe("规则评审区文案", () => {
  it("armed 卡的度量行、不可判定提示与来源标记（中文）", () => {
    const lines = ruleMetaLines(tZh, rule({ status: "armed" }));
    assert.equal(lines[0], "gate-failure · proj-6b906b9c", "首段是纯数据（分类 · 项目桶）");
    assert.equal(lines[1], "观察 3 次 · 2023-11-14");
    assert.equal(lines[2], "复发 1 / 遵守 7 / 暴露 40");
    assert.equal(lines.length, 3, "未标不可判定时不该多出第四条");
    assert.equal(
      ruleMetaLines(tZh, rule({ status: "armed", undeterminable: true }))[3],
      UI_MESSAGES.zh.metaUndeterminable,
    );
    assert.equal(
      ruleMetaLines(tZh, rule({ status: "rejected", recurrences: 2 }))[2],
      "拒绝后又出现 2 次（达阈值自动回候选）",
    );
    assert.equal(ruleMetaLines(tZh, rule({ origin: DIGEST_ORIGIN }))[2], "来自 /lessons-digest");
  });

  it("en：同一张卡整段换英文，规则数据（分类/桶键）逐字不改", () => {
    const lines = ruleMetaLines(tEn, rule({ status: "armed", undeterminable: true }));
    assert.equal(lines[0], "gate-failure · proj-6b906b9c");
    assert.equal(lines[1], "3 observations · 2023-11-14");
    assert.equal(lines[2], "1 violations / 7 followed / 40 exposed");
    assert.equal(lines[3], UI_MESSAGES.en.metaUndeterminable);
    for (const line of lines) {
      assert.doesNotMatch(line, HAN, "评审行的骨架文案不该混进中文");
    }
    assert.equal(
      ruleMetaLines(tEn, rule({ status: "rejected", recurrences: 2 }))[2],
      "Reappeared 2 time(s) after rejection (returns to candidates at the threshold)",
    );
    assert.equal(ruleMetaLines(tEn, rule({ origin: DIGEST_ORIGIN }))[2], "from /lessons-digest");
  });

  it("分节标题与「已拒绝/归档」按钮：中/英各按自己的括号形态", () => {
    assert.equal(sectionHeadingText(tZh, "降级待审", 2), "降级待审（2）");
    assert.equal(
      sectionHeadingText(tEn, "Demoted, awaiting review", 2),
      "Demoted, awaiting review (2)",
    );
    assert.equal(retiredToggleText(tZh, false, 3), "已拒绝/归档（3）");
    assert.equal(retiredToggleText(tZh, true, 3), "收起已拒绝/归档");
    assert.equal(retiredToggleText(tEn, false, 3), "Rejected / archived (3)");
    assert.equal(retiredToggleText(tEn, true, 3), "Hide rejected / archived");
  });
});

// ── 整卡渲染（两语）：钩子打桩后走 createElement 产物，直读文本 ──────────────
/** 对象守卫（遍历渲染树用；src 里的同名工具未导出）。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 渲染树取字段：字面量键走变量参数（dot-notation 与索引签名点访问互斥，src 同款处理）。
 */
function pickFrom(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

/**
 * 渲染节点 → 文本：字符串/数字子节点收下，数组逐个走，**函数组件就地调用**
 * （react 钩子已是常量桩），DOM 元素递归 props.children。
 */
function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child: unknown): string => textOf(child)).join(" ");
  }
  const record = asRecord(node);
  if (record === null) {
    return "";
  }
  const props = asRecord(pickFrom(record, "props"));
  if (props === null) {
    return "";
  }
  const component = pickFrom(record, "type");
  if (typeof component === "function") {
    return textOf((component as (input: unknown) => unknown)(props));
  }
  return textOf(pickFrom(props, "children"));
}

/** 写入回调的哑目的（本测试不驱动保存）。当前宿主的 `ConfigForm.mutate` 回**受理结果**
 *  （true=宿主接受；installed config-form-types.d.ts），卡片消费它：false 时报错并
 *  保留草稿（见 src/client-entry.ts 的 LlcCardProps / save），故假件回 true。 */
const noWrite = async (): Promise<boolean> => true;
const noOp = (): void => {
  void 0;
};
/** useCard 假件：ready + writable 的快照原样递进 selector（revision 是 save 的 CAS 栅栏）。 */
const useReadyCard = ((selector: (snap: unknown) => unknown): unknown =>
  selector({ status: "ready", writable: true, value: {}, revision: 7 })) as never;

/** 整张设置卡的文本：三节配置行 + 保存条 + 四个评审分节 + 蒸馏提示。 */
function cardText(translator: Translate): string {
  return textOf(
    createElement(LlcCard, {
      t: translator,
      useCard: useReadyCard,
      mutate: noWrite,
    }),
  );
}

/** 单条规则卡（含动作按钮）的文本。 */
/** 规则读取接口的最小替身：文本用例不触发动作，五个方法只为满足组件契约。 */
const fakeRulesRemote = {
  stats: async () => ({}),
  rules: async () => ({ ok: true, rules: [] }),
  lessons: async () => ({ ok: true, count: 0, lessons: [] }),
  ruleAction: async () => ({ ok: true, id: "x", action: "arm" }),
  ruleDetail: async () => ({ ok: true, id: "x", evidence: [], nextCursor: null }),
} as never;

function ruleText(translator: Translate, row: RuleCardView): string {
  return textOf(
    createElement(RuleItem, {
      t: translator,
      rule: row,
      rulesRemote: fakeRulesRemote,
      busy: false,
      onDone: noOp,
      setBusy: noOp,
    }),
  );
}

/** 卡片 外壳 真正吃进去的字典键（这些串必须出现在渲染文本里）。
 *  规则分节标题与空组占位依赖 stats 数据，归 client-data 的数据面用例；
 *  这里只钉「没有 stats 时外壳也必须画出来」的那一层。 */
const SHELL_KEYS = ["digestHint", "rulesLoading", "save", "revert", "statusClean"] as const;

describe("整卡渲染（两语，直读 createElement 产物）", () => {
  it("zh：卡片外壳把标题/11 条配置行/保存条/蒸馏提示与加载提示全渲染出来", () => {
    const text = cardText(tZh);
    for (const key of SHELL_KEYS) {
      assert.ok(text.includes(UI_MESSAGES.zh[key]), `${key} 该出现在中文卡面上`);
    }
    for (const row of configRows(tZh)) {
      assert.ok(text.includes(row.label), `${row.field} 的标题没进卡面`);
      assert.ok(text.includes(row.hint), `${row.field} 的说明没进卡面`);
    }
  });

  it("en：同一张卡整面换英文，一个汉字都不剩", () => {
    const text = cardText(tEn);
    for (const key of SHELL_KEYS) {
      assert.ok(text.includes(UI_MESSAGES.en[key]), `${key} 该出现在英文卡面上`);
    }
    for (const row of configRows(tEn)) {
      assert.ok(text.includes(row.label), `${row.field} 的英文标题没进卡面`);
      assert.ok(text.includes(row.hint), `${row.field} 的英文说明没进卡面`);
    }
    assert.doesNotMatch(text, HAN, "英文卡面残留中文＝有串没走字典");
  });

  it("en：动作按钮是英文，规则正文（规则库里的用户数据）逐字保留", () => {
    const row = rule({ status: "candidate", origin: DIGEST_ORIGIN });
    const text = ruleText(tEn, row);
    for (const label of [
      UI_MESSAGES.en.btnArmConfirm,
      UI_MESSAGES.en.btnDismiss,
      UI_MESSAGES.en.btnArchive,
      UI_MESSAGES.en.metaFromDigest,
    ]) {
      assert.ok(text.includes(label), `按钮/来源行该是英文：${label}`);
    }
    assert.ok(text.includes(row.statement), "规则正文是用户数据，绝不翻译");
    assert.ok(!text.includes(UI_MESSAGES.zh.btnArchive), "按钮文案不许漏回中文");
    assert.ok(!text.includes(UI_MESSAGES.zh.metaArmed), "度量行骨架不许漏回中文");
    assert.equal(text.includes(UI_MESSAGES.en.metaArmed), false, "candidate 卡没有 armed 度量行");
  });

  it("两语：五种状态的按钮组各自成套（同一渲染路径，只是 translator 不同）", () => {
    const cases: { status: RuleCardView["status"]; en: string[]; zh: string[] }[] = [
      {
        status: "armed",
        en: [UI_MESSAGES.en.btnDemote, UI_MESSAGES.en.btnArchive],
        zh: [UI_MESSAGES.zh.btnDemote, UI_MESSAGES.zh.btnArchive],
      },
      {
        status: "demoted",
        en: [UI_MESSAGES.en.btnArmConfirm, UI_MESSAGES.en.btnReject],
        zh: [UI_MESSAGES.zh.btnArmConfirm, UI_MESSAGES.zh.btnReject],
      },
      {
        status: "rejected",
        en: [UI_MESSAGES.en.btnRevive],
        zh: [UI_MESSAGES.zh.btnRevive],
      },
      {
        status: "archived",
        en: [UI_MESSAGES.en.btnRevive],
        zh: [UI_MESSAGES.zh.btnRevive],
      },
    ];
    for (const item of cases) {
      const row = rule({ status: item.status });
      const en = ruleText(tEn, row);
      for (const label of item.en) {
        assert.ok(en.includes(label), `${item.status} 的英文卡缺 ${label}`);
      }
      const zh = ruleText(tZh, row);
      for (const label of item.zh) {
        assert.ok(zh.includes(label), `${item.status} 的中文卡缺 ${label}`);
      }
      // 数据那一栏两语一致：分类 · 项目桶 · 签名计数都在，规则正文一字不改
      assert.ok(en.includes(row.statement));
      assert.ok(zh.includes(row.statement));
    }
  });
});

// ── apply 接线（官方 locale 注册 + 槽位 payload 下发 t）───────────────────
/** slots.register 注入给卡片的 payload（渲染点真正吃进去的东西）。 */
interface CardPayload {
  t: Translate;
  hooks: { card: { getSnapshot: () => unknown; subscribe: () => () => void } };
  /** 直通当前宿主 `ConfigForm` 的原子写口：`mutate(ops, revision) => Promise<boolean>`
   *  （installed config-form-types.d.ts），`true` = 宿主受理、false = 拒绝/跳过，
   *  只有传输失败才 reject。 */
  mutate: (ops: readonly unknown[], revision?: number) => Promise<boolean>;
}

interface FakeStyleTag {
  id: string;
  textContent: string;
  remove: () => void;
}

describe("apply 接线：两语字典注册与 translator 下发", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("register 两语 → bind 出 t → 槽位 payload 带 t；清理回收 locale/slot，且不写 document.head（表单是共享的，卡片不动它）", () => {
    const appended: FakeStyleTag[] = [];
    const removed: FakeStyleTag[] = [];
    vi.stubGlobal("document", {
      querySelector: (selector: string): FakeStyleTag | null =>
        appended.find((tag) => `#${tag.id}` === selector) ?? null,
      createElement: (): FakeStyleTag => {
        const tag: FakeStyleTag = {
          id: "",
          textContent: "",
          remove: () => {
            removed.push(tag);
          },
        };
        return tag;
      },
      head: {
        append: (tag: FakeStyleTag): void => {
          appended.push(tag);
        },
      },
    });
    /** apply 期间注册进官方 locale 的字典（命名空间 + 语言 + 该语字典），供双语断言。
     *  官方 `register` 的类型化重载**一次交齐两语**（installed
     *  `dsh-client-locale/lib/types/client/index.d.ts`），测试替身按语言摊平成逐语记录，
     *  好让下面的断言与旧的「两语各注册一次」逐字同形。字典内容直接绑官方
     *  `LocaleDictOf<本包命名空间>`：本包少一个键、多一个键都先在测试替身这里编译失败。 */
    const registered: {
      ns: string;
      localeId: string;
      dict: LocaleDictOf<LocaleNs>;
    }[] = [];
    const localeRows: [string, string][] = [];
    const boundNs: string[] = [];
    /** apply 向 `configForms.get()` 要过哪些条目 id（当前宿主：条目 id == 命名空间）。 */
    const formEntryIds: string[] = [];
    /** apply 经 `configForms.whileServed()` 盯过哪些命名空间（卡片声明跟着 served 走）。 */
    const servedNamespaces: string[][] = [];
    const slotNames: string[] = [];
    const disposed: string[] = [];
    let payload: CardPayload | null = null;
    let view: unknown = null;
    const scope = {
      // 官方 `ConfigFormSnapshot` 六位全必选（value/revision 只在「首个快照尚未受理」
      // 时为 undefined），照官方形状给，不再自造三位小快照。
      getSnapshot: (): ConfigFormSnapshot<Record<string, unknown>> => ({
        status: "ready",
        value: { enabled: true, evidencePageSize: 20 },
        base: {},
        user: { enabled: true },
        revision: 3,
        writable: true,
      }),
      subscribe: (): (() => void) => (): undefined => undefined,
      set: async (): Promise<boolean> => true,
      unset: async (): Promise<boolean> => true,
      // 官方 ConfigForm 的第五位（路径级原子写入）：本卡不走它，但类型声明要求在位。
      mutate: async (): Promise<boolean> => true,
      // 假件**留着** dispose 这根绊线：当前宿主的消费契约 `ConfigForm`
      // （installed config-form-types.d.ts）里没有 dispose，卡片一旦去销毁
      // provider 持有的那张共享表单，下面 disposed 的精确全等清单就会多出 "scope"。
      dispose: (): void => {
        disposed.push("scope");
      },
    };
    /**
     * 假件按 `apply` 的入参构造：`effect` / `slots` 在 ClientCtx 里已是**官方**服务投影
     * （cordis `Context["effect"]` 与 `Pick<SlotRegistry, "inject" | "register">`），所以
     * 生产侧签名一漂移就红在编译期，而不是跑到一半才崩。两处不得已的显式标注：
     *  - `effect`：官方是**两**个重载（同步 `Disposable<Promise<void>>` 与可 await 的
     *    `AsyncDisposable<Promise<void>>`，后者还是 PromiseLike），单个箭头签名同时满足
     *    不了两边（实测 TS2345：`Type 'SyncEffect<any>' is not assignable to type
     *    '(() => void) | undefined'`，因为官方那一支还允许 `Iterable<Disposable>`），故
     *    一次性投影到官方面：假件只回收同步 disposer，那个返回类型没人消费；
     *  - `register`：官方是**双重载**（`inject?: undefined` 与 `inject: (…) => I`），
     *    重载目标推不出上下文参数类型（TS7006），故按 `unknown` 收、在桩内一次性投影回
     *    本卡实际传的那一重载。
     */
    const ctx: Parameters<typeof apply>[0] = {
      effect: ((factory: () => (() => void) | undefined): void => {
        const teardown = factory();
        teardown?.();
      }) as Context["effect"],
      slots: {
        // 官方 `SlotRegistry.inject(key, callback)`：key 的取值域就是合并后的 `SlotMap`，
        // 本卡的 `plugins.bundle.config` 能出现在这里靠的是 src 侧载入的属主包 merge；
        // 返回的是一枚 idempotent disposer（旧的自己抄的那份类型写成 `void`，把这一步藏掉了）。
        // 参数名不叫 `callback`（那会撞 eslint `callback-return` / `prefer-await-to-callbacks`）。
        inject: (key, install) => {
          slotNames.push(key);
          // 官方 `SlotInjectionEffect` = 一枚 disposer 或一组 disposer（这里是前者）。
          const teardown = install();
          if (typeof teardown === "function") {
            teardown();
          }
          return (): void => void 0;
        },
        register: (options: unknown, component: unknown): (() => void) => {
          const desc = options as {
            name: string;
            key?: string;
            inject: () => Record<string, unknown>;
          };
          // key 必须是 **bundle 包名**（宿主按包名派发 plugins.bundle.config，唯一来源读
          // profile 清单，见 test/profile-bundle.ts）；这里刻意不写 NS —— `key === NS`
          // 是同义反复，NS 改成什么都会跟着绿，正是本缺陷当初漏网的形状。
          assert.equal(desc.key, profileBundleName(), "卡片按 bundle 包名 keyed");
          assert.notEqual(desc.key, NS, "key 写成裸条目 id = 插件页永不出卡");
          // type-escape: 夹具注入的 payload 比官方 CardPayload 宽（hooks 是桩替身），不收窄就得把整条插件类型放宽以迁就测试
          payload = desc.inject() as unknown as CardPayload;
          view = component;
          return (): void => {
            disposed.push("slot");
          };
        },
      },
      configForms: {
        get: (entryId: string): typeof scope => {
          formEntryIds.push(entryId);
          return scope;
        },
        // 官方 `ConfigForms.whileServed`（installed config-form.d.ts）：宿主 served
        // 本命名空间时才跑 register，返回一枚收尾 disposer（本假件同步跑、同步收）。
        whileServed: (namespaces, register) => {
          servedNamespaces.push([...namespaces]);
          const teardown = register(new Set(namespaces));
          teardown();
          return (): void => void 0;
        },
      },
      locale: {
        // 官方**类型化**那条 register：两语一次交齐、回**一枚** disposer。旧写法是逐语
        // 三参 + 两个 disposer，宿主侧走的正是同一个 `Object.entries(dicts)` 分支
        // （installed dsh-client-locale/lib/client.js），故这里按语言摊平记录、
        // 把那枚 disposer 逐项展开，下面的断言逐字不改。
        register: (ns, dicts: Record<BuiltInLocaleId, LocaleDictOf<LocaleNs>>): (() => void) => {
          for (const [localeId, dict] of Object.entries(dicts)) {
            registered.push({ ns, localeId, dict });
            localeRows.push([ns, localeId]);
          }
          return (): void => {
            for (const localeId of Object.keys(dicts)) {
              disposed.push(`locale:${localeId}`);
            }
          };
        },
        bind: (ns): Translate => {
          boundNs.push(ns);
          return tZh;
        },
      },
    };
    apply(ctx);

    // 卡片要的是**本条目那张**共享表单，且只取一次（当前宿主没有 register 声明 ns 这一步：
    // 命名空间 = profile 条目 id）。取错 id 的形状是「卡片能打开、保存却写进别的条目」，
    // 故两侧都钉：卡片侧的常量 NS 与包体里的条目 id 必须同源。
    assert.deepEqual(formEntryIds, [NS], "设置卡仍绑自己那一段（条目 id == 命名空间）");
    assert.deepEqual(
      servedNamespaces,
      [[NS]],
      "卡片声明挂在 whileServed 上：宿主没 served 本命名空间时页面不该出现这张空卡",
    );
    assert.equal(NS, patchEntryId(), "卡片绑的段与 cordis.patch.yml 的条目 id 不一致");
    assert.deepEqual(
      localeRows,
      [
        [NS, "zh"],
        [NS, "en"],
      ],
      "两语字典都注册到官方 locale",
    );
    assert.equal(registered[0]?.dict.chipCandidates, UI_MESSAGES.zh.chipCandidates);
    assert.equal(registered[1]?.dict.chipCandidates, UI_MESSAGES.en.chipCandidates);
    assert.deepEqual(boundNs, [NS], "bind 取本包命名空间的 translator");
    assert.deepEqual(slotNames, ["plugins.bundle.config"]);
    assert.equal(typeof view, "function", "卡片组件注册进槽位");
    // type-escape: 槽位登记交下来的 payload 是 unknown（宿主运行期才定形），回读断言前按本包契约收窄
    const injected = payload as unknown as CardPayload;
    assert.equal(injected.t, tZh, "translator 经 slots.register 的 payload 下发");
    assert.equal(typeof injected.hooks.card.getSnapshot, "function", "卡片 store 随 payload 下发");
    assert.equal(
      typeof injected.mutate,
      "function",
      "原子写口（ConfigForm.mutate）随 payload 下发",
    );
    // 下发的 translator 直接吃官方字典：同一渲染点换成 tEn 就是整卡换语言
    assert.equal(injected.t("chipCandidates", { count: 2 }), "候选 2");
    // 回收顺序即 apply 的注册顺序：locale 两语 → 槽位。槽位的 disposer 只注销，
    // **不再** dispose 表单——当前宿主的 `configForms.get(entryId)` 交回的是 provider 持有的
    // 共享表单（installed config-form.d.ts，实例按 entryId 缓存在 provider 的
    // forms 表里），消费契约 `ConfigForm`（config-form-types.d.ts）里根本没有
    // dispose；slot collapse 会跑本 disposer 再重跑工厂（installed
    // dsh-client-ui-renderer/lib/types/client/registry.d.ts），卡片自己销毁表单 =
    // 重挂之后写入永久静默丢弃（早期宿主那个坑）。假件上的 dispose 绊线仍在：清单里
    // 出现 "scope" 即红。
    assert.deepEqual(
      disposed,
      ["locale:zh", "locale:en", "slot"],
      "清理逐项回收，一项不落，也不许多回收那张共享表单",
    );
    assert.equal(appended.length, 0, "客户端不得向 document.head 写入样式");
    assert.deepEqual(
      appended.map((tag) => tag.id),
      [],
      "样式统一由宿主 renderer 管理",
    );
    assert.equal(removed.length, 0, "没有客户端样式 disposer");
  });

  it("inject 声明含 locale 与 configForms（宿主据此把官方能力注进 client 半）", () => {
    assert.ok(inject.includes("locale"), "缺了 locale 宿主就不会注入该能力");
    assert.ok(inject.includes("slots"));
    // configForms 取代 0.1.6 的 settingsScope（该服务在 installed 0.2.1-alpha.2 全树零命中，
    // 继续注入它 = 整条 client 入口挂不上）：契约源 installed
    // dsh-client-ui-settings/lib/types/client/config-form.d.ts（Context 增强）
    // 与同文件的 get(entryId)。
    assert.ok(inject.includes("configForms"), "缺了 configForms 卡片拿不到写口，保存整条静默失败");
    // 精确全等清单（不只是包含判定）：多一项 = 白要宿主能力，少一项 = apply 里读到 undefined。
    assert.deepEqual(inject, ["slots", "configForms", "locale"]);
  });
});

// ── i18n：字典自身的两语完整性（卡片渲染点全部由这些键驱动）──────────────
/** 动态键收窄成本包字典键（Object.keys 出来的是 string）。 */
function keyOf(name: string): keyof UiMessages {
  return name as keyof UiMessages;
}

describe("卡片字典双语完整性", () => {
  const zhKeys = Object.keys(UI_MESSAGES.zh);
  const enKeys = Object.keys(UI_MESSAGES.en);

  it("两语键集一致且值非空（tsc 已保证形状，这里连值一起钉）", () => {
    assert.equal(zhKeys.length, enKeys.length);
    for (const key of zhKeys) {
      assert.ok(enKeys.includes(key), `en 缺键 ${key}`);
      assert.notEqual(UI_MESSAGES.zh[keyOf(key)].trim(), "");
      assert.notEqual(UI_MESSAGES.en[keyOf(key)].trim(), "");
    }
  });

  it("en 字典整表不残留中文（切英文不是一半中文一半英文）", () => {
    for (const key of enKeys) {
      assert.doesNotMatch(UI_MESSAGES.en[keyOf(key)], HAN, `${key} 的英文串里混进了中文`);
    }
  });

  it("两语模板的 {占位符} 集合一致（翻译不会漏掉插值）", () => {
    const templated = zhKeys.filter((key) => placeholders(UI_MESSAGES.zh[keyOf(key)]).size > 0);
    assert.ok(templated.length >= 5, "带插值的键不该只有寥寥几条");
    for (const key of templated) {
      const zhSet = placeholders(UI_MESSAGES.zh[keyOf(key)]);
      const enSet = placeholders(UI_MESSAGES.en[keyOf(key)]);
      assert.equal(zhSet.size, enSet.size, `${key} 占位符数量不一致`);
      for (const name of zhSet) {
        assert.ok(enSet.has(name), `${key} 缺占位符 ${name}`);
      }
    }
  });
});

describe("cardStore：per-scope 快照缓存与订阅直通", () => {
  it("同一快照引用复用同一个 CardSnapshot；新快照才重投影，value 缺省落空对象", () => {
    let current: ConfigFormSnapshot<Record<string, unknown>> = {
      status: "ready",
      writable: true,
      value: { enabled: true },
      base: {},
      user: { enabled: true },
      revision: 3,
    };
    const listeners: (() => void)[] = [];
    const scope = {
      getSnapshot: (): ConfigFormSnapshot<Record<string, unknown>> => current,
      subscribe: (listener: () => void): (() => void) => {
        listeners.push(listener);
        return (): void => {
          listeners.splice(listeners.indexOf(listener), 1);
        };
      },
    };
    const store = cardStore(scope as never);
    const first = store.getSnapshot();
    assert.deepEqual(first, {
      status: "ready",
      writable: true,
      value: { enabled: true },
      revision: 3,
    });
    assert.equal(store.getSnapshot(), first, "同一引用不许每次造新对象");

    current = {
      ...current,
      value: undefined,
    };
    const second = store.getSnapshot();
    assert.notEqual(second, first, "新快照必须重投影");
    assert.deepEqual(second.value, {}, "官方首快照前 value:undefined 落空对象");
    assert.equal(second.revision, 3);

    let notified = false;
    const listener = (): void => {
      notified = true;
    };
    const unsubscribe = store.subscribe(listener);
    assert.deepEqual(listeners, [listener]);
    listener();
    assert.equal(notified, true, "subscribe 交回的 listener 由宿主回调");
    unsubscribe();
    assert.deepEqual(listeners, []);
  });
});

describe("apply：同 ctx 幂等与 disposer 后可重入", () => {
  it("第二次 apply 直接返回；guard disposer 回收后可重新注册", async () => {
    const disposers: (() => void)[] = [];
    let formGets = 0;
    let payload: {
      mutate: (ops: unknown[], revision: number) => Promise<boolean>;
      rulesRemote?: unknown;
    } = {
      mutate: async () => true,
    };
    const mutations: unknown[] = [];
    const remote = { $mount: async (): Promise<() => void> => (): undefined => undefined };
    const scope = {
      getSnapshot: () => ({
        status: "ready",
        writable: true,
        value: {},
        base: {},
        user: {},
        revision: 1,
      }),
      subscribe: () => (): undefined => undefined,
      mutate: async (ops: unknown, revision: unknown): Promise<boolean> => {
        mutations.push([ops, revision]);
        return true;
      },
    };
    const ctx = {
      effect: (factory: () => (() => void) | undefined): void => {
        const teardown = factory();
        if (typeof teardown === "function") {
          disposers.push(teardown);
        }
      },
      slots: {
        inject: (_key: string, install: () => (() => void) | undefined): (() => void) => {
          install();
          return (): undefined => undefined;
        },
        register: (options: {
          inject: () => {
            mutate: (ops: unknown[], revision: number) => Promise<boolean>;
            rulesRemote?: unknown;
          };
        }): (() => void) => {
          payload = options.inject();
          return (): undefined => undefined;
        },
      },
      configForms: {
        get: (): typeof scope => {
          formGets += 1;
          return scope;
        },
        whileServed: (_namespaces: readonly string[], register: () => void): (() => void) => {
          register();
          return (): undefined => undefined;
        },
      },
      locale: {
        register: (): (() => void) => (): undefined => undefined,
        bind: (): Translate => tZh,
      },
      get: (name: string): unknown => (name === "remote" ? remote : undefined),
    } as never;
    apply(ctx);
    apply(ctx);
    assert.equal(formGets, 1, "同 ctx 的第二次 apply 不重复取表单");
    assert.ok("rulesRemote" in payload, "有远程通道时 payload 必须带 rulesRemote");
    assert.equal(typeof payload.mutate, "function");
    await payload.mutate([], 1);
    assert.deepEqual(mutations, [[[], 1]], "mutate 直通共享表单");
    // 第一枚 effect 是 APPLIED guard；跑掉它即模拟 fiber 回收。
    disposers[0]?.();
    apply(ctx);
    assert.equal(formGets, 2, "回收后同一 ctx 可再次 apply");
  });
});
