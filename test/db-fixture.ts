import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { inspectLessonSchema, migrateLessonSchema } from "../lib/lesson-schema.ts";

/** 测试夹具专用的显式迁移：运行期不再建表，所有开库用例必须先让库达到 v2。 */
export function migrateFixtureDb(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    if (inspectLessonSchema(db).length > 0) {
      migrateLessonSchema(db);
    }
  } finally {
    db.close();
  }
}
