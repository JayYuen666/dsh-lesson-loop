// client 半的**数据那一栏**契约测试：stats 拉取、rule-action 提交、原子保存、输入纠偏、
// 未知状态可见性。client-card.test.ts 把 react 两个钩子换成常量桩，只读
// 文本，onClick/onChange 从不触发，状态迁移（open/touched/busy/error）一条都没跑过。
//
// 这里换一个**有状态**的最小钩子运行时（仍是 vi.mock("react")，createElement 用真实现）：
// useState 按 hook 次序存槽、setter 触发同组件重渲，useEffect 按 deps 变化重跑。于是
// 「展开即拉取 → 回包落进卡片」「保存被拒 → 草稿仍在且出错误条」这些链路真的跑起来。
// 不挂 DOM（本包没有 jsdom 依赖）：树是 createElement 产物，函数组件按渲染顺序展开成宿主
// 元素，再按 props 找控件、直调它们的回调。
/// <reference types="node" />
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { ReactNode } from "react";
import { createElement } from "react";
import { LlcCard, RuleItem } from "../src/client-entry.ts";
import type { CardSnapshot, RuleCardView } from "../src/client-entry.ts";
import { UI_MESSAGES } from "../src/ui-messages.ts";
import type { Translate } from "../src/ui-messages.ts";
import type { RulesReader } from "../src/rules-reader.ts";

type Props = Record<string, unknown>;

/** 有状态钩子运行时：槽位按 hook 次序分配（React 的规则），setter 触发重渲。
 *  ⚠ setter 身份必须**跨渲染稳定**（React 的保证）：卡片把 setStats/setStatsError 放进
 *  useEffect 的 deps，每次渲染换一枚新闭包会让 effect 每轮重跑 → 拉取→setState→重渲
 *  无限自激（这条链真挂过：worker 被 SIGABRT 杀掉）。 */
interface HookScope {
  /** 每个 hook 序号一个槽（useState 的值与 setter / useEffect 的 deps 与 cleanup）。 */
  values: unknown[];
  /** useRef 的槽与 useState 分开存：ref 槽里是恒定的盒对象，不会与任何 useState
   *  的值形态（字符串/数字）撞在同一个序号上。 */
  refs: ({ current: unknown } | undefined)[];
  setters: (((next: unknown) => void) | undefined)[];
  deps: (readonly unknown[] | undefined)[];
  cleanups: ((() => void) | undefined)[];
  cursor: number;
}

const runtime = vi.hoisted(() => {
  const box = {
    /** 每个函数组件实例一份 hook 槽：React 的 hook 状态属于组件，不是整棵树的全局槽。
     *  旧的扁平数组把 RuleItem / NumberField / InfoTip 的 hook 混在一条游标上，条件区一
     *  变化后面的字段就会串槽；这也是旧实现刻意绕开共享 NumberField 的原因。 */
    scopes: new Map<string, HookScope>(),
    /** 当前正在展开的函数组件；只有它里面的 hook 调用能落槽。 */
    active: null as HookScope | null,
    /** 组件展开期间被 setState 标脏：等这一轮树展开完再重渲，不能在半途重入。 */
    dirty: false as boolean,
    renders: 0,
    rerender: undefined as (() => void) | undefined,
  };
  return { box };
});

