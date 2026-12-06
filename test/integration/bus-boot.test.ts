// 真实 Loader 组合测试：判定「quality-gate 的门禁失败上报，到底能不能
// 落到 lesson-loop 的事件流水与规则库」。
//
// 形态照抄 session-rescue/test/integration/loader-boot.test.ts：
// - lesson-loop 的 host 半边由真实的 cordis + cordis-plugin-loader（本包 devDependencies
//   里的那对；写死安装位置的话独立仓 CI 整条红）走 Node 原生 import 载入
//   （源码态 .ts 副本 + 发布态 .js 产物各测一次，见下方 fixture 注释）；
// - 宿主服务 settings 用「真实现 0.2.1-alpha.2 语义」的假件（makeSettingsProvider：describe() 给
//   value/user/revision + provider 层 update() 带 CAS 与 SettingsConflictError + configure()），
//   其余宿主服务（timer/webServer/commands/…）一律缺席——它们都是 lesson-loop 的可选读，
//   缺失只让对应 effect 走 noDisposer，不影响 report 这条主链。
//   ⚠ 开关（enabled/reportEnabled/…）不再经这份假件：0.2.1-alpha.2 移除了 settings.register，
//   插件读的是 cordis 按条目 Config 解析出来的 volatile 引用，所以翻开关走
//   `entry.update({ config })`（见 setEntryConfig），正是真宿主设置卡写口的下游一步。
// 保持「非产品服务全 mock、插件本体全真实」的 dsh 测试纪律。
//
// 装载对象是 host 的**逐字节副本**（连同 ./lib 相对依赖一起放进 .tmp/pkg/）：同一份文件若既被
// vitest 变换载入（host.test.ts 里 import ../host.ts）、又被 cordis loader 走 Node 原生 import
// 载入，v8 会把两份实例的覆盖记录按偏移合并，真实命中被冲成 0（host.ts 与它 import 的 lib/*.ts
// 全部受影响），四阈值 100 下恒红。副本落在 .tmp/（不在 coverage.include，也只在测试期间存在），
// 故 lint/fmt/tsc 都看不见它。
//
// 发布态产物用 buildHost()（build-host.mjs 导出的纯函数）在内存里现建，不读磁盘上那份 gitignored
// host.js：真装机跑的是 publishConfig.exports 指向的产物（依赖被内联/残留 ./x.ts/默认导出丢失等
// 构建回归，源码态测试盖不住），这条链路正是「沙箱里没写到磁盘」那类故障在生产形态下最容易暴露的一环。

import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as flushAsync } from "node:timers/promises";

import { buildHost } from "../../build-host.mjs";
import { LESSON_DB_FILE, LessonDb } from "../../lib/lesson-db.ts";
import type { LessonRecord, RuleCard } from "../../lib/lesson-store.ts";
import { makeSettingsProvider } from "../rules-fake.ts";
import type { SettingsProviderFake } from "../rules-fake.ts";
import { migrateFixtureDb } from "../db-fixture.ts";

const CORDIS_ENTRY = createRequire(import.meta.url).resolve("@deepseek-ai/cordis");
const LOADER_ENTRY = createRequire(import.meta.url).resolve("@deepseek-ai/cordis-plugin-loader");
const PKG_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HOST_TS = path.join(PKG_ROOT, "host.ts");

/** 测试侧打开过的连接：afterEach 必须先 close 再删临时目录（Windows 上打开的文件删不掉）。 */
const testDbs: LessonDb[] = [];

/** 关闭本用例打开的全部测试侧连接；close 幂等。 */
function closeTestDbs(): void {
  for (const db of testDbs.splice(0)) {
    db.close();
  }
}

const FIXTURE_DIR = path.join(PKG_ROOT, ".tmp");
const FIXTURE_PKG = path.join(FIXTURE_DIR, "pkg");
const FIXTURE_HOST = path.join(FIXTURE_PKG, "host.ts");
const FIXTURE_HOST_JS = path.join(FIXTURE_PKG, "host.js");
/** 舱壁用例的兄弟条目夹具：一枚只 provide 服务的插件，故意写成 .js（免走类型剥离那条路）。 */
const FIXTURE_SIBLING = path.join(FIXTURE_PKG, "sibling.js");

