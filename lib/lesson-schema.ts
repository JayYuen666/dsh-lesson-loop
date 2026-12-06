/**
 * 规则库 / 教训流水 / 会话台账的 DDL 与迁移/校验逻辑，运行期与显式迁移入口共用这一份。
 *
 * 运行期（`lesson-db.ts`）只按 `PRAGMA` / `sqlite_master` 校验结构：缺表、缺列、缺索引/触发器，
 * 或 `meta.schema_version` 没追平，都抛错并指路 `scripts/migrate-lessons.mjs`。建表、补列与
 * v1→v2 的数组语义清理只发生在迁移入口（或测试夹具）里，所以旧库不会在打开时被静默改结构。
 *
 * 版本号必须留在库里而不只靠列形状：v1 与 v2 的 `session_ledger` 可能都有 `exposure_at`（中间
 * 版本），但只有迁移把已落定行的两个数组清空并写下 `schema_version=2` 之后，语义才是 v2。
 */
import type { DatabaseSync } from "node:sqlite";
import { fieldOf } from "@jayyuen66/dsh-plugin-shared/tool";

/** 当前库结构版本（与 `lesson-db.ts` 的 `ensureMeta` 共用）。 */
export const LESSON_SCHEMA_VERSION = 2;

/** `session_ledger` 的暴露度列名：建表、补列、校验、读语句都指向同一格。 */
const EXPOSURE_COLUMN = "exposure_at";

/** 台账两个 ID 队列的空值（JSON 文本）。 */
const EMPTY_IDS = "[]";