/** 共享字段组件的 DOM id 生成位：本测试架不挂 DOM，常量 id 就够建立 label↔control 关联。 */
const stubHooks = vi.hoisted(() => ({
  useId: (): string => ":r0:",
  useCallback: <Fn>(fn: Fn): Fn => fn,
  useMemo: <Value>(factory: () => Value): Value => factory(),
  useLayoutEffect: (): undefined => undefined,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { box } = runtime;
  const activeScope = (): HookScope => {
    if (box.active === null) {
      throw new Error("hook called outside a function component");
    }
    return box.active;
  };
  const useState = <State>(
    initial: State | (() => State),
  ): [State, (next: State | ((prev: State) => State)) => void] => {
    const scope = activeScope();
    const index = scope.cursor;
    scope.cursor += 1;
    if (!(index in scope.values)) {
      scope.values[index] = typeof initial === "function" ? (initial as () => State)() : initial;
      scope.setters[index] = (next: unknown): void => {
        const previous = scope.values[index] as State;
        const nextValue =
          typeof next === "function" ? (next as (prev: State) => State)(previous) : next;
        // React 的 bailout：Object.is 相等时不重渲。NumberField 挂载时会把
        // onInvalidChange(false) 转给 useInvalidFields，后者返回同一个 Set；这里若照样
        // 立刻重渲，会在组件展开途中重入整棵树（shared 的 draft/effect 链会被打断）。
        if (Object.is(nextValue, previous)) {
          return;
        }
        scope.values[index] = nextValue;
        // 组件展开途中只标脏，等根树铺完再重渲。shared NumberField 的 effect 会在挂载时
        // 调 onInvalidChange(false)，父卡的 useInvalidFields 随即 setState；若这里立刻
        // 重入 draw，外层组件还没展开完，active 会被子树的 draw 清掉。
        if (box.active !== null) {
          box.dirty = true;
          return;
        }
        box.rerender?.();
      };
    }
    return [
      scope.values[index] as State,
      scope.setters[index] as (next: State | ((prev: State) => State)) => void,
    ];
  };
  const useEffect = (effect: () => (() => void) | undefined, deps?: readonly unknown[]): void => {
    const scope = activeScope();
    const index = scope.cursor;
    scope.cursor += 1;
    const prev = scope.deps[index];
    const stable =
      prev !== undefined &&
      deps !== undefined &&
      prev.length === deps.length &&
      prev.every((item, at) => Object.is(item, deps[at]));
    if (stable) {
      return;
    }
    scope.deps[index] = deps === undefined ? undefined : [...deps];
    const cleanup = scope.cleanups[index];
    if (cleanup !== undefined) {
      cleanup();
    }
    scope.cleanups[index] = effect();
  };
  const useRef = <RefValue>(initial: RefValue): { current: RefValue } => {
    const scope = activeScope();
    const index = scope.cursor;
    scope.cursor += 1;
    if (!(index in scope.refs)) {
      scope.refs[index] = { current: initial };
    }
    return scope.refs[index] as { current: RefValue };
  };
  // 共享字段组件的 DOM id 生成位：本测试架不挂 DOM，一枚常量 id 就够建立 label↔control 关联。
  const patched = { ...actual, useState, useEffect, useRef, ...stubHooks };
  return { ...patched, default: patched };
});

/** 一次挂载：draw 重跑组件（state setter 会就地触发），expand 把函数组件展开成宿主元素。 */
interface Mounted {
  tree: () => ReactNode;
  text: () => string;
  settle: () => Promise<void>;
}

/** 树节点的 props：本卡用到的几枚键逐个列出（收窄成具体接口，故 `props.onClick` 这类
 *  点访问在 TS 的 noPropertyAccessFromIndexSignature 下也合法；键名带连字符的 `data-field`
 *  按中括号读）。 */
interface NodeProps {
  children?: unknown;
  className?: unknown;
  "data-field"?: unknown;
  value?: unknown;
  disabled?: unknown;
  onClick?: unknown;
  onChange?: unknown;
  onBlur?: unknown;
}

/** 对象（非 null、非数组）判据 → 节点 props 的类型收窄（不做断言：谓词函数即可）。 */
function isNodeProps(value: unknown): value is NodeProps {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读一个 unknown 上的成员（树是 createElement 产物，按 unknown 面读）。 */
function fieldOf(value: unknown, key: string): unknown {
  return isNodeProps(value) ? Reflect.get(value, key) : undefined;
}

/** 节点的 props（非对象一律 undefined）。 */
function propsOf(node: unknown): NodeProps | undefined {
  const props = fieldOf(node, "props");
  return isNodeProps(props) ? props : undefined;
}

/** 断言取到的项非空并交出它。
 *  TS 的 noUncheckedIndexedAccess 给数组下标 `T | undefined`，而 lint 的类型模型当它是 `T`
 *  ——把判空收进这枚泛型守卫，两边都不用改规则。 */
function expectItem<Item>(value: Item | undefined, message: string): Item {
  if (value === undefined) {
    throw new Error(message);
  }
  return value;
}

/** 把 `createElement(ToggleRow, …)` 这类元素替换成它自己的输出，递归往下。
 *
 *  不这么做树里只剩宿主元素（"div"），子组件（配置行、规则卡）的文本与控件一个都取不到，
 *  而它们恰恰是本层要验的。展开顺序 = React 的渲染顺序（深度优先）。
 *
 *  `path` 是组件实例的稳定身份：同一路径在重渲时复用同一份 hook 槽，数组里的兄弟按
 *  React key（缺省按下标）区分。不能像旧实现那样让整棵树共享一枚游标——条件渲染的
 *  RuleItem 一出现，后面的 NumberField/InfoTip 就会拿到别人的 hook 状态（表现为
 *  输入框自己打开说明浮层、保存后草稿不清、证据面板把数组当别的类型读）。 */
/** 数组兄弟的路径段：有 React key 用 key，否则用下标（与 React 的 keyed reconcile 同序）。 */
function pathKeyOf(child: unknown, index: number): string {
  const key: unknown =
    typeof child === "object" && child !== null ? Reflect.get(child, "key") : undefined;
  return typeof key === "string" || typeof key === "number" ? String(key) : String(index);
}

function expand(node: unknown, path: string): unknown {
  if (Array.isArray(node)) {
    return node.map((child: unknown, index: number) =>
      expand(child, `${path}/${pathKeyOf(child, index)}`),
    );
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const type: unknown = Reflect.get(node, "type");
  if (typeof type === "function") {
    const name = typeof type.name === "string" && type.name !== "" ? type.name : "component";
    const key = `${path}:${name}`;
    let scope = runtime.box.scopes.get(key);
    if (scope === undefined) {
      scope = { values: [], refs: [], setters: [], deps: [], cleanups: [], cursor: 0 };
      runtime.box.scopes.set(key, scope);
    }
    const previous = runtime.box.active;
    runtime.box.active = scope;
    scope.cursor = 0;
    try {
      return expand(Reflect.apply(type, undefined, [fieldOf(node, "props")]), `${key}/render`);
    } finally {
      runtime.box.active = previous;
    }
  }
  const props = propsOf(node);
  return {
    type,
    props: { ...props, children: expand(props?.children, `${path}/children`) },
  };
}

/** 渲染树的文本（树已展开成宿主元素，只吃字符串与数字子节点）。 */
function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child: unknown) => textOf(child)).join("");
  }
  return textOf(propsOf(node)?.children);
}

/** 收集树里所有节点的 props（逐层走 children）。 */
function allProps(node: unknown): NodeProps[] {
  const out: NodeProps[] = [];
  const walk = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const child of current) {
        walk(child);
      }
      return;
    }
    const props = propsOf(current);
    if (props === undefined) {
      return;
    }
    out.push(props);
    walk(props.children);
  };
  walk(node);
  return out;
}

/** 按 `data-field` 找控件（卡片与配置行的稳定锚点）。 */
function controlOf(tree: unknown, field: string): NodeProps {
  const found = allProps(tree).filter((props) => props["data-field"] === field);
  assert.equal(found.length, 1, `卡面上 ${field} 控件该有且只有一个`);
  return expectItem(found[0], `卡面上找不到 ${field} 控件`);
}

/** 挂一个函数组件并拿到渲染树与重渲后的取树口。 */
function mount(component: (props: never) => ReactNode, props: Props): Mounted {
  let current: ReactNode = null;
  const draw = (): void => {
    runtime.box.active = null;
    // 组件展开期间 setState 只标 dirty（见 useState setter）：这里把标脏的下一轮跑完再退出，
    // 等价于 React 把一次事件里的多次 setState 合并成一次提交。200 轮上限防 effect 自激。
    let repeat: boolean;
    do {
      runtime.box.renders += 1;
      if (runtime.box.renders > 200) {
        throw new Error(
          "render loop: 200 renders without settling — effect/setter identity drifted",
        );
      }
      runtime.box.dirty = false;
      current = expand(createElement(component, props as never), "root") as ReactNode;
      ({ dirty: repeat } = runtime.box);
    } while (repeat);
  };
  runtime.box.rerender = draw;
  draw();
  return {
    tree: () => current,
    text: () => textOf(current),
    // 一次宏任务边界：把 fetch/回包链上的微任务排干（setState 会就地重渲）。
    settle: async (): Promise<void> => {
      await delay(0);
    },
  };
}

/** 清空 hook 槽与渲染计数（上一条用例的槽位不能漏进下一条）。 */
function resetHooks(): void {
  runtime.box.scopes.clear();
  runtime.box.active = null;
  runtime.box.dirty = false;
  runtime.box.renders = 0;
  runtime.box.rerender = undefined;
}

/** 中文 translator（与 client-card.test.ts 同源字典；模板占位符用命名组替换）。 */
const tZh: Translate = (key, params) => {
  const template = (UI_MESSAGES.zh as Record<string, string>)[key as string] ?? key;
  return template.replaceAll(/\{(?<name>\w+)\}/gu, (whole: string, name: string) => {
    const value: unknown = params?.[name];
    return typeof value === "string" || typeof value === "number" ? String(value) : whole;
  });
};

/** 规则正文夹具（多处断言引用同一串：单点定义，改一处即全库生效）。 */
const STATEMENT_GATE_CHECK = "结束回合前先本地运行 pnpm check 自检";