/** 设置命名空间 = 条目 id = host.ts 的 PLUGIN_NAME（0.2.1-alpha.2：注册是隐式的）。 */
const SWITCH_NS = "lesson-loop";
/** 库文件位置：dshPath("data", "lesson-loop", LESSON_DB_FILE)。 */
const DB_REL = path.join("data", SWITCH_NS, LESSON_DB_FILE);

// quality-gate 上报的形状三件套（本文件自己照抄它的字段构造，见 gateFailurePayload 注记）：
// 建载荷与读回事件流水/条目段两头都用这几枚，都是测试侧字面量，不指生产常量。
/** 上报来源（quality-gate 的生产者名）。 */
const SOURCE_QUALITY_GATE = "quality-gate";
/** `problem.kind === "code-failure"` 映射到的教训分类。 */
const CATEGORY_GATE_FAILURE = "gate-failure";
/** `gate.command.join(" ")` 的展开式：事件流水里存的原始签名。 */
const SIGNATURE_GATE_COMMAND = "pnpm check";

// 动态导入 .mjs/.js 对 TS 为 any，先收窄到用到的最小类型再取成员（避免 no-unsafe-*）。
const CordisMod = (await import(CORDIS_ENTRY)) as { Context: unknown };
const LoaderMod = (await import(LOADER_ENTRY)) as { default: unknown };

/** 本测试用到的极简根 ctx 面（vendor/cordis reflect：get/provide/effect/on 都 mixin 进每层 ctx）。 */
interface TestEntry {
  id: string;
  fiber: unknown;
  /** loader 的条目写口：真宿主里设置卡的 mutate 经 configEditor.edit 最终落到这里。 */
  update: (options: Record<string, unknown>) => Promise<void>;
}

interface TestCtx {
  plugin: (plugin: unknown) => Promise<unknown>;
  get: (name: string) => unknown;
  loader: {
    create: (options: { id: string; name: string; config?: unknown }) => Promise<string>;
    await: () => Promise<void>;
    entries: () => Iterable<TestEntry>;
  };
  fiber?: { dispose: () => Promise<void> };
}

const CordisContext = CordisMod.Context as new () => TestCtx;
const Loader: unknown = LoaderMod.default;

/** lesson-loop 服务 report 面的最小投影（只断言用到的字段）。 */
interface ReportReceiptView {
  ok: boolean;
  reason?: string;
  ready?: boolean;
}
interface BusService {
  report: (input: BusReportInput) => Promise<ReportReceiptView>;
}
/** report 入参形状（对齐 host.ts 的 service.report 契约）。 */
interface BusReportInput {
  source: string;
  category: string;
  cwd?: string;
  sessionId?: string;
  turn?: number;
  signature: string;
  detail: string;
  evidence?: Record<string, unknown>;
}

interface Mount {
  ctx: TestCtx;
  provider: SettingsProviderFake;
  dbPath: string;
}

/** cordis 的 `FiberState` 是 `const enum`（运行时擦除），只能按发布 d.ts 的数值比对。 */
const ST = { ACTIVE: 2, FAILED: 3 } as const;

/** 舱壁用例的兄弟条目：只 provide 一枚服务，用来核对失败不外溢。 */
const SIBLING_ID = "bulkhead-sibling";

/**
 * 条目缺席时回 NaN，让断言报"条目没就位"而不是静默通过。
 *
 * @param entry - loader 条目
 * @returns FiberState 数值
 */
function stateOf(entry: TestEntry | undefined): number {
  return (entry?.fiber as { state?: number } | undefined)?.state ?? Number.NaN;
}