/** 建表语句。列定义**永远写最新形状**；旧库的列由迁移单独补。全部 `IF NOT EXISTS`，可重复执行。 */
export const LESSON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rules (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rules_project_status ON rules(project, status);
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  project TEXT NOT NULL,
  session_id TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lessons_project_ts ON lessons(project, ts);
CREATE TABLE IF NOT EXISTS lesson_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes INTEGER NOT NULL,
  row_count INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS lesson_stats_insert AFTER INSERT ON lessons
BEGIN
  UPDATE lesson_stats
    SET total_bytes = total_bytes + LENGTH(CAST(NEW.payload AS BLOB)),
        row_count = row_count + 1
    WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS lesson_stats_delete AFTER DELETE ON lessons
BEGIN
  UPDATE lesson_stats
    SET total_bytes = total_bytes - LENGTH(CAST(OLD.payload AS BLOB)),
        row_count = row_count - 1
    WHERE id = 1;
END;
CREATE TABLE IF NOT EXISTS session_ledger (
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  violated TEXT NOT NULL,
  passed TEXT NOT NULL,
  settled_at INTEGER,
  exposure_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, project)
);
`;

/** 运行期必需的五张表与各自的列（列清单与建表语句一致，运行期 SQL 会直接用到）。 */
export const LESSON_REQUIRED_TABLES: readonly (readonly [string, readonly string[]])[] = [
  ["meta", ["key", "value"]],
  ["rules", ["id", "project", "status", "updated_at", "payload"]],
  ["lessons", ["id", "ts", "project", "session_id", "payload"]],
  ["lesson_stats", ["id", "total_bytes", "row_count"]],
  [
    "session_ledger",
    ["session_id", "project", "violated", "passed", "settled_at", EXPOSURE_COLUMN, "updated_at"],
  ],
];

/** 运行期必需的索引与触发器（计数触发器是 `lesson_stats` 的唯一维护点，缺了会静默不计数）。 */
export const LESSON_REQUIRED_INDEXES: readonly string[] = [
  "rules_project_status",
  "lessons_project_ts",
];
export const LESSON_REQUIRED_TRIGGERS: readonly string[] = [
  "lesson_stats_insert",
  "lesson_stats_delete",
];

/** 可复跑的迁移命令（校验失败时原样写进错误消息）。 */
export function lessonMigrationCommand(dbPath: string): string {
  return `node scripts/migrate-lessons.mjs --db "${dbPath}"`;
}

/** `sqlite_master` 里某一类对象的名单。 */
function objectNames(db: DatabaseSync, type: "table" | "index" | "trigger"): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(type);
  const names = new Set<string>();
  for (const row of rows) {
    const name = fieldOf(row, "name");
    if (typeof name === "string") {
      names.add(name);
    }
  }
  return names;
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  const names = new Set<string>();
  for (const row of rows) {
    const name = fieldOf(row, "name");
    if (typeof name === "string") {
      names.add(name);
    }
  }
  return names;
}

/** `meta.schema_version` 的读法：缺行/坏值按 0（会判成未迁移）。 */
function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const raw = fieldOf(row, "value");
  const parsed = typeof raw === "string" ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) ? parsed : 0;
}

/** 单张表的缺口：表缺失时只报一条，存在时逐列比对。 */
function tableIssues(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  table: string,
  columns: readonly string[],
): string[] {
  if (!tables.has(table)) {
    return [`missing table ${table}`];
  }
  const present = columnNames(db, table);
  return columns
    .filter((column) => !present.has(column))
    .map((column) => `missing column ${table}.${column}`);
}

/** 对象缺失的缺口：索引与触发器共用这一份（两者都只按名字比）。 */
function missingObjects(
  actual: ReadonlySet<string>,
  required: readonly string[],
  kind: string,
): string[] {
  return required.filter((name) => !actual.has(name)).map((name) => `missing ${kind} ${name}`);
}

/** 校验结果：每条是一句可直接读的缺口描述；空数组表示库可用。 */
export function inspectLessonSchema(db: DatabaseSync): string[] {
  const tables = objectNames(db, "table");
  const issues = LESSON_REQUIRED_TABLES.flatMap(([table, columns]) =>
    tableIssues(db, tables, table, columns),
  );
  if (tables.has("meta")) {
    const version = schemaVersion(db);
    if (version < LESSON_SCHEMA_VERSION) {
      issues.push(`schema_version ${String(version)} is below ${String(LESSON_SCHEMA_VERSION)}`);
    } else if (version > LESSON_SCHEMA_VERSION) {
      issues.push(
        `schema_version ${String(version)} is newer than ${String(LESSON_SCHEMA_VERSION)}`,
      );
    }
  }
  return [
    ...issues,
    ...missingObjects(objectNames(db, "index"), LESSON_REQUIRED_INDEXES, "index"),
    ...missingObjects(objectNames(db, "trigger"), LESSON_REQUIRED_TRIGGERS, "trigger"),
  ];
}

/**
 * 运行期校验：结构不是迁移后的形状时抛错（调用方 `LessonDb.open` 折成「库不可用」回退）。
 * @param db - 已打开、已设过 PRAGMA 的库
 * @param dbPath - 库文件路径（只用于错误消息里的迁移命令）
 */
export function assertLessonSchema(db: DatabaseSync, dbPath: string): void {
  const issues = inspectLessonSchema(db);
  if (issues.length === 0) {
    return;
  }
  throw new Error(
    `lesson-loop schema is not migrated (${issues.join("; ")}); run ${lessonMigrationCommand(dbPath)}`,
  );
}

/**
 * 显式迁移：建缺的表/索引/触发器、补 `exposure_at`、把 v1 已落定行的队列清空、写 `schema_version=2`。
 * 只由 `scripts/migrate-lessons.mjs`（或测试夹具）调用，运行期不调用；调用方负责事务。
 * 重复执行安全：DDL 带 `IF NOT EXISTS`，补列先查 `PRAGMA table_info`。
 * @param db - 已打开的库
 */
export function migrateLessonSchema(db: DatabaseSync): void {
  // 先读版本、再动任何 DDL：未来版本的库可能缺本轮才有的表/列，先 `CREATE TABLE IF NOT EXISTS`
  // 会在这个并不认识本构建的库上落下一批结构，等于让一次“拒绝降级”仍然改了别人的库。
  // 空库没有 meta 表，按 0 处理（随后由 DDL 建出完整形状）。
  const fromVersion = objectNames(db, "table").has("meta") ? schemaVersion(db) : 0;
  if (fromVersion > LESSON_SCHEMA_VERSION) {
    throw new Error(
      `lesson-loop schema version ${String(fromVersion)} is newer than this build (${String(LESSON_SCHEMA_VERSION)})`,
    );
  }
  db.exec(LESSON_SCHEMA_SQL);
  if (!columnNames(db, "session_ledger").has(EXPOSURE_COLUMN)) {
    db.exec(`ALTER TABLE session_ledger ADD COLUMN ${EXPOSURE_COLUMN} INTEGER`);
  }
  // v1 的 `violated` / `passed` 是"本会话累计违过/过哪些"，落定后不清空；v2 改成
  // "还没计进规则库的队列"，落定后允许再次排队。只在 v1→v2 这一次清掉历史累计值：
  // 对已经是 v2 的库再清一次，会把 settled 行上后来新排的 pass/violation 静默抹掉，
  // 下一次 settle 既不计数也不报错。
  if (fromVersion < LESSON_SCHEMA_VERSION) {
    db.prepare(
      "UPDATE session_ledger SET violated = ?, passed = ? WHERE settled_at IS NOT NULL",
    ).run(EMPTY_IDS, EMPTY_IDS);
  }
  db.prepare(
    "INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(String(LESSON_SCHEMA_VERSION));
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES('revision', '0')").run();
}