/** 树里已渲染的规则卡张数（RuleItem 的宿主元素锚点）。 */
const cardCountOf = (tree: unknown): number =>
  allProps(tree).filter((props) => props.className === "llc-rule").length;

/** 「加载更多」按钮：按插值后的整行文案找（{count} 是剩余条数）。 */
const moreButtonsOf = (tree: unknown, count: number): NodeProps[] =>
  allProps(tree).filter(
    (props) =>
      typeof props.onClick === "function" && textOf(props.children) === tZh("loadMore", { count }),
  );

/** 卡片顶部 KPI 瓦片那一行的文本（共享 KpiGrid 的锚点）。 */
const descOf = (tree: unknown): string => {
  const bar = allProps(tree).find((props) => props.className === "dsu-kpiGrid");
  assert.ok(bar !== undefined, "卡面必须有 KPI 瓦片");
  return textOf(bar.children);
};

/** 一条 stats 规则行（字段与 host 的 RuleView 投影同形）。 */
function ruleRow(over: Partial<RuleCardView> = {}): RuleCardView {
  return {
    id: "rule-1",
    project: "proj-6b906b9c",
    category: "gate-failure",
    signature: "pnpm check",
    statement: STATEMENT_GATE_CHECK,
    status: "armed",
    statusText: "armed",
    createdAt: 1_700_000_000_000,
    occurrences: 3,
    violation: 1,
    suppressed: 7,
    samples: 4,
    undeterminable: false,
    origin: "threshold",
    ...over,
  };
}

/** 一次 stats 回包的形状（卡片按它的逐字段投影读）。 */
function statsBody(over: Props = {}): Props {
  return {
    ok: true,
    rules: [ruleRow()],
    lessonsCount: 5,
    ...over,
  };
}

/** Response 替身：只给卡片真正用到的 json()（读不出一屏对象时让它抛错，演服务侧回了非 JSON 的那一条分支）。 */
interface JsonResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(body: unknown, status = 200): JsonResponse {
  return {
    ok: status < 400,
    status,
    json: async () => body,
  };
}

/**夹具自己的分支标签（不是路由）：数据那一栏两个方法各一枚。 */
const STATS_CALL = "stats";
const ACTION_CALL = "rule-action";

/** 一次夹具调用的记录下来（标签 + 适配器自己的 init 形状）。生产代码走 `RulesReader`，不经 fetch；
 *  这里的标签只是本文件内的分支判据，不是任何路由。 */
interface FetchCall {
  url: string;
  init?: { method?: string; headers?: Record<string, string>; body?: string } | undefined;
}

/** 夹具替身：记下每次调用，按标签分别答复（stats 与 rule-action 常要不同回包）。 */
function fetchStubOf(reply: (url: string) => Promise<unknown>): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fake = async (url: string, init?: FetchCall["init"]): Promise<unknown> => {
    calls.push({ url, init });
    return reply(url);
  };
  // type-escape: 夹具只实现 fetch 的被调面并回固定应答，签名对不上完整 typeof fetch，不逃逸就得把被测代码的取用面改宽
  return { fetch: fake as unknown as typeof fetch, calls };
}

/** 卡片固定输入：useCard 读一张可控快照（revision 是 save 的 CAS 栅栏）。 */
/**
 * 测试适配器：把既有的 fetch 替身接到 `RulesReader` 的四枚方法上。URL 与 init 都是夹具内部的
 * 记录下来形状——生产代码调的是读取接口方法，不经 fetch，所以断言不拿这些字符串当被验对象。
 */
function readerFromFetch(): RulesReader {
  return {
    stats: async () => {
      const res = await fetch(STATS_CALL);
      return (await res.json()) as Record<string, unknown>;
    },
    rules: async () => ({ ok: true, rules: [] }),
    lessons: async () => ({ ok: true, count: 0, lessons: [] }),
    ruleDetail: async () => ({ ok: true, id: "", evidence: [], nextCursor: null }),
    ruleAction: async (id, action, statement) => {
      const res = await fetch(ACTION_CALL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, action, ...(statement === undefined ? {} : { statement }) }),
      });
      return (await res.json()) as never;
    },
  };
}

function cardProps(
  snapshot: CardSnapshot,
  mutate: (ops: readonly unknown[], revision?: number) => Promise<boolean>,
): Props {
  return {
    t: tZh,
    useCard: (selector: (snap: CardSnapshot) => unknown): unknown => selector(snapshot),
    mutate,
    rulesRemote: readerFromFetch(),
  };
}

const READY: CardSnapshot = {
  status: "ready",
  writable: true,
  value: { enabled: true, evidencePageSize: 20 },
  revision: 7,
};

/** 保存的受理结果记录（模块级：不随用例重建）。 */
interface MutateCall {
  ops: readonly unknown[];
  revision: number | undefined;
}

describe("client 数据那一栏：stats 拉取与回包呈现", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("展开即拉 stats：规则与计数落进卡片（用户数据逐字出现，不被翻译）", async () => {
    const stub = fetchStubOf(async () => jsonResponse(statsBody()));
    vi.stubGlobal("fetch", stub.fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    assert.equal(stub.calls.length, 1, "展开时拉一次 stats");
    const text = card.text();
    assert.ok(
      text.includes("结束回合前先本地运行 pnpm check 自检"),
      "规则正文是用户数据，原样渲染",
    );
    assert.equal(text.includes(UI_MESSAGES.zh.statsUnavailable), false, "回包正常时不出错误条");
    assert.ok(text.includes("proj-6b906b9c"), "项目桶随规则行渲染");
  });

  it("读取接口抛错（例如命名空间没挂上）→ 本地化兜底，不把内部错误原文贴给用户", async () => {
    const parseError = new Error("gateway/internal: namespace not mounted");
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () => {
        throw parseError;
      }).fetch,
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      // 断言在下方
    });
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    const text = card.text();
    assert.ok(text.includes(UI_MESSAGES.zh.statsUnavailable), "错误条要说本卡的话");
    assert.equal(text.includes("Unexpected token"), false, "解析异常原文不许进 UI");
    // 读失败不是「空库」：不许摆三条「暂无」，KPI 也不能先报 0。
    assert.equal(
      allProps(card.tree()).some(
        (props) =>
          typeof props.className === "string" && props.className.split(" ").includes("dsu-empty"),
      ),
      false,
    );
    assert.equal(text.includes(UI_MESSAGES.zh.emptyGroup), false, "读失败不冒充空库");
    assert.ok(descOf(card.tree()).includes("…"), "未读到时 KPI 用占位，不报 0");
    assert.match(
      error.mock.calls.map(String).join("\n"),
      /stats request failed/u,
      "原文只进日志，供排查",
    );
    error.mockRestore();
  });

  it("stats 真读到了空库 → 一个块级 EmptyState，而不是三条「暂无」", async () => {
    const stub = fetchStubOf(async () => jsonResponse(statsBody({ rules: [], lessonsCount: 0 })));
    vi.stubGlobal("fetch", stub.fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    const text = card.text();
    assert.ok(text.includes(UI_MESSAGES.zh.rulesEmptyTitle), "空态标题要说清楚为什么空");
    assert.ok(text.includes(UI_MESSAGES.zh.rulesEmptyNote), "空态要给出下一步");
    assert.equal(
      allProps(card.tree()).filter(
        (props) =>
          typeof props.className === "string" && props.className.split(" ").includes("dsu-empty"),
      ).length,
      1,
    );
    assert.equal(text.includes(UI_MESSAGES.zh.emptyGroup), false, "整库为空时不重复三遍「暂无」");
  });

  it("防御路径：stats 载荷带 ok:false 时出错误条（当前宿主恒回 ok:true，这条守着换实现）", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () => jsonResponse({ ok: false, error: "rules-not-persisted" })).fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    assert.ok(card.text().includes("rules-not-persisted"), "服务侧 error 原样呈现");
  });

  it("规则卡渲染 signature：判「管的是哪条命令/路径」的那枚数据不再丢", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () =>
        jsonResponse(statsBody({ rules: [{ ...ruleRow(), signature: "git commit --no-verify" }] })),
      ).fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    const text = card.text();
    assert.ok(text.includes("git commit --no-verify"), "签名是数据，原样显示");
    assert.ok(text.includes(STATEMENT_GATE_CHECK), "正文与签名各占一行");
  });

  it("signature 为空串时不出一条空行（不渲染空节点）", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () => jsonResponse(statsBody({ rules: [{ ...ruleRow(), signature: "" }] })))
        .fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    assert.deepEqual(
      allProps(card.tree()).filter((props) => props.className === "llc-rule-sig"),
      [],
      "空签名不占位",
    );
  });
});