/** 按 id 取 loader 条目。 */
function entryOf(ctx: TestCtx, id: string): TestEntry | undefined {
  return [...ctx.loader.entries()].find((item) => item.id === id);
}

/**
 * 照抄 quality-gate/host.ts 的 reportProblemToBus 字段构造上报载荷：
 * category 由 problem.kind 决定、signature = gate.command.join(" ")、evidence = {root, command, kind}。
 * 这里是「同一形状」而不是复用它的代码——被测边界是 lesson-loop 总线，quality-gate 的注入分支不在本测试内。
 */
function gateFailurePayload(turn: number): BusReportInput {
  const gate = { root: "/repo", command: ["pnpm", "check"] };
  const problem = {
    kind: "code-failure",
    text: "exit=1\nsrc/index.ts(3,1): error TS2322: Type 'string' is not assignable to 'number'",
  };
  return {
    source: SOURCE_QUALITY_GATE,
    category: problem.kind === "code-failure" ? CATEGORY_GATE_FAILURE : "gate-not-run",
    cwd: gate.root,
    sessionId: "session-gate-1",
    turn,
    signature: gate.command.join(" "),
    detail: problem.text,
    evidence: { root: gate.root, command: gate.command, kind: problem.kind },
  };
}

/**
 * 挂载一份真实 Loader 组合的会话。settings 用真实现 0.2.1-alpha.2 语义的假件（describe 给
 * value/user/revision + update 带 CAS + configure 收页面策略）；DSH_HOME 由调用方指向临时
 * 目录，让 cacheFile 落在临时 cache 下。
 * hostEntry 决定装载哪一份 host（默认源码态副本；发布态产物见对应用例）。
 * options.config 是条目行的**初始** config；options.sibling 先挂一枚只 provide 服务的兄弟条目。
 */
async function mount(
  hostEntry: string = FIXTURE_HOST,
  options: { config?: Record<string, unknown>; sibling?: boolean } = {},
): Promise<Mount> {
  const provider = makeSettingsProvider();
  const settings = {
    ...provider,
    // 页面策略登记（本包自带卡片，声明别让宿主再生成自动页）。
    configure: () => () => {
      // 测试假件：策略登记无收尾资源
    },
  };
  const dependencies = {
    name: "lesson-loop-test-deps",
    apply(ctx: { provide: (name: string, value: unknown) => void }) {
      ctx.provide("settings", settings);
    },
  };

  const ctx = new CordisContext();
  await ctx.plugin(dependencies);
  await ctx.plugin(Loader);
  if (options.sibling === true) {
    await ctx.loader.create({ id: SIBLING_ID, name: pathToFileURL(FIXTURE_SIBLING).href });
  }
  const entryOptions: { id: string; name: string; config?: unknown } = {
    id: SWITCH_NS,
    // Loader 直接把 name 交给 `import()`：Windows 盘符会被当成 URL scheme，必须转成 file URL。
    name: pathToFileURL(hostEntry).href,
  };
  if (options.config !== undefined) {
    entryOptions.config = options.config;
  }
  await ctx.loader.create(entryOptions);
  // 舱壁用例里本包那条 fiber 预期 FAILED，整桌 await 会把它的错抛回来；装载是否健康由
  // 各用例自己按 fiber 状态与服务可见性断言。
  await ctx.loader.await().catch(() => null);
  // 装载期一次性迁移是 apply 里 `void (async …)()` 的 fire-and-forget 纯微任务链（见 host.ts）。
  // 空规则库上它本就是 no-op（write:false 不写不推进 revision），但一个宏任务边界即把它彻底排干，
  // 保证首条 report 的 commit 不与迁移交错——断言因此只反映 report 自身的效果。
  await flushAsync(0);
  return {
    ctx,
    provider,
    dbPath: path.join(process.env["DSH_HOME"] ?? "", DB_REL),
  };
}

/**
 * 翻开关 = 改条目行的 config（0.2.1-alpha.2：设置卡的 mutate 经 configEditor.edit 走的正是这一步）。
 * 装的这份 loader（1.0.3）在 config 变化时重挂载条目，所以调用方之后要重新 ctx.get 取服务。
 */
