// test/platform/posix/env.ts —— 这组用例的前提是「文件有 POSIX 的 mode 语义」。
//
// 平台门控只放在配置层：vitest.config.ts 在 win32 上整组不收集（那里没有 mode 语义，
// 0600 一类的权限位断言根本无从成立）。用例体内因此不再出现 skipIf —— 仓内
// silent-skip 门禁零容忍，「条件不成立就少跑一条」不是可接受的形态。

/**
 * 当前环境能不能跑 test/platform/posix/ 下的权限位用例。
 *
 * 判据只有一条：有没有 POSIX 的 mode 语义。win32 的 stat 报的是合成位，写 0o600 也读不回 0o600，
 * 那一条断言在那边不是「失败」而是「问错了问题」。
 *
 * @returns 能跑为 true；win32 为 false
 */
export function posixModeSuiteAvailable(): boolean {
  return process.platform !== "win32";
}