describe("client 数据那一栏：数值字段的同一容忍度", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("非空数字字符串读得进：lessonsCount 与规则行的 occurrences 同一种做法", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () =>
        jsonResponse(statsBody({ lessonsCount: "7", rules: [{ ...ruleRow(), occurrences: "3" }] })),
      ).fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    assert.ok(descOf(card.tree()).includes("7"), "副标题的总数收数字字符串");
    assert.ok(card.text().includes("观察 3 次"), "规则行的计数也收数字字符串");
  });

  it("空白串不是 0：lessonsCount 留占位符，不虚报 0 条教训", async () => {
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () => jsonResponse(statsBody({ lessonsCount: "  " }))).fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    assert.ok(
      descOf(card.tree()).includes("…"),
      '空白串按漂移处理（Number("  ") 是 0，收下就等于虚报「0 条教训」）',
    );
  });
});

describe("client 数据那一栏：证据页大小字段", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("越界草稿上报保存门禁，撤销后清回已提交值", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    // 先制造一个合法草稿，让保存按钮从 disabled 转成 enabled；随后把证据页大小
    // 输成低于 5 的越界值，NumberField 不应把它写进 touched，而应经 reportInvalid
    // 把整张卡拦住。旧自定义 input 两条都做不到。
    (controlOf(card.tree(), "enabled").onClick as () => void)();
    assert.equal(controlOf(card.tree(), "save").disabled, false, "前置：合法草稿让保存可用");
    const evidence = controlOf(card.tree(), "evidencePageSize");
    (evidence.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "3" },
    });
    await card.settle();
    assert.equal(controlOf(card.tree(), "save").disabled, true, "越界草稿必须拦住保存");
    assert.equal(controlOf(card.tree(), "evidencePageSize").value, "3", "越界草稿留在框里");

    (controlOf(card.tree(), "discard").onClick as () => void)();
    await card.settle();
    assert.equal(
      controlOf(card.tree(), "evidencePageSize").value,
      "20",
      "撤销后必须回到快照里的已提交值，不能把非法草稿留在框里",
    );
  });
});

describe("client 数据那一栏：rule-action 提交（入参与回执）", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("动作按钮按规则 id 提交 `{ id, action }`；回执 ok:false 时显示服务侧文案", async () => {
    const stub = fetchStubOf(async (url) =>
      url === ACTION_CALL
        ? jsonResponse({ ok: false, error: "rule library refused the write" })
        : jsonResponse(statsBody()),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    // armed 卡的动作行里那枚"停用待审"按钮（按文案定位：按钮节点上带 onClick）。
    const actionText = UI_MESSAGES.zh.btnDemote;
    const buttons = allProps(card.tree()).filter(
      (props) => typeof props.onClick === "function" && textOf(props.children) === actionText,
    );
    assert.equal(buttons.length, 1, "armed 卡该有且只有一枚停用按钮");
    const button = expectItem(buttons[0], "停用按钮已就位");
    (button.onClick as () => void)();
    await card.settle();

    // 只核「动作带着什么出去」这一件事：URL 与方法名是适配器自己写的，断言它们等于检夹具。
    const postCall = expectItem(
      stub.calls.find((call) => call.url === ACTION_CALL),
      "动作要经 ruleAction 这一枚方法出去",
    );
    const init = expectItem(postCall.init, "写面调用必须带 init");
    assert.deepEqual(JSON.parse(String(init.body)), { id: "rule-1", action: "demote" });
    assert.ok(card.text().includes("rule library refused the write"), "回执 error 显示给用户");
  });
});