async function setEntryConfig(inst: Mount, config: Record<string, unknown>): Promise<void> {
  const entry = [...inst.ctx.loader.entries()].find((item) => item.id === SWITCH_NS);

  expect(entry, "lesson-loop 条目须已在 loader 就位（翻开关要走条目写口）").toBeDefined();

  await entry?.update({ config });
  await flushAsync(0);
}

/** 只读打开同一个库文件：落盘判定的读口（插件写进去的字节，测试侧另一连接读回来）。 */
function openDb(): LessonDb {
  const db = LessonDb.open({ path: path.join(process.env["DSH_HOME"] ?? "", DB_REL) });
  if (db === null) {
    throw new Error("lesson-loop.db 打不开：本用例要求库已落盘");
  }
  testDbs.push(db);
  return db;
}

/** 读教训流水（库里的 lessons 表），按写入序。 */
function loadLessons(): LessonRecord[] {
  return openDb().readLessons();
}

/** 读规则卡（库里的 rules 表；坏行会退 usable:false，这里按可用性断言）。 */
function persistedRuleCards(): readonly RuleCard[] {
  const read = openDb().rules.load();

  expect(read.usable, "库里的规则行必须读得懂").toBe(true);

  return read.cards;
}

describe("真实 Loader 装载 lesson-loop host：quality-gate门禁失败上报的写到磁盘判定", () => {
  let live: TestCtx | undefined;
  let scratch: string;
  let origDshHome: string | undefined;

  // 夹具的建/拆：本文件只有这一个顶层 describe，故放在它体内即覆盖全部用例，
  // 时序与原先的顶层注册一致（模块求值 → beforeAll → 用例 → afterAll）。
  beforeAll(async () => {
    await mkdir(path.join(FIXTURE_PKG, "lib"), { recursive: true });
    await cp(HOST_TS, FIXTURE_HOST);
    await cp(path.join(PKG_ROOT, "lib"), path.join(FIXTURE_PKG, "lib"), { recursive: true });
    await writeFile(FIXTURE_HOST_JS, await buildHost(), "utf8");
    await writeFile(
      FIXTURE_SIBLING,
      'export default {\n  name: "bulkhead-sibling",\n  apply(ctx) {\n    ctx.provide("siblingProbe", { ping: () => "pong" });\n  },\n};\n',
      "utf8",
    );
  });

  beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "lesson-bus-"));
    origDshHome = process.env["DSH_HOME"];
    // DSH_HOME 指到临时目录：cacheFile 现读 process.env（dshHomePath 每次调用解析，不缓存），
    // 故每个用例各自一份干净的 cache，负向用例能证明「真的没落任何文件」。
    process.env["DSH_HOME"] = scratch;
    // 运行期只校验不建表：宿主可能在任何用例里开库，夹具先跑一次显式迁移。
    migrateFixtureDb(path.join(scratch, DB_REL));
  });

  afterEach(async () => {
    await live?.fiber?.dispose();
    live = undefined;
    closeTestDbs();
    if (origDshHome === undefined) {
      delete process.env["DSH_HOME"];
    } else {
      process.env["DSH_HOME"] = origDshHome;
    }
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  afterAll(async () => {
    // 只清自己那份：FIXTURE_DIR 是整棵 .tmp，别的集成测试（host-contract）在同目录下有自己的
    // 夹具，vitest 默认并行跑文件，删整棵树会把正在装载的夹具抽走。
    await rm(FIXTURE_PKG, { recursive: true, force: true });
  });

  it(
    "源码态副本：服务可见 + 门禁失败落 events.jsonl + 达 promoteThreshold 写入规则卡",
    { timeout: 30_000 },
    async () => {
      const inst = await mount();
      live = inst.ctx;

      // 装载证明：条目确实经 Loader 激活（fiber 就位，apply 未抛）。
      const entry = [...inst.ctx.loader.entries()].find((item) => item.id === SWITCH_NS);

      expect(entry?.fiber, "lesson-loop 条目须经真实 Loader 激活").toBeDefined();

      // 断言②：服务确实可见——这正是沙箱里没证据的那个点。
      const raw = inst.ctx.get("lessonLoop");

      expect(raw, "真实 Loader 下 ctx.get('lessonLoop') 必须非 undefined").toBeDefined();

      const bus = raw as BusService;

      // 断言①：单条上报落事件流水，逐字段对（source/category/signature）。
      const first = await bus.report(gateFailurePayload(7));

      expect(first.ok, "单次上报回执 ok:true").toBe(true);
      expect(existsSync(inst.dbPath), "data/lesson-loop/lesson-loop.db 应落盘").toBe(true);

      const rows = loadLessons();
      const hit = rows.find((row) => row.source === SOURCE_QUALITY_GATE);

      expect(hit, "库里应含这条上报").toBeDefined();
      expect(hit?.category).toBe(CATEGORY_GATE_FAILURE);
      expect(hit?.signature, "流水存的是 reportProblemToBus 的原始签名").toBe(
        SIGNATURE_GATE_COMMAND,
      );
      expect(hit?.sessionId).toBe("session-gate-1");
      expect(hit?.turn).toBe(7);
      expect(hit?.detail).toContain("TS2322");
      expect(hit?.project).toBeTypeOf("string");

      // 断言③：反复上报达 promoteThreshold（默认 3）→ 规则卡写进库的 rules 表，回执 ok:true。
      const second = await bus.report(gateFailurePayload(8));

      expect(second.ok).toBe(true);
      expect(second.ready, "occurrences=2 < 3 → 未达阈值，不催审").not.toBe(true);

      const third = await bus.report(gateFailurePayload(9));

      expect(third.ok, "第三次上报回执 ok:true").toBe(true);
      expect(third.ready, "occurrences=3 达阈值 → 候选卡 ready").toBe(true);

      const card = persistedRuleCards().find(
        (item) =>
          item.signature === SIGNATURE_GATE_COMMAND && item.category === CATEGORY_GATE_FAILURE,
      );

      expect(card, "库里应真的写进了这张候选卡").toBeDefined();
      expect(card?.status).toBe("candidate");
      expect(card?.occurrences).toBe(3);
      expect(loadLessons().filter((row) => row.source === SOURCE_QUALITY_GATE)).toHaveLength(3);
    },
  );

  it(
    "发布态产物 host.js：同一链路同样写到磁盘（装机真跑的就是这一份）",
    { timeout: 30_000 },
    async () => {
      const inst = await mount(FIXTURE_HOST_JS);
      live = inst.ctx;

      const entry = [...inst.ctx.loader.entries()].find((item) => item.id === SWITCH_NS);

      expect(entry?.fiber, "发布产物 lesson-loop 条目须经真实 Loader 激活").toBeDefined();

      const raw = inst.ctx.get("lessonLoop");

      expect(raw, "发布产物同样 provide 出 lessonLoop 服务").toBeDefined();

      const bus = raw as BusService;

      // 顺序上报三次（CAS 写本质是"一次写一等"，不能并发——与源码态用例同一理由）。
      const first = await bus.report(gateFailurePayload(1));
      const second = await bus.report(gateFailurePayload(2));
      const third = await bus.report(gateFailurePayload(3));

      expect(first.ok && second.ok && third.ok, "三次上报回执均 ok:true").toBe(true);
      expect(third.ready, "occurrences=3 达阈值 → ready").toBe(true);
      expect(existsSync(inst.dbPath)).toBe(true);
      expect(loadLessons().filter((row) => row.source === SOURCE_QUALITY_GATE)).toHaveLength(3);

      const card = persistedRuleCards().find((item) => item.signature === SIGNATURE_GATE_COMMAND);

      expect(card, "发布产物同样把卡片写进库").toBeDefined();
      expect(card?.occurrences).toBe(3);
    },
  );

  it(
    "反向用例：reportEnabled=false → 回执 disabled 且不落任何文件（总线自己关着的正常态）",
    { timeout: 30_000 },
    async () => {
      const inst = await mount();
      live = inst.ctx;
      const bus = inst.ctx.get("lessonLoop") as BusService;

      expect(bus, "总线关着前服务仍是可见的（区别‘服务缺位’与‘服务自关’）").toBeDefined();

      // 开关只能来自条目行的 config（0.2.1-alpha.2 里插件侧无 settings.register）；经条目写口翻它
      // = 真宿主里设置卡 mutate 的下游那一步。
      const fiberBefore = entryOf(inst.ctx, SWITCH_NS)?.fiber;
      await setEntryConfig(inst, { reportEnabled: false });
      const after = inst.ctx.get("lessonLoop") as BusService;
      const receipt = await after.report(gateFailurePayload(1));

      expect(receipt).toStrictEqual({ ok: false, reason: "disabled" });
      expect(loadLessons(), "关闭态不许写入教训流水").toStrictEqual([]);

      // 全为 volatile 的 config 变化走 loader 的 `_commitVolatile` 就地提交，不重挂载条目。
      // 改回重挂载的话这两条会红，而卡片"写完立刻生效"就换成了另一套取值规则。
      expect(entryOf(inst.ctx, SWITCH_NS)?.fiber, "volatile-only 不许重挂载条目").toBe(fiberBefore);
      expect(inst.ctx.get("lessonLoop"), "同一 fiber ⇒ 旧句柄就是新句柄").toBe(bus);
      await expect(
        bus.report(gateFailurePayload(2)),
        "就地提交后拿翻转前的句柄必须读到新值",
      ).resolves.toStrictEqual({ ok: false, reason: "disabled" });
    },
  );

  // ── 舱壁隔离：本包 provide 的是兄弟插件依赖的服务，装载失败不许外溢 ──────────────

  it(
    "舱壁：本包条目 config 非法只杀自己那条 fiber，兄弟条目与服务照旧",
    { timeout: 30_000 },
    async () => {
      // decayIntervalMs 的官方约束是 natural().min(1000)，500 在 resolveConfig 阶段就被拒。
      const inst = await mount(FIXTURE_HOST, {
        config: { decayIntervalMs: 500 },
        sibling: true,
      });
      live = inst.ctx;

      expect(stateOf(entryOf(inst.ctx, SWITCH_NS)), "本包条目须停在 FAILED").toBe(ST.FAILED);
      expect(inst.ctx.get("lessonLoop"), "FAILED 的条目不许已经 provide 总线").toBeUndefined();
      expect(
        existsSync(path.join(process.env["DSH_HOME"] ?? "", "cache", SWITCH_NS)),
        "装载失败不许创建 cache/lesson-loop",
      ).toBe(false);
      expect(stateOf(entryOf(inst.ctx, SIBLING_ID)), "兄弟条目不许被带下水").toBe(ST.ACTIVE);

      const probe = inst.ctx.get("siblingProbe") as { ping: () => string } | undefined;

      expect(probe?.ping()).toBe("pong");
    },
  );

  it(
    "反向对照：同一组合喂合法 config 时两条 fiber 都 ACTIVE（上一条的 FAILED 不是夹具坏了）",
    { timeout: 30_000 },
    async () => {
      const inst = await mount(FIXTURE_HOST, {
        config: { decayIntervalMs: 60_000 },
        sibling: true,
      });
      live = inst.ctx;

      expect(stateOf(entryOf(inst.ctx, SWITCH_NS))).toBe(ST.ACTIVE);
      expect(stateOf(entryOf(inst.ctx, SIBLING_ID))).toBe(ST.ACTIVE);
      expect(inst.ctx.get("lessonLoop")).toBeDefined();
      expect(inst.ctx.get("siblingProbe")).toBeDefined();
    },
  );
});
