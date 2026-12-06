// 新库文件的权限位收紧：POSIX 专属（Windows 的 stat 没有 mode 语义）。
//
// 用例体里不写 skipIf：vitest.config.ts 在 win32 上把 test/platform/posix/** 整批移出收集面，
// 「没跑」与「跑了并跳过」因此是两种读数。
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { LESSON_DB_FILE, LessonDb } from "../../../lib/lesson-db.ts";
import { migrateFixtureDb } from "../../db-fixture.ts";

describe("新库文件的权限位", () => {
  it("在 POSIX 上收紧到 0600", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lesson-db-mode-"));
    try {
      const file = path.join(dir, "nested", LESSON_DB_FILE);
      migrateFixtureDb(file);
      LessonDb.open({ path: file })?.close();

      // statSync 的 mode 低 12 位是权限位；取低 10 位避免 bitwise 规则。
      expect(statSync(file).mode % 0o1000).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