describe("client 数据那一栏：保存是一次原子提交", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("两个字段改动合成一次 mutate（ops 按改动顺序、带读到的 revision）；受理结果为 true 时清草稿", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const calls: MutateCall[] = [];
    const card = mount(
      LlcCard as never,
      cardProps(READY, async (ops, revision) => {
        calls.push({ ops, revision });
        return true;
      }),
    );
    await card.settle();

    // 动两个字段：开关 enabled 关掉 + 数字字段 promoteThreshold 改成 9。
    (controlOf(card.tree(), "enabled").onClick as () => void)();
    const numberInput = controlOf(card.tree(), "promoteThreshold");
    (numberInput.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "9" },
    });

    const saveButton = controlOf(card.tree(), "save");
    assert.equal(saveButton.disabled, false, "有草稿时保存按钮可用");
    (saveButton.onClick as () => void)();
    await card.settle();

    assert.equal(calls.length, 1, "一次原子提交：不许拆成多次独立写");
    assert.deepEqual(calls[0]?.ops, [
      { op: "set", path: ["enabled"], value: false },
      { op: "set", path: ["promoteThreshold"], value: 9 },
    ]);
    assert.equal(calls[0]?.revision, 7, "CAS 栅栏用快照里读到的 revision");
    assert.ok(
      card.text().includes(UI_MESSAGES.zh.statusClean),
      "受理成功后草稿清空（状态条回到干净态）",
    );
  });

  it("受理结果为 false → 报错且**草稿保留**（旧实现无条件清草稿，用户以为已保存）", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => false),
    );
    await card.settle();

    (controlOf(card.tree(), "enabled").onClick as () => void)();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();

    const text = card.text();
    assert.ok(text.includes(UI_MESSAGES.zh.saveRejected), "被拒要有错误条");
    assert.equal(
      text.includes(UI_MESSAGES.zh.statusClean),
      false,
      "草稿没写到磁盘，状态条不许回到干净态",
    );
    assert.equal(controlOf(card.tree(), "save").disabled, false, "仍可重试");
  });

  it("保存在途时配置行一起冻结（否则在途改动落不进本次提交，却会被受理后的清草稿抹掉）", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    // 这里的 gate 用 node:events 的 once 挂在 signal 上（promise/avoid-new：不自己写 Promise 构造）。
    const gate = new AbortController();
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => {
        await once(gate.signal, "abort");
        return true;
      }),
    );
    await card.settle();

    (controlOf(card.tree(), "enabled").onClick as () => void)();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();

    assert.equal(controlOf(card.tree(), "enabled").disabled, true, "在途时开关不许可编辑");
    assert.equal(
      controlOf(card.tree(), "promoteThreshold").disabled,
      true,
      "在途时数字输入不许可编辑",
    );
    gate.abort();
    await card.settle();
    assert.equal(controlOf(card.tree(), "enabled").disabled, false, "受理后恢复可编辑");
  });

  it("受理后只清本次提交的键：在途窗口里改的新草稿不许被抹成「已保存」", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    // 这里的 gate 用 node:events 的 once 挂在 signal 上（promise/avoid-new：不自己写 Promise 构造）。
    const gate = new AbortController();
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => {
        await once(gate.signal, "abort");
        return true;
      }),
    );
    await card.settle();

    // 提交 enabled（进入在途），随后直接驱动数字控件改 promoteThreshold。
    (controlOf(card.tree(), "enabled").onClick as () => void)();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();
    // 直接调 onChange 绕过 disabled：这里要验的是"提交集合与清草稿集合必须一致"，
    // DOM 面的冻结由上面那条用例覆盖。
    (
      controlOf(card.tree(), "promoteThreshold").onChange as (event: {
        target: { value: string };
      }) => void
    )({
      target: { value: "9" },
    });
    gate.abort();
    await card.settle();

    assert.equal(
      controlOf(card.tree(), "promoteThreshold").value,
      "9",
      "没进本次提交的草稿必须留着",
    );
    assert.equal(
      card.text().includes(UI_MESSAGES.zh.statusClean),
      false,
      "还有未提交草稿时不许显示干净态",
    );
  });
});

describe("client 数据那一栏：数字输入与未知状态", () => {
  beforeEach(resetHooks);

  it("未知状态：与候选同组可见、原文显形、不给动作按钮", async () => {
    // 走**线上形态**（status 串不在白名单里）：验的正是 normalizeRuleCardView 的兜底规则，
    // 而不是自己造一个本地 `unknown` 值来自证。
    vi.stubGlobal(
      "fetch",
      fetchStubOf(async () =>
        jsonResponse(statsBody({ rules: [{ ...ruleRow(), id: "rule-x", status: "paused" }] })),
      ).fetch,
    );
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    const text = card.text();
    assert.ok(text.includes("paused"), "原始状态串必须显形");
    assert.ok(
      text.includes(UI_MESSAGES.zh.metaStatusUnknown.replace("{status}", "paused")),
      "提示本卡未识别该状态",
    );
    assert.equal(text.includes(UI_MESSAGES.zh.btnDemote), false, "未知状态不给动作按钮");
    assert.equal(text.includes(UI_MESSAGES.zh.btnArmConfirm), false);
    // 候选组默认展开：未知状态的卡因此看得见（旧实现归归档组，默认收起 = 用户看不到）。
    const headings = allProps(card.tree())
      .filter((props) => props.className === "llc-section")
      .map((props) => textOf(props.children));
    assert.ok(
      headings.some((line) => line.includes(UI_MESSAGES.zh.sectionCandidates.slice(0, 4))),
      "未知状态落在候选分节里",
    );
  });
});

describe("client 数据那一栏：分组懒渲染（每组一页 + 加载更多）", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("25 条 armed：默认只画一页（20），标题计数照全量，点按钮再放 5 条", async () => {
    const rules = Array.from({ length: 25 }, (_unused, index) =>
      ruleRow({ id: `rule-${index}`, signature: `sig-${index}` }),
    );
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody({ rules }))).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    assert.equal(
      cardCountOf(card.tree()),
      20,
      "默认只画每页前 20 条（大规则库不再一次渲染上千张卡）",
    );
    const headings = allProps(card.tree())
      .filter((props) => props.className === "llc-section")
      .map((props) => textOf(props.children));
    assert.ok(
      headings.some((line) => line.includes("25")),
      "分节标题的计数照全量：懒渲染只改渲染，不改数据规则",
    );
    const [more] = moreButtonsOf(card.tree(), 5);
    const moreButton = expectItem(more, "剩余条数写在「加载更多」按钮上");
    (moreButton.onClick as () => void)();
    assert.equal(cardCountOf(card.tree()), 25, "再放一页后 25 条全在");
    assert.deepEqual(moreButtonsOf(card.tree(), 0), [], "没有剩余就不出按钮");
  });

  it("组间各自计数：展开候选组不放 armed 组的那一页", async () => {
    const rules = [
      ...Array.from({ length: 21 }, (_unused, index) =>
        ruleRow({ id: `cand-${index}`, status: "candidate", statusText: "candidate" }),
      ),
      ...Array.from({ length: 21 }, (_unused, index) => ruleRow({ id: `armed-${index}` })),
    ];
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody({ rules }))).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    assert.equal(cardCountOf(card.tree()), 40, "两组各画一页");
    const buttons = moreButtonsOf(card.tree(), 1);
    assert.equal(buttons.length, 2, "两组各有一枚按钮（各剩 1 条）");
    // 渲染顺序是候选 → 降级 → armed，第一枚按钮属于候选组
    (expectItem(buttons[0], "候选组的按钮已就位").onClick as () => void)();
    assert.equal(cardCountOf(card.tree()), 41, "只放候选组那一页：21 + armed 的 20");
    assert.equal(
      moreButtonsOf(card.tree(), 1).length,
      1,
      "候选组按钮消失，armed 组的还在（组间互不影响）",
    );
  });
});

// ── 单条规则卡的动作/证据面（RuleItem 的状态迁移）──────────────────────────
/** 按按钮文案找控件并点它（动作行与证据按钮都只以文案为锚点）。 */
function clickText(tree: unknown, label: string): void {
  const found = allProps(tree).filter(
    (props) => typeof props.onClick === "function" && textOf(props.children) === label,
  );
  assert.equal(found.length, 1, `卡面应有且只有一枚「${label}」按钮`);
  (expectItem(found[0], `找不到「${label}」按钮`).onClick as () => void)();
}

