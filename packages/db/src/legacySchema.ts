/**
 * 旧库结构补齐：把压平 baseline 之前建库的数据库收敛到当前读取方要求的最小结构。
 *
 * 与 `migrate.ts` 的 `runMigrations()` 一起在启动时调用；全部语句幂等，中断后重跑安全。
 * 这里只加表、加列，不改写既有行；结构真相在 `schema.ts`，冻结的 `drizzle/**` 不碰。
 */
import type { MarkArtLandDb } from "./client.js";

/** 一条「旧库缺失、当前读取方却需要」的列定义。 */
interface RequiredColumn {
  table: string;
  name: string;
  /** `ALTER TABLE ... ADD COLUMN` 用的 SQL 类型与默认值，必须与 `schema.ts` 一致。 */
  definition: string;
}

/**
 * 压平 baseline 之前建库的数据库缺少、但当前代码会读的列。
 *
 * 分三组：`projects` 的回收站列、`scenario_configs` 的对象化配置列、`video_candidates` 的
 * 远端任务恢复列。默认值就是老行补列后的取值（例如 `purge_media_kinds` 补成 `[]`），
 * 所以这里的 SQL 定义要与 `schema.ts` 逐字对齐，改一边必须改另一边。
 */
const REQUIRED_LEGACY_COLUMNS: readonly RequiredColumn[] = [
  { table: "projects", name: "deleted_at", definition: "INTEGER NOT NULL DEFAULT 0" },
  {
    table: "projects",
    name: "purge_media_kinds",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  {
    table: "scenario_configs",
    name: "object_graph",
    definition: `TEXT NOT NULL DEFAULT '{"objects":[],"relations":[]}'`,
  },
  {
    table: "scenario_configs",
    name: "stage_graph",
    definition: `TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[]}'`,
  },
  {
    table: "scenario_configs",
    name: "capability_bindings",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  {
    table: "scenario_configs",
    name: "review_gates",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  {
    table: "scenario_configs",
    name: "custom_objects",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  { table: "scenario_configs", name: "extends", definition: "TEXT" },
  {
    table: "scenario_configs",
    name: "parameters",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  {
    table: "scenario_configs",
    name: "required_providers",
    definition: "TEXT NOT NULL DEFAULT '[]'",
  },
  { table: "video_candidates", name: "task_id", definition: "TEXT" },
  { table: "video_candidates", name: "remote_provider_id", definition: "TEXT" },
  { table: "video_candidates", name: "remote_model", definition: "TEXT" },
  { table: "video_candidates", name: "remote_state", definition: "TEXT" },
  {
    table: "video_candidates",
    name: "recovery_state",
    definition: "TEXT NOT NULL DEFAULT 'none'",
  },
  { table: "video_candidates", name: "remote_submitted_at", definition: "INTEGER" },
  { table: "video_candidates", name: "last_polled_at", definition: "INTEGER" },
  { table: "video_candidates", name: "recover_after", definition: "INTEGER" },
  { table: "video_candidates", name: "input_fingerprint", definition: "TEXT" },
];

/**
 * 把压平 baseline 之前建库的数据库收敛到当前读取方要求的最小结构。
 *
 * 旧迁移记录只能让 drizzle 跳过 baseline，补不出老库从未有过的结构；这个钩子负责补齐。
 * 全部语句幂等（`IF NOT EXISTS` / 先查列再补），中断后重跑安全。
 * `repairPromoPurpose`：仅在 0001 promo 迁移确实登记为已应用时才补 `projects.promo_purpose`，
 * 否则老库会缺列；判据由 `migrate.ts` 计算后传入。
 */
export function ensureLegacySchemaCompatibility(
  db: MarkArtLandDb,
  { repairPromoPurpose = true }: { repairPromoPurpose?: boolean } = {},
): void {
  const client = db.$client;
  client.transaction(() => {
    client.exec(`
      CREATE TABLE IF NOT EXISTS scenario_configs (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon TEXT NOT NULL DEFAULT 'boxes',
        published INTEGER NOT NULL DEFAULT 0,
        entry_stage_id TEXT,
        stages TEXT NOT NULL,
        skills TEXT NOT NULL,
        role_prompt TEXT,
        object_graph TEXT NOT NULL DEFAULT '{"objects":[],"relations":[]}',
        stage_graph TEXT NOT NULL DEFAULT '{"nodes":[],"edges":[]}',
        capability_bindings TEXT NOT NULL DEFAULT '[]',
        review_gates TEXT NOT NULL DEFAULT '[]',
        custom_objects TEXT NOT NULL DEFAULT '[]',
        extends TEXT,
        parameters TEXT NOT NULL DEFAULT '[]',
        required_providers TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_file_references (
        id TEXT PRIMARY KEY NOT NULL,
        local_ref TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        media_type TEXT NOT NULL,
        filename TEXT,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        purpose TEXT NOT NULL DEFAULT 'inference',
        source_kind TEXT NOT NULL DEFAULT 'unknown',
        source_id TEXT NOT NULL DEFAULT '',
        provider_reference TEXT,
        state TEXT NOT NULL DEFAULT 'uploading',
        error_code TEXT,
        error_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_verified_at INTEGER,
        expires_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS provider_file_refs_key_unique
        ON provider_file_references (
          sha256, byte_length, media_type, provider_id, model_name,
          purpose, source_kind, source_id
        );
      CREATE INDEX IF NOT EXISTS provider_file_refs_state_idx
        ON provider_file_references (state);
      CREATE INDEX IF NOT EXISTS provider_file_refs_local_idx
        ON provider_file_references (local_ref);

      CREATE TABLE IF NOT EXISTS provider_skill_references (
        id TEXT PRIMARY KEY NOT NULL,
        skill_name TEXT NOT NULL,
        skill_md5 TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        provider_reference TEXT,
        state TEXT NOT NULL DEFAULT 'uploading',
        error_code TEXT,
        error_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_verified_at INTEGER,
        expires_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS provider_skill_refs_key_unique
        ON provider_skill_references (skill_name, skill_md5, provider_id, model_name);
      CREATE INDEX IF NOT EXISTS provider_skill_refs_state_idx
        ON provider_skill_references (state);
      CREATE INDEX IF NOT EXISTS provider_skill_refs_skill_idx
        ON provider_skill_references (skill_name);

      CREATE TABLE IF NOT EXISTS approval_events (
        id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_args_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('requested','approved','denied','expired','invalidated')),
        expires_at INTEGER NOT NULL,
        policy_version TEXT NOT NULL,
        signature TEXT NOT NULL,
        actor TEXT NOT NULL CHECK (actor IN ('system','user','policy')),
        reason TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS approval_events_idempotency_unique
        ON approval_events (request_id, status, signature);
      CREATE INDEX IF NOT EXISTS approval_events_request_idx
        ON approval_events (request_id, created_at);
      CREATE INDEX IF NOT EXISTS approval_events_tool_call_idx
        ON approval_events (project_id, session_id, turn_id, tool_call_id);
      CREATE INDEX IF NOT EXISTS approval_events_status_idx ON approval_events (status);

      CREATE TABLE IF NOT EXISTS skill_routes (
        id TEXT PRIMARY KEY NOT NULL,
        slot TEXT NOT NULL,
        project_type TEXT,
        target_kind TEXT,
        art_style TEXT,
        genre TEXT,
        model_ref TEXT,
        skill_name TEXT NOT NULL,
        section_key TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
    `);
    // 上面 4 张表与 approval_events 的 CHECK 都按 schema.ts 的形状建：老库补出来的是同一契约，
    // 不需要（也不允许）改 baseline 里的冻结 SQL。

    for (const column of REQUIRED_LEGACY_COLUMNS) {
      if (!tableExists(db, column.table) || columnExists(db, column.table, column.name)) continue;
      client.exec(`ALTER TABLE "${column.table}" ADD COLUMN "${column.name}" ${column.definition}`);
    }
    // 老库可能建过 promo 表但缺项目列（迁移被记成已应用时就会这样）。
    // 这里按列是否存在判断，而不是拿表存在当代理。
    if (
      repairPromoPurpose &&
      tableExists(db, "projects") &&
      !columnExists(db, "projects", "promo_purpose")
    ) {
      client.exec(
        `ALTER TABLE "projects" ADD COLUMN "promo_purpose" TEXT NOT NULL DEFAULT 'ua_creative'`,
      );
    }
  })();
}

/** sqlite_master 里是否有该表；用于跳过不存在的最小测试库。 */
function tableExists(db: MarkArtLandDb, table: string): boolean {
  return Boolean(
    db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/** 表上是否有该列（表不存在时返回 false，由调用方先判断表）。 */
function columnExists(db: MarkArtLandDb, table: string, column: string): boolean {
  const columns = db.$client.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}
