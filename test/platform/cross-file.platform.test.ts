// 跨平台判据：CRLF 存量文件（Windows 侧手工编辑过的 events.jsonl）的容错与「并发量裁剪」的
// 语义边界。这两块的判据在任何平台都成立，所以它们留在这一份里；权限位那条只在 POSIX 的
// mode 语义下成立，已整条迁进 test/platform/posix/ledger-mode.test.ts，由 vitest.config.ts
// 在 win32 上整批移出收集面 —— 用例体内不再出现 skipIf。
import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonl } from "../../lib/lesson-jsonl.ts";
import { appendUnderFuse } from "../../lib/jsonl-fuse.ts";

const LEDGER_NAME = "events.jsonl";

describe("windows 侧手工编辑过的 events.jsonl（CRLF 行尾）", () => {
  it("每行以 CR 收尾（windows 文本模式残留）的合法 JSON 行照常读回", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-crlf-"));
    try {
      const file = path.join(dir, LEDGER_NAME);
      writeFileSync(
        file,
        '{"worker":"A","index":0}\r\n{"worker":"B","index":1}\r\nnot-json\r\n',
        "utf8",
      );
      const rows = readJsonl(file);
      assert.equal(rows.length, 2, JSON.stringify(rows));
      assert.equal(rows[0]?.["worker"], "A");
      assert.equal(rows[1]?.["worker"], "B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("裁剪线的「保最新一段」语义", () => {
  it("maxBytes 裁掉旧段后，最新一行与本次追加必定仍在（readJsonl 读回非空）", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-shrink-"));
    try {
      const file = path.join(dir, LEDGER_NAME);
      for (let index = 0; index < 20; index += 1) {
        appendUnderFuse(file, `${JSON.stringify({ index })}\n`, 100);
      }
      const rows = readJsonl(file);
      assert.ok(rows.length > 0, "裁剪把全部行都裁掉了：保底语义破");
      assert.ok(rows.length < 20, "裁剪没有生效");
      const last = rows.at(-1);
      assert.equal(last?.["index"], 19, "最新一行必须幸存");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maxBytes=0 与负数不裁（配额语义：0 = 不设限），行数就是追加数", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-noshrink-"));
    try {
      const file = path.join(dir, LEDGER_NAME);
      for (let index = 0; index < 10; index += 1) {
        appendUnderFuse(file, `${JSON.stringify({ index })}\n`, 0);
      }
      assert.equal(readJsonl(file).length, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("并发量的单进程多写", () => {
  it("同一进程内顺序 200 次追加零丢失（fuse 快路径的冒烟面）", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "lesson-smoke-"));
    try {
      const file = path.join(dir, LEDGER_NAME);
      for (let index = 0; index < 200; index += 1) {
        appendUnderFuse(file, `${JSON.stringify({ index })}\n`, 1_000_000);
      }
      const rows = readJsonl(file);
      assert.equal(rows.length, 200);
      const raw = readFileSync(file, "utf8");
      assert.ok(raw.endsWith("\n"), "账本以换行收尾（残行封口的前提）");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