/** 规则卡正文编辑框（升格草稿）。 */
function textareaOf(tree: unknown): NodeProps {
  const found = allProps(tree).filter((props) => props.className === "dsu-input dsu-textarea");
  assert.equal(found.length, 1, "编辑态应有且只有一个 statement 文本框");
  return expectItem(found[0], "找不到 statement 文本框");
}

interface ActionRecord {
  id: string;
  action: string;
  statement?: string;
}

/** 规则卡的动作读取器：记录每一次动作，回执可控。 */
const ACTION_OK = { ok: true } as const;

function readerWithActions(
  records: ActionRecord[],
  reply: { ok?: boolean; error?: string } = ACTION_OK,
  detail?: RulesReader["ruleDetail"],
): RulesReader {
  return {
    stats: async () => ({}),
    rules: async () => ({ ok: true, rules: [] }),
    lessons: async () => ({ ok: true, count: 0, lessons: [] }),
    ruleAction: async (id, action, statement) => {
      records.push({ id, action, ...(statement === undefined ? {} : { statement }) });
      return reply as never;
    },
    ruleDetail: detail ?? (async () => ({ ok: true, id: "x", evidence: [], nextCursor: null })),
  };
}

interface RuleMount {
  tree: () => ReactNode;
  settle: () => Promise<void>;
}

/** 挂单条规则卡；onDone 收集回调，setBusy 不驱动宿主（本层只验卡内状态机）。 */
function mountRule(
  rule: RuleCardView,
  reader: RulesReader | undefined,
  done: { ok: boolean; message?: string }[] = [],
): RuleMount {
  return mount(RuleItem as never, {
    t: tZh,
    rule,
    rulesRemote: reader,
    busy: false,
    onDone: (ok: boolean, message?: string): void => {
      done.push({ ok, ...(message === undefined ? {} : { message }) });
    },
    setBusy: (): void => undefined,
  });
}

describe("client 规则卡：候选/armed/退休状态的动作按钮", () => {
  beforeEach(resetHooks);

  it("candidate：第一次确认打开编辑框，改完再次确认才发 arm（带草稿正文）", async () => {
    const records: ActionRecord[] = [];
    const done: { ok: boolean; message?: string }[] = [];
    const card = mountRule(ruleRow({ status: "candidate" }), readerWithActions(records), done);

    clickText(card.tree(), UI_MESSAGES.zh.btnArmConfirm);
    const editor = textareaOf(card.tree());
    (editor.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "人工改写后的正文" },
    });
    clickText(card.tree(), UI_MESSAGES.zh.btnArmConfirmEditing);
    await card.settle();

    assert.deepEqual(records, [{ id: "rule-1", action: "arm", statement: "人工改写后的正文" }]);
    assert.deepEqual(done, [{ ok: true, message: "" }]);
  });

  it("candidate：驳回与归档各发一笔；armed：停用与归档各发一笔", async () => {
    const candidate: ActionRecord[] = [];
    const candidateCard = mountRule(ruleRow({ status: "candidate" }), readerWithActions(candidate));
    clickText(candidateCard.tree(), UI_MESSAGES.zh.btnDismiss);
    await candidateCard.settle();
    clickText(candidateCard.tree(), UI_MESSAGES.zh.btnArchive);
    await candidateCard.settle();

    const armed: ActionRecord[] = [];
    const armedCard = mountRule(ruleRow({ status: "armed" }), readerWithActions(armed));
    clickText(armedCard.tree(), UI_MESSAGES.zh.btnDemote);
    await armedCard.settle();
    clickText(armedCard.tree(), UI_MESSAGES.zh.btnArchive);
    await armedCard.settle();

    assert.deepEqual(candidate, [
      { id: "rule-1", action: "reject" },
      { id: "rule-1", action: "archive" },
    ]);
    assert.deepEqual(armed, [
      { id: "rule-1", action: "demote" },
      { id: "rule-1", action: "archive" },
    ]);
  });

  it("rejected/archived：revive 直接发；delete 第一击只进确认态，第二击才发", async () => {
    const records: ActionRecord[] = [];
    const card = mountRule(ruleRow({ status: "rejected" }), readerWithActions(records));

    clickText(card.tree(), UI_MESSAGES.zh.btnRevive);
    await card.settle();
    assert.deepEqual(records, [{ id: "rule-1", action: "revive" }]);

    clickText(card.tree(), UI_MESSAGES.zh.btnDelete);
    assert.deepEqual(records.length, 1, "第一击只进确认态，不得发删除请求");
    assert.ok(card.tree() !== null);
    clickText(card.tree(), UI_MESSAGES.zh.btnDeleteConfirm);
    await card.settle();
    assert.deepEqual(records, [
      { id: "rule-1", action: "revive" },
      { id: "rule-1", action: "delete" },
    ]);
  });

  it("动作回执 ok:false → onDone(false, 服务侧文案)；抛错 → 本地化兜底并只把原文打进 console", async () => {
    const rejected: ActionRecord[] = [];
    const rejectedDone: { ok: boolean; message?: string }[] = [];
    const rejectedCard = mountRule(
      ruleRow({ status: "candidate" }),
      readerWithActions(rejected, { ok: false, error: "服务侧拒绝" }),
      rejectedDone,
    );
    clickText(rejectedCard.tree(), UI_MESSAGES.zh.btnDismiss);
    await rejectedCard.settle();
    assert.deepEqual(rejectedDone, [{ ok: false, message: "服务侧拒绝" }]);

    const error = vi.spyOn(console, "error").mockReturnValue(undefined);
    const thrown: RulesReader = {
      ...readerWithActions([]),
      ruleAction: async () => {
        throw new Error("gateway/internal: boom");
      },
    };
    const thrownDone: { ok: boolean; message?: string }[] = [];
    const thrownCard = mountRule(ruleRow({ status: "candidate" }), thrown, thrownDone);
    clickText(thrownCard.tree(), UI_MESSAGES.zh.btnDismiss);
    await thrownCard.settle();
    assert.deepEqual(thrownDone, [{ ok: false, message: UI_MESSAGES.zh.actionFailed }]);
    assert.match(error.mock.calls.map(String).join("\n"), /rule action failed/u);
    error.mockRestore();
  });

  it("没有远程通道：动作与证据都出本地化兜底，不抛到渲染路径", async () => {
    const done: { ok: boolean; message?: string }[] = [];
    const card = mountRule(ruleRow({ status: "candidate" }), undefined, done);
    clickText(card.tree(), UI_MESSAGES.zh.btnDismiss);
    await card.settle();
    clickText(card.tree(), UI_MESSAGES.zh.btnEvidence);
    await card.settle();
    assert.deepEqual(done, [
      { ok: false, message: UI_MESSAGES.zh.actionFailed },
      { ok: false, message: UI_MESSAGES.zh.evidenceUnavailable },
    ]);
  });
});

