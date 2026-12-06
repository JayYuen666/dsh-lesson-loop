import { definePackageConfig } from "@jayyuen66/dsh-plugin-shared/config/vitest.base";
import { posixModeSuiteAvailable } from "./test/platform/posix/env.ts";

// 平台门控只在配置层表达：win32 的 stat 没有 mode 语义，test/platform/posix/** 下那些
// 「0600 / 权限位」断言在那边不是失败而是问错了问题。整批文件移出收集面之后，「没跑」与
// 「跑了并跳过」是两种读数——用例体内不再出现 skipIf（仓内 silent-skip 门禁零容忍）。
const excludedTestFiles: string[] = [];
if (!posixModeSuiteAvailable()) {
  excludedTestFiles.push("test/platform/posix/**");
}

// 公共配置（test.include / environment / testTimeout / provider / exclude / reporter /
// reportsDirectory / 覆盖率目标集与运行标记）在 shared/config/vitest.base.ts 唯一来源；这里只留本包差异。
//
// `coverageInclude` 只是强调项：shared 会把**仓内全部非测试 TS**追加进目标集
// （`**/*.{ts,tsx,mts,cts}` 减去目录/配置/生成物/测试/声明），`coverage` 门再按目标集逐文件
// 要求四项 100%。src 因此全部在统计面内，新增源文件没有“默认不统计”的退路。
export default definePackageConfig({
  coverageInclude: ["host.ts", "lib/**/*.ts", "src/ui-messages.ts"],
  test: {
    ...(excludedTestFiles.length === 0 ? {} : { exclude: excludedTestFiles }),
    setupFiles: ["test/setup-logs.ts"],
    // registry 版 shared 的 dist/card-ui.js 在单仓安装态会被 vitest 当成外部依赖，
    // 它内部的 require("react") 绕过 vi.mock("react")；测试架因此拿到真实 React 的
    // hook 并报 "Cannot read properties of null (reading 'useId')"。内联后 mock 才生效。
    server: { deps: { inline: [/@jayyuen66\/dsh-plugin-shared/u] } },
  },
});
