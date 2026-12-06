// test/host-freshness.ts —— host 侧产物一致性指纹门禁（多包共用，复制式分发，同 client-freshness.ts）。
// 本包副本形态：只提供**证据**（磁盘 host 产物 vs 当期内存构建产物 + 包名与包根），用例注册留在
// test/build-host.test.ts 的 describe 里。共享夹具一旦自行 it()，它就变成用例文件，
// vitest 的结构类规则（require-hook / consistent-test-it / valid-title）全部落到夹具上。
//
// 背景：host.ts / lib/*.ts 改后忘跑 node build-host.mjs，dsh 载入的仍是旧 host.js。client 侧
// 早就有这道门（test/client-freshness.ts），host 侧此前一份门禁都没有，于是真实漏过一次：
// danger-guard/host.js 的生成时间早于 host.ts 的下一次改动——产物已过期，而没有任何门会报出来。
// settings.js 由同一份 builder 的另一条导出产出，同样没人看管，所以它进的是同一道门。
// mtime 断言在 git clone / touch 下不稳定，故用**内容指纹**：内存构建（build-host.mjs 的纯函数
// 导出，不写到磁盘）vs 磁盘产物逐字节比对。源任何变更未重建 → 字节必差 → 红。
//
// 用法（各包 test/build-host.test.ts 的指纹用例里）：
//   const evidence = await hostFreshnessEvidence(import.meta.url)
//   —— 自动定位 ../host.js 与 ../build-host.mjs 的 buildHost()。第二个参数指名「另一条导出 +
//   另一个产物文件」：danger-guard 的设置半走 builder: buildSettings、artifact: settings.js，
//   两个产物各自比字节。导出名不在门禁这侧统一，因为改 builder 的导出名单比写清选项代价大。
//
// 形态自适应：构建函数返回字符串 → 单文件逐字节；返回「写到磁盘路径 → 正文」的 Map（shared 的多
// 入口 dist 产物，它压根不产 host.js，门禁不替它硬造一个）→ 两侧都折成按路径排序的
// 「相对路径 + 正文摘要」清单再比。摘要只当字节身份（同摘要即同字节），换来红时是十来行、
// 每行点名一个产物的 diff，而不是几十 KB 正文并排。
//
// 注意：构建函数必须是确定性构建（同输入同输出）。各包的 build-host.mjs 实测同一进程内双跑
// 逐字节一致（rolldown 的 [hash] 是内容哈希，不含时间戳/随机数），逐字节相等成立；若未来构建
// 引入非确定性，改为规范哈希比较并在 build-host.mjs 里输出 canonical 形态。

import { createHash } from "node:crypto";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** build-host.mjs 的导出返回形状：单文件正文，或「写到磁盘绝对路径 → 正文」的产物清单。 */
type BuiltArtifacts = string | Map<string, string>;

/** 指纹门禁的两份产物 + 包名与包根（消息里标身份与修复命令，两侧同源）。 */
export interface HostFreshnessEvidence {
  readonly pkgName: string;
  readonly pkgDir: string;
  readonly onDisk: string;
  readonly built: string;
}

/** 门禁认哪条导出、比哪个产物（缺省 buildHost() 与包根 host.js）。 */
export interface HostFreshnessOptions {
  /** build-host.mjs 里的具名导出（danger-guard 的设置半是 buildSettings）。 */
  readonly builder?: string;
  /** 包根下的产物文件（danger-guard 的设置半是 settings.js）。 */
  readonly artifact?: string;
}

const DEFAULT_BUILDER = "buildHost";
const DEFAULT_ARTIFACT = "host.js";

/** 磁盘上没有这份产物时的占位正文：让门禁红在比对里，而不是红在 ENOENT 的栈里。 */
const ABSENT = "[产物缺失：运行 node build-host.mjs]";

/**
 * 读一份文本产物；不存在时交回缺失占位。
 * @param file - 绝对路径
 * @returns 正文，或 ABSENT
 */
function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return ABSENT;
    }
    // 权限/目录/断链一类不是"产物缺失"：包装成带路径的可读错误，别让原始异常冒进用例。
    throw new Error(
      `读取产物失败：${file}（${String(error instanceof Error ? error.message : error)}）`,
      {
        cause: error,
      },
    );
  }
}

/**
 * 一份正文的字节身份。
 * @param text - 产物正文
 * @returns sha256 十六进制
 */
function digestOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * 取包名：正则从 package.json 抠，不为此把整张依赖表拉进类型解析（与 client 侧夹具的取法相同）。
 * @param pkgDir - 包根绝对路径
 * @returns package.json 的 name，抠不到时为 unknown
 */
function packageNameOf(pkgDir: string): string {
  try {
    const parsed: unknown = JSON.parse(readText(path.resolve(pkgDir, "package.json")));
    const name =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)["name"]
        : undefined;
    return typeof name === "string" ? name : "unknown";
  } catch {
    // package.json 缺失/损坏按 unknown 标身份：失败的比对行里仍带得有路径可追。
    return "unknown";
  }
}

/**
 * 多产物形态：把清单折成按路径排序的「相对路径 + 正文摘要」文本，两侧共用同一排序。
 * @param pkgDir - 包根绝对路径（相对化是为了清单不绑定装机位置）
 * @param files - 构建函数交回的「写到磁盘绝对路径 → 正文」
 * @param fromDisk - true 时逐个读盘算摘要（缺文件即摘要不同，行里已点名是哪个产物）
 * @returns 可与另一种取法（内存构建 / 读盘）逐字节相等的清单文本
 */
function manifestOf(pkgDir: string, files: Map<string, string>, fromDisk: boolean): string {
  const rows: string[] = [];
  for (const [file, code] of [...files.entries()].toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const identity = fromDisk ? digestOf(readText(file)) : digestOf(code);
    rows.push(`${path.relative(pkgDir, file)}\t${identity}`);
  }
  return `${rows.join("\n")}\n`;
}

/**
 * 取指纹门禁证据：磁盘 host 产物与当期内存构建产物（构建只在内存里跑，不写到磁盘）。
 * @param testFileUrl - 调用方用例文件的 import.meta.url
 * @param options - 指认 builder / artifact（缺省 buildHost() vs 包根 host.js）
 * @returns 两份产物文本 + 包名与包根
 */
export async function hostFreshnessEvidence(
  testFileUrl: string,
  options: HostFreshnessOptions = {},
): Promise<HostFreshnessEvidence> {
  const testDir = path.dirname(fileURLToPath(testFileUrl));
  const pkgDir = path.resolve(testDir, "..");
  const builder = options.builder ?? DEFAULT_BUILDER;
  const artifact = options.artifact ?? DEFAULT_ARTIFACT;
  const pkgName = packageNameOf(pkgDir);
  // 动态导入 .mjs 对 TS 为 any，先收窄到调用处再 await（避免 no-unsafe-*）。
  // type-escape: 动态 import 的 .mjs 对 TS 是 any，先收成可索引形状再 await，否则类型感知 lint 报 no-unsafe-*
  const mod = (await import(
    pathToFileURL(path.resolve(pkgDir, "build-host.mjs")).href
  )) as unknown as Record<string, (() => Promise<BuiltArtifacts>) | undefined>;
  const build = mod[builder];
  if (typeof build !== "function") {
    throw new TypeError(
      `[${pkgName}] build-host.mjs 没有可调用导出 ${builder}：门禁的 builder 选项必须指它真实导出的名字。`,
    );
  }
  const built = await build();
  if (typeof built === "string") {
    return { pkgName, pkgDir, onDisk: readText(path.resolve(pkgDir, artifact)), built };
  }
  if (!(built instanceof Map)) {
    // 既非字符串也非 Map：builder 契约不符（误导出了 rolldown 的 Output[] 一类）——
    // 报"哪一枚 builder 违反了契约"，别让它在 manifestOf 里以
    // "files.entries is not a function" 的堆栈收场。
    throw new TypeError(
      `[${pkgName}] build-host.mjs 的 ${builder}() 必须返回字符串或 Map<写到磁盘路径, 正文>，实际是 ${Object.prototype.toString.call(built)}`,
    );
  }
  if (options.artifact !== undefined) {
    // Map 分支按清单逐项对账，单文件 artifact 位对它无意义：配置写错了要当场点破，
    // 别让选项被静默丢弃（看似在验 artifact，实际根本没读到它）。
    throw new TypeError(
      `[${pkgName}] build-host.mjs 的 ${builder}() 交回多产物清单时，artifact 选项（${artifact}）没有意义——删掉它`,
    );
  }
  return {
    pkgName,
    pkgDir,
    onDisk: manifestOf(pkgDir, built, true),
    built: manifestOf(pkgDir, built, false),
  };
}