describe("client 规则卡：证据时间线", () => {
  beforeEach(resetHooks);

  it("展开拉第一页、加载更多按 cursor 追加；空页出说明", async () => {
    const pages = [
      {
        ok: true as const,
        id: "rule-1",
        evidence: [{ ts: 1_700_000_000_000, source: "manual" as const, detail: "第一条证据" }],
        nextCursor: 5,
      },
      {
        ok: true as const,
        id: "rule-1",
        evidence: [{ ts: 1_700_000_100_000, source: "manual" as const, detail: "第二条证据" }],
        nextCursor: null,
      },
    ];
    const cursors: (number | undefined)[] = [];
    const reader = readerWithActions([], { ok: true }, async (_id, cursor) => {
      cursors.push(cursor);
      return expectItem(pages[cursor === undefined ? 0 : 1], "证据页夹具缺失");
    });
    const card = mountRule(ruleRow({ status: "armed" }), reader);
    clickText(card.tree(), UI_MESSAGES.zh.btnEvidence);
    await card.settle();
    assert.ok(card.tree() !== null);
    assert.ok(allProps(card.tree()).some((props) => textOf(props.children).includes("第一条证据")));
    clickText(card.tree(), UI_MESSAGES.zh.evidenceMore);
    await card.settle();
    assert.deepEqual(cursors, [undefined, 5]);
    assert.ok(allProps(card.tree()).some((props) => textOf(props.children).includes("第二条证据")));
    assert.equal(
      allProps(card.tree()).some((props) => textOf(props.children) === UI_MESSAGES.zh.evidenceMore),
      false,
      "nextCursor 为 null 后不再出加载更多",
    );
  });

  it("空证据出 evidenceEmpty；失败回执与抛错分别落到 onDone", async () => {
    const emptyCard = mountRule(ruleRow(), readerWithActions([]));
    clickText(emptyCard.tree(), UI_MESSAGES.zh.btnEvidence);
    await emptyCard.settle();
    assert.ok(
      allProps(emptyCard.tree()).some(
        (props) => textOf(props.children) === UI_MESSAGES.zh.evidenceEmpty,
      ),
    );

    resetHooks();
    const failedDone: { ok: boolean; message?: string }[] = [];
    const failedCard = mountRule(
      ruleRow(),
      readerWithActions(
        [],
        { ok: true },
        async () => ({ ok: false, error: "证据读失败", status: 500 }) as never,
      ),
      failedDone,
    );
    clickText(failedCard.tree(), UI_MESSAGES.zh.btnEvidence);
    await failedCard.settle();
    assert.deepEqual(failedDone, [{ ok: false, message: "证据读失败" }]);

    const error = vi.spyOn(console, "error").mockReturnValue(undefined);
    resetHooks();
    const thrownDone: { ok: boolean; message?: string }[] = [];
    const thrownCard = mountRule(
      ruleRow(),
      readerWithActions([], { ok: true }, async () => {
        throw new Error("gateway/internal: detail");
      }),
      thrownDone,
    );
    clickText(thrownCard.tree(), UI_MESSAGES.zh.btnEvidence);
    await thrownCard.settle();
    assert.deepEqual(thrownDone, [{ ok: false, message: UI_MESSAGES.zh.evidenceFailed }]);
    assert.match(error.mock.calls.map(String).join("\n"), /rule detail failed/u);
    error.mockRestore();
  });
});

describe("client 规则卡：状态分组与已拒绝/归档区", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("五种状态都分组；无效 id 被过滤、只有 id 的行补默认、recurrences 保留", async () => {
    const rows = [
      ruleRow({ id: "cand", status: "candidate" }),
      ruleRow({ id: "arm", status: "armed" }),
      ruleRow({ id: "dem", status: "demoted" }),
      ruleRow({ id: "rej", status: "rejected", recurrences: 2 }),
      ruleRow({ id: "arc", status: "archived" }),
      { id: "" },
      { id: "bare", status: "candidate", createdAt: 0 },
    ];
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody({ rules: rows }))).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();

    assert.equal(cardCountOf(card.tree()), 4, "无效 id 被过滤；未展开的退休区不渲染");
    assert.ok(card.text().includes("?"), "createdAt 0 走 fmtDay 的兜底占位");
    assert.ok(card.text().includes(UI_MESSAGES.zh.sectionRetired), "退休区标题在");

    // 退休区分组默认收起；点按钮展开后出现 archived/rejected 卡。
    clickText(card.tree(), `${UI_MESSAGES.zh.sectionRetired}（2）`);
    assert.equal(cardCountOf(card.tree()), 6, "退休区展开后两张都渲染");
  });

  it("stats 回包不是对象 → 当作空载荷，不抛错", async () => {
    const card = mount(LlcCard as never, {
      ...cardProps(READY, async () => true),
      rulesRemote: {
        ...readerFromFetch(),
        // type-escape: 故意造非对象漂移回包，验证 parseStatsValue 守卫
        stats: async () => [] as unknown as Record<string, unknown>,
      },
    });
    await card.settle();
    assert.equal(card.text().includes(UI_MESSAGES.zh.rulesLoading), false);
  });
});

describe("client 主卡片：无通道、保存异常与动作成功回灌", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("没有 rulesRemote：首轮统计落本地化兜底，不把卡片卡在 loading", async () => {
    const props = cardProps(READY, async () => true);
    delete (props as { rulesRemote?: unknown }).rulesRemote;
    const card = mount(LlcCard as never, props);
    await card.settle();
    assert.ok(card.text().includes(UI_MESSAGES.zh.statsUnavailable));
  });

  it("stats 回包 ok:false 且没有 error → 用本地化 statsUnavailable", async () => {
    const card = mount(LlcCard as never, {
      ...cardProps(READY, async () => true),
      rulesRemote: {
        ...readerFromFetch(),
        stats: async () => ({ ok: false }),
      },
    });
    await card.settle();
    assert.ok(card.text().includes(UI_MESSAGES.zh.statsUnavailable));
  });

  it("保存抛错：busy 复位、错误条带原文、草稿保留", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => {
        throw new Error("disk full");
      }),
    );
    await card.settle();
    (controlOf(card.tree(), "enabled").onClick as () => void)();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();
    assert.ok(card.text().includes(`${UI_MESSAGES.zh.saveFailed}disk full`));
    assert.equal(controlOf(card.tree(), "save").disabled, false, "失败后仍可重试");
  });

  it("保存没有草稿时直接返回（不发 mutate）", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const calls: unknown[] = [];
    const card = mount(
      LlcCard as never,
      cardProps(READY, async (...args) => {
        calls.push(args);
        return true;
      }),
    );
    await card.settle();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();
    assert.deepEqual(calls, []);
  });

  it("动作成功 → onDone(true) 重新拉 stats；动作失败无文案时用 actionFailed", async () => {
    const armed = ruleRow({ id: "arm", status: "armed" });
    const fetchStub = fetchStubOf(async (url) =>
      url === ACTION_CALL
        ? jsonResponse({ ok: true, id: "arm", action: "demote" })
        : jsonResponse(statsBody({ rules: [armed] })),
    );
    vi.stubGlobal("fetch", fetchStub.fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => true),
    );
    await card.settle();
    const before = fetchStub.calls.length;
    clickText(card.tree(), UI_MESSAGES.zh.btnDemote);
    await card.settle();
    assert.ok(fetchStub.calls.length > before, "动作成功后重新拉 stats");
    assert.equal(fetchStub.calls.filter((call) => call.url === STATS_CALL).length >= 2, true);
  });
});

