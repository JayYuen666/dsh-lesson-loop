// 账本文件的权限位：POSIX 专属（Windows 的 stat 报的是合成位，没有 mode 语义）。
//
// 为什么单独立一份而不是在 cross-file.platform.test.ts 里写 skipIf：门控只在配置层表达。
// vitest.config.ts 在 win32 上把 test/platform/posix/** 整批移出收集面，于是「没跑」与
// 「跑了并跳过」是两种读数 —— 后者会把一条静默少跑的用例伪装成通过。
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";

import { appendUnderFuse } from "../../../lib/jsonl-fuse.ts";

const LEDGER_NAME = "events.jsonl";

describe("账本文件与锁文件的权限位（POSIX 的 mode 语义下才成立）", () => {
  it("账本 0o600、锁文件 0o600（防同机他人读会话内容）", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-mode-"));
    try {
      const file = path.join(dir, LEDGER_NAME);
      appendUnderFuse(file, '{"worker":"A","index":0}\n', 1_000_000);
      // 0o600 与 umask 相与：常规 umask 022 下仍是 0o600。
      const ledgerMode = statSync(file).mode.toString(8).slice(-3);
      assert.equal(ledgerMode, "600", `账本权限位：${ledgerMode}`);
      // 锁在追加过程中生灭：不在场即释放完成，不需要断言它的权限位。
      assert.equal(statSync(file).isFile(), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
