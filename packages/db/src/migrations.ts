/**
 * 启动期兼容建表钩子：给压平 baseline 之前建库的数据库补齐后续功能新增的结构。
 *
 * 每个 `ensure*Schema` 都只做 `CREATE TABLE / INDEX IF NOT EXISTS` 与「列缺失才补」，
 * 不重建、不改写既有行，可重复执行。列形状必须与 `schema.ts` 逐字一致——
 * 这里和 baseline 建出来的是同一个契约，改动要两边同时做。
 */
import type { MarkArtLandDb } from "./client.js";

/** 表上是否有该列；表不存在时返回 false。 */
function columnExists(db: MarkArtLandDb, table: string, column: string): boolean {
  return (
    db.$client.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).some((candidate) => candidate.name === column);
}

/** 列缺失时执行补列语句；已有列则跳过（幂等钩子的公共步骤）。 */
function ensureColumn(db: MarkArtLandDb, table: string, column: string, statement: string): void {
  if (!columnExists(db, table, column)) db.$client.exec(statement);
}

/**
 * 表上是否已有「唯一且覆盖恰好这些列」的索引（不看索引名，忽略列顺序）。
 *
 * SQLite 会给行内 UNIQUE 约束自动建索引，而 drizzle 生成的是具名唯一索引；
 * 老库的兼容表可能用另一种名字约束了同一个键。以「被索引的列」为契约判断，
 * 启动修复就不会多加一个重复索引（重复索引会拖慢写入，也让唯一性来源变成两处）。
 */
function hasUniqueIndexOn(db: MarkArtLandDb, table: string, columns: readonly string[]): boolean {
  const indexes = db.$client.prepare(`PRAGMA index_list("${table}")`).all() as Array<{
    name: string;
    unique: number;
  }>;
  return indexes.some((index) => {
    if (index.unique !== 1) return false;
    const indexedColumns = db.$client.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{
      name: string;
      seqno: number;
    }>;
    return (
      indexedColumns.length === columns.length &&
      indexedColumns
        .sort((left, right) => left.seqno - right.seqno)
        .every((candidate, position) => candidate.name === columns[position])
    );
  });
}

/**
 * 补剧集修订头与评审批注两张表（本仓库会把历史迁移压平，所以是幂等兼容钩子，
 * 由 `migrate.ts` 在打包的 drizzle 迁移之后调用）。
 *
 * `episode_revision_heads` 是每集修订号的 CAS 头，历史快照仍在 `version_snapshots`；
 * `review_annotations` 的目标是多态的，由评审命令 owner 负责校验后才写。
 */