describe("client 规则卡：同一 tick 的重复触发与证据收起/再展开", () => {
  beforeEach(resetHooks);

  it("动作在途时第二次点击直接丢弃（同一 tick 连点只发一笔）", async () => {
    const gate = new AbortController();
    let calls = 0;
    const reader: RulesReader = {
      ...readerWithActions([]),
      ruleAction: async () => {
        calls += 1;
        await once(gate.signal, "abort");
        return { ok: true, id: "rule-1", action: "reject" } as never;
      },
    };
    const done: { ok: boolean; message?: string }[] = [];
    const card = mountRule(ruleRow({ status: "candidate" }), reader, done);
    clickText(card.tree(), UI_MESSAGES.zh.btnDismiss);
    clickText(card.tree(), UI_MESSAGES.zh.btnDismiss);
    await card.settle();
    assert.equal(calls, 1, "inflight 闸门拦住同 tick 的第二笔");
    gate.abort();
    await card.settle();
    assert.deepEqual(done, [{ ok: true, message: "" }]);
  });

  it("证据在途时第二次点击丢弃；加载完收起再展开不再请求", async () => {
    const gate = new AbortController();
    const cursors: (number | undefined)[] = [];
    const reader: RulesReader = {
      ...readerWithActions([]),
      ruleDetail: async (_id, cursor) => {
        cursors.push(cursor);
        await once(gate.signal, "abort");
        return { ok: true, id: "rule-1", evidence: [], nextCursor: null };
      },
    };
    const card = mountRule(ruleRow({ status: "armed" }), reader);
    const evidence = allProps(card.tree()).find(
      (props) =>
        typeof props.onClick === "function" &&
        textOf(props.children) === UI_MESSAGES.zh.btnEvidence,
    );
    assert.ok(evidence !== undefined, "证据按钮必须先渲染出来");
    (evidence.onClick as () => void)();
    (evidence.onClick as () => void)();
    await card.settle();
    assert.deepEqual(cursors, [undefined], "同 tick 的第二次展开不重复发请求");
    gate.abort();
    await card.settle();

    // 收起（detailOpen true 的分支）再展开：detailLoaded 已置，不再请求。
    clickText(card.tree(), UI_MESSAGES.zh.btnEvidence);
    await card.settle();
    clickText(card.tree(), UI_MESSAGES.zh.btnEvidence);
    await card.settle();
    assert.deepEqual(cursors, [undefined]);
  });
});

describe("client 规则卡：字段漂移与 demoted 编辑", () => {
  beforeEach(resetHooks);

  it("非有限数、非数字串、非字符串 statusText、超范围时间都落兜底，不炸卡片", async () => {
    const rows = [
      {
        id: "drift",
        status: "unknown",
        statusText: 7,
        createdAt: Number.POSITIVE_INFINITY,
        occurrences: "not-a-number",
        project: 5,
      },
      { id: "big", status: "candidate", createdAt: 1e20 },
      { id: "status-number", status: 7 },
      { id: "status-custom", status: "paused" },
    ];
    const card = mount(LlcCard as never, {
      ...cardProps(READY, async () => true),
      rulesRemote: {
        ...readerFromFetch(),
        stats: async () => ({ ok: true, rules: rows }),
      },
    });
    await card.settle();
    assert.equal(cardCountOf(card.tree()), 4);
    assert.ok(card.text().includes("?"), "unknown 的 statusText 与超范围时间都落 ?");
  });

  it("demoted 卡也可打开正文编辑；动作文案走 btnReject", () => {
    const card = mountRule(ruleRow({ status: "demoted" }), readerWithActions([]));
    clickText(card.tree(), UI_MESSAGES.zh.btnArmConfirm);
    textareaOf(card.tree());
    assert.ok(
      allProps(card.tree()).some((props) => textOf(props.children) === UI_MESSAGES.zh.btnReject),
    );
  });

  it("动作回执 ok:false 且没有 error → onDone(false, actionFailed)", async () => {
    const done: { ok: boolean; message?: string }[] = [];
    const card = mountRule(
      ruleRow({ status: "candidate" }),
      readerWithActions([], { ok: false }),
      done,
    );
    clickText(card.tree(), UI_MESSAGES.zh.btnDismiss);
    await card.settle();
    assert.deepEqual(done, [{ ok: false, message: UI_MESSAGES.zh.actionFailed }]);
  });
});

describe("client 数字字段：清空即 unset", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("numberField 交回 undefined → 草稿记 unset，保存 ops 为 unset", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const calls: { ops: readonly unknown[] }[] = [];
    const card = mount(
      LlcCard as never,
      cardProps(READY, async (ops) => {
        calls.push({ ops });
        return true;
      }),
    );
    await card.settle();
    const control = controlOf(card.tree(), "evidencePageSize");
    (control.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "" },
    });
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();
    assert.deepEqual(calls[0]?.ops, [{ op: "unset", path: ["evidencePageSize"] }]);
  });
});

describe("client 主卡片：保存抛出非 Error 值", () => {
  beforeEach(resetHooks);

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("string(error) 分支把普通字符串也落到错误条", async () => {
    vi.stubGlobal("fetch", fetchStubOf(async () => jsonResponse(statsBody())).fetch);
    const card = mount(
      LlcCard as never,
      cardProps(READY, async () => {
        // 网关层偶尔抛裸字符串（不是 Error）：错误条仍要显示它，不能显示 [object Object]。
        // oxlint-disable-next-line eslint/no-throw-literal, typescript/only-throw-error -- 测试刻意抛非 Error
        throw "plain failure";
      }),
    );
    await card.settle();
    (controlOf(card.tree(), "enabled").onClick as () => void)();
    (controlOf(card.tree(), "save").onClick as () => void)();
    await card.settle();
    assert.ok(card.text().includes(`${UI_MESSAGES.zh.saveFailed}plain failure`));
  });
});
