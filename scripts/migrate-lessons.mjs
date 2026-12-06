#!/usr/bin/env node
/**
 * dsh-lesson-loop 规则库（SQLite）的显式迁移入口。
 *
 * 运行期打开库只校验表/列（`lib/lesson-db.ts` → `assertLessonSchema`），建表与补列只发生在这里。
 * 旧库（没有 `exposure_at`，或根本没建过表）在运行期会报错并指路本脚本；跑一次之后插件即可正常打开。
 *
 * 用法：
 *   node scripts/migrate-lessons.mjs --db <path>   迁移指定库文件
 *   node scripts/migrate-lessons.mjs              迁移默认库（$DSH_HOME/data/lesson-loop/lesson-loop.db）
 *
 * 重复执行安全：DDL 全部 `IF NOT EXISTS`，补列前查 `PRAGMA table_info`。
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  LESSON_REQUIRED_TABLES,
  assertLessonSchema,
  migrateLessonSchema,
} from "../lib/lesson-schema.ts";

const BUSY_TIMEOUT_MS = 5000;
const DB_FILE = "lesson-loop.db";

/** 与 `host.ts` 的 `dshPath("data", PLUGIN_NAME, LESSON_DB_FILE)` 同口径。 */
async function defaultDbPath() {
  const { dshPath } = await import("@deepseek-ai/dsh-home-paths");
  return dshPath("data", "lesson-loop", DB_FILE);
}

/** 解析 argv：只认 `--db <path>`（`--db=<path>` 也收）。 */
function parseArgs(argv) {
  let dbPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--db") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--db 需要一个路径");
      }
      dbPath = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length);
      continue;
    }
    throw new Error(`不认识的参数：${arg}（只支持 --db <path>）`);
  }
  return { dbPath };
}

async function main() {
  const { dbPath } = parseArgs(process.argv.slice(2));
  const file = path.resolve(dbPath ?? (await defaultDbPath()));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=NORMAL");
    db.exec("BEGIN IMMEDIATE");
    try {
      migrateLessonSchema(db);
      assertLessonSchema(db, file);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // gates-allow: 回滚失败不能盖住原始迁移错误；BEGIN 都没成时本来就没有事务
      }
      throw error;
    }
  } finally {
    db.close();
  }
  process.stdout.write(
    `[lesson-loop] schema ready: ${file} (${String(LESSON_REQUIRED_TABLES.length)} tables)\n`,
  );
}

try {
  await main();
} catch (error) {
  // gates-allow: CLI 顶层兜底，设置 exitCode 后进程退出；重抛只会重复打印同一错误
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[lesson-loop] migrate failed: ${message}\n`);
  process.exitCode = 1;
}