export function ensureRevisionReviewSchema(db: MarkArtLandDb): void {
  db.$client.transaction(() => {
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS episode_revision_heads (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        episode_id TEXT NOT NULL REFERENCES script_episodes(id),
        version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS episode_revision_heads_episode_unique
        ON episode_revision_heads(project_id, episode_id);
      CREATE INDEX IF NOT EXISTS episode_revision_heads_project_idx
        ON episode_revision_heads(project_id);

      CREATE TABLE IF NOT EXISTS review_annotations (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        snapshot_version INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_annotations_project_status_idx
        ON review_annotations(project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS review_annotations_target_idx
        ON review_annotations(project_id, target_kind, target_id);
    `);
  })();
}

/**
 * 统一生产运行存储（contracts.md RUN，A-04 冻结）。列形状与 `schema.ts` 完全一致；
 * 每条语句幂等，启动时能把功能上线前建的库收敛过来。
 *
 * 边界：方案留在 workspaces/version_snapshots，任务租约留在 tasks —— 这些表不复制它们。
 * 末尾的 `production_operations.native_output_kind`、`media_candidates.has_native_audio`
 * 等补列也在这里：老库缺列时补上，已有则跳过。
 */
export function ensureProductionRunSchema(db: MarkArtLandDb): void {
  db.$client.transaction(() => {
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS production_runs (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        scenario TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'planning',
        execution_mode TEXT NOT NULL DEFAULT 'auto',
        expected_deliverables TEXT NOT NULL DEFAULT '[]',
        control_intent TEXT,
        blocked_reason TEXT,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS production_runs_request_unique
        ON production_runs(project_id, request_id, request_hash);
      CREATE INDEX IF NOT EXISTS production_runs_project_idx
        ON production_runs(project_id);
      CREATE INDEX IF NOT EXISTS production_runs_status_idx
        ON production_runs(status, updated_at);

      CREATE TABLE IF NOT EXISTS production_operations (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES production_runs(id),
        operation_key TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        input_hash TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'registered',
        snapshot_ref TEXT,
        task_id TEXT,
        remote_handle TEXT,
        output_refs TEXT NOT NULL DEFAULT '[]',
        native_output_kind TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS production_operations_attempt_unique
        ON production_operations(run_id, operation_key, attempt);
      CREATE INDEX IF NOT EXISTS production_operations_project_idx
        ON production_operations(project_id);
      CREATE INDEX IF NOT EXISTS production_operations_state_idx
        ON production_operations(run_id, state);

      CREATE TABLE IF NOT EXISTS production_events (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES production_runs(id),
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        operation_id TEXT,
        payload_schema_version INTEGER NOT NULL DEFAULT 1,
        payload TEXT NOT NULL DEFAULT '{}',
        actor TEXT,
        request_id TEXT,
        request_hash TEXT,
        dispatched_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS production_events_seq_unique
        ON production_events(run_id, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS production_events_request_unique
        ON production_events(run_id, request_id, request_hash);
      CREATE INDEX IF NOT EXISTS production_events_outbox_idx
        ON production_events(dispatched_at, run_id);

      CREATE TABLE IF NOT EXISTS production_budget_events (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES production_runs(id),
        operation_key TEXT,
        attempt INTEGER,
        type TEXT NOT NULL,
        currency TEXT NOT NULL,
        amount_minor INTEGER,
        amount_unknown INTEGER NOT NULL DEFAULT 0,
        quote_version TEXT,
        source_id TEXT,
        event_key TEXT NOT NULL,
        reversal_of TEXT,
        created_at INTEGER NOT NULL
      );
CREATE INDEX IF NOT EXISTS production_budget_events_run_idx
	        ON production_budget_events(run_id);
	    `);
    ensureColumn(
      db,
      "production_operations",
      "native_output_kind",
      "ALTER TABLE production_operations ADD COLUMN native_output_kind TEXT",
    );
    ensureColumn(
      db,
      "media_candidates",
      "has_native_audio",
      "ALTER TABLE media_candidates ADD COLUMN has_native_audio INTEGER NOT NULL DEFAULT 0",
    );
    ensureColumn(
      db,
      "video_candidates",
      "generation_snapshot_ref",
      "ALTER TABLE video_candidates ADD COLUMN generation_snapshot_ref TEXT",
    );
    ensureColumn(
      db,
      "video_tracks",
      "remote_job_id",
      "ALTER TABLE video_tracks ADD COLUMN remote_job_id TEXT",
    );
    ensureColumn(
      db,
      "video_tracks",
      "generation_snapshot_ref",
      "ALTER TABLE video_tracks ADD COLUMN generation_snapshot_ref TEXT",
    );
    db.$client.exec(`
      CREATE INDEX IF NOT EXISTS production_operations_native_idx
        ON production_operations(run_id, native_output_kind);
      CREATE INDEX IF NOT EXISTS media_candidates_native_audio_idx
        ON media_candidates(project_id, has_native_audio);
    `);
    if (!hasUniqueIndexOn(db, "production_budget_events", ["event_key"])) {
      db.$client.exec(`
        CREATE UNIQUE INDEX production_budget_events_event_key_unique
          ON production_budget_events(event_key)
      `);
    }
  })();
}

/**
 * 个人供应商声明表（2026-09-21 API 连接分类与个人供应商设计，D-006/D-010）。
 * 与其他 `ensure*Schema` 同一模式：对功能上线前建的库做 additive 的
 * `CREATE TABLE IF NOT EXISTS`，不重写历史 baseline、不动既有 providerId / 密钥 / 绑定，
 * 也不回填——从没有过个人声明的库保持空表才是正确状态。
 *
 * 列形状与 `schema.ts` 完全一致。
 */
export function ensurePersonalProviderSchema(db: MarkArtLandDb): void {
  db.$client.transaction(() => {
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS personal_provider_definitions (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        definition TEXT NOT NULL DEFAULT '{}',
        capabilities TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS personal_provider_defs_request_unique
        ON personal_provider_definitions(user_id, request_id);
      CREATE INDEX IF NOT EXISTS personal_provider_defs_user_idx
        ON personal_provider_definitions(user_id, created_at);
    `);
  })();
}

/**
 * 模型工作流节点架构（ON，2026-09-07 新增）的存储：
 * workflow_definitions / operation_node_revisions / operation_edges / operation_command_receipts。
 *
 * 见 docs/designs/2026-09-07-模型工作流节点架构设计.md；列形状与 `schema.ts` 一致。
 * 每条语句幂等，启动时收敛功能上线前建的库；末尾还负责给 receipt 表补上
 * 以列（project_id, request_id）为契约的唯一索引——老库可能只有行内 UNIQUE 自动索引。
 */
export function ensureOperationNodeSchema(db: MarkArtLandDb): void {
  db.$client.transaction(() => {
    db.$client.exec(`
		      CREATE TABLE IF NOT EXISTS operation_command_receipts (
 project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
 command TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_definitions (
		        id TEXT PRIMARY KEY NOT NULL,
		        project_id TEXT NOT NULL REFERENCES projects(id),
		        label TEXT NOT NULL DEFAULT '',
		        description TEXT NOT NULL DEFAULT '',
		        revision INTEGER NOT NULL DEFAULT 0,
		        state TEXT NOT NULL DEFAULT 'draft',
		        default_binding TEXT,
		        budget TEXT NOT NULL DEFAULT '{}',
		        created_at INTEGER NOT NULL,
		        updated_at INTEGER NOT NULL
		      );
		      CREATE INDEX IF NOT EXISTS workflow_definitions_project_idx
		        ON workflow_definitions(project_id);

		      CREATE TABLE IF NOT EXISTS operation_node_revisions (
		        id TEXT PRIMARY KEY NOT NULL,
		        operation_id TEXT NOT NULL,
		        workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id),
		        project_id TEXT NOT NULL REFERENCES projects(id),
		        revision INTEGER NOT NULL,
		        category TEXT NOT NULL,
		        kind TEXT,
		        label TEXT NOT NULL DEFAULT '',
		        description TEXT NOT NULL DEFAULT '',
		        ports TEXT NOT NULL DEFAULT '[]',
		        max_attempts INTEGER NOT NULL DEFAULT 3,
		        legacy_only INTEGER NOT NULL DEFAULT 0,
		        when_condition TEXT,
		        state TEXT NOT NULL DEFAULT 'draft',
		        binding_snapshot TEXT,
		        prompt_revision_id TEXT,
		        created_at INTEGER NOT NULL
		      );
		      CREATE UNIQUE INDEX IF NOT EXISTS op_node_revisions_workflow_op_rev_unique
		        ON operation_node_revisions(workflow_id, operation_id, revision);
		      CREATE INDEX IF NOT EXISTS op_node_revisions_project_idx
		        ON operation_node_revisions(project_id);
		      CREATE INDEX IF NOT EXISTS op_node_revisions_workflow_idx
		        ON operation_node_revisions(workflow_id);

		      CREATE TABLE IF NOT EXISTS operation_edges (
		        id TEXT PRIMARY KEY NOT NULL,
		        workflow_id TEXT NOT NULL REFERENCES workflow_definitions(id),
		        project_id TEXT NOT NULL REFERENCES projects(id),
		        type TEXT NOT NULL,
		        source_node_id TEXT NOT NULL,
		        source_port_id TEXT,
		        target_node_id TEXT NOT NULL,
		        target_port_id TEXT,
		        condition TEXT,
		        label TEXT NOT NULL DEFAULT '',
 ordinal INTEGER NOT NULL DEFAULT 0,
		        revision INTEGER NOT NULL DEFAULT 1,
		        created_at INTEGER NOT NULL
		      );
		      CREATE INDEX IF NOT EXISTS operation_edges_project_idx
		        ON operation_edges(project_id);
		      CREATE INDEX IF NOT EXISTS operation_edges_source_idx
		        ON operation_edges(source_node_id);
		      CREATE INDEX IF NOT EXISTS operation_edges_target_idx
		        ON operation_edges(target_node_id);
		    `);
    ensureColumn(
      db,
      "operation_node_revisions",
      "legacy_only",
      "ALTER TABLE operation_node_revisions ADD COLUMN legacy_only INTEGER NOT NULL DEFAULT 0",
    );
    ensureColumn(
      db,
      "operation_edges",
      "label",
      "ALTER TABLE operation_edges ADD COLUMN label TEXT NOT NULL DEFAULT ''",
    );
    if (!hasUniqueIndexOn(db, "operation_command_receipts", ["project_id", "request_id"])) {
      db.$client.exec(`
        CREATE UNIQUE INDEX operation_command_receipts_request_unique
          ON operation_command_receipts(project_id, request_id)
      `);
    }
  })();
}
