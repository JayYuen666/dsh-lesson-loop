// 存量桶兼容锚点：POSIX 专属。
//
// 「绝对已规范路径 ⇒ 桶键不迁移」这条判据只在 `path.sep === "/"` 时有意义 —— Windows 上
// 同一字面量的规范化结果带盘符，键本来就不同，那一格不是失败而是问错了问题。门控放在
// vitest.config.ts 的收集面上（win32 整批排除 test/platform/posix/**），用例体内不写 skipIf。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";

import { deriveProject } from "../../../lib/lesson-store.ts";

describe("deriveProject 的存量桶兼容锚点", () => {
  it("绝对已规范路径键不迁移", () => {
    assert.equal(deriveProject("/Users/dev/proj"), "proj-75ff31d9");
  });
});
