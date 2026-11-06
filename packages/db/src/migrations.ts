/**
 * 启动期兼容建表钩子：给压平 baseline 之前建库的数据库补齐后续功能新增的结构。
 *
 * 每个 `ensure*Schema` 都只做 `CREATE TABLE / INDEX IF NOT EXISTS` 与「列缺失才补」，
 * 不重建、不改写既有行，可重复执行。列形状必须与 `schema.ts` 逐字一致——
 * 这里和 baseline 建出来的是同一个契约，改动要两边同时做。
 */
import type { MuvkaDb } from "./client.js";

/** 表上是否有该列；表不存在时返回 false。 */
function columnExists(db: MuvkaDb, table: string, column: string): boolean {
  return (
    db.$client.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
  ).some((candidate) => candidate.name === column);
}

/** 列缺失时执行补列语句；已有列则跳过（幂等钩子的公共步骤）。 */
function ensureColumn(db: MuvkaDb, table: string, column: string, statement: string): void {
  if (!columnExists(db, table, column)) db.$client.exec(statement);
}

/**
 * 表上是否已有「唯一且覆盖恰好这些列」的索引（不看索引名，忽略列顺序）。
 *
 * SQLite 会给行内 UNIQUE 约束自动建索引，而 drizzle 生成的是具名唯一索引；
 * 老库的兼容表可能用另一种名字约束了同一个键。以「被索引的列」为契约判断，
 * 启动修复就不会多加一个重复索引（重复索引会拖慢写入，也让唯一性来源变成两处）。
 */
function hasUniqueIndexOn(db: MuvkaDb, table: string, columns: readonly string[]): boolean {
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
export function ensureRevisionReviewSchema(db: MuvkaDb): void {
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
export function ensureProductionRunSchema(db: MuvkaDb): void {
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
export function ensurePersonalProviderSchema(db: MuvkaDb): void {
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
export function ensureOperationNodeSchema(db: MuvkaDb): void {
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

/** 表是否存在（缺上游表的最小旧库要在这里被识别出来）。 */
function tableExists(db: MuvkaDb, table: string): boolean {
  return Boolean(
    db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/** 所有 `tables` 都存在时才为真。 */
function allTablesExist(db: MuvkaDb, tables: readonly string[]): boolean {
  return tables.every((table) => tableExists(db, table));
}

/**
 * 能力升级三期的新表与新列（迁移 0019 的幂等兜底）：候选血缘及来源子表、视角规格、场景光影基准、
 * 拉片三表、Agent 排队输入、试生成、项目导入状态、视频候选恢复窗口两列。
 *
 * 只增结构、不回填、不改既有行；上游表缺失（最小旧库）时对应部分直接跳过。
 * 视频候选失败终态的 `recovered` -> `ignored` 是数据迁移，只在 0019 的 SQL 里，不在这里。
 * 列与表的形状必须与 `schema.ts` 及 0019 逐字一致。
 */
export function ensureCapabilityUpgradeWaveSchema(db: MuvkaDb): void {
  db.$client.transaction(() => {
    if (tableExists(db, "media_candidates")) {
      ensureColumn(
        db,
        "media_candidates",
        "derivation_kind",
        "ALTER TABLE media_candidates ADD COLUMN derivation_kind TEXT",
      );
      ensureColumn(
        db,
        "media_candidates",
        "derivation_params",
        "ALTER TABLE media_candidates ADD COLUMN derivation_params TEXT",
      );
      ensureColumn(
        db,
        "media_candidates",
        "derivation_key",
        "ALTER TABLE media_candidates ADD COLUMN derivation_key TEXT",
      );
      db.$client.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS media_candidates_derivation_key_idx
          ON media_candidates(project_id, derivation_key);
        CREATE TABLE IF NOT EXISTS media_candidate_sources (
          candidate_id TEXT NOT NULL REFERENCES media_candidates(id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL,
          project_id TEXT NOT NULL,
          role TEXT NOT NULL,
          source_candidate_id TEXT,
          source_ref TEXT NOT NULL,
          source_sha256 TEXT,
          PRIMARY KEY (candidate_id, ordinal)
        );
        CREATE INDEX IF NOT EXISTS media_candidate_sources_parent_idx
          ON media_candidate_sources(project_id, source_candidate_id);
      `);
    }
    if (tableExists(db, "derived_assets")) {
      ensureColumn(
        db,
        "derived_assets",
        "view_spec",
        "ALTER TABLE derived_assets ADD COLUMN view_spec TEXT",
      );
    }
    if (tableExists(db, "assets")) {
      ensureColumn(
        db,
        "assets",
        "lighting_baseline",
        "ALTER TABLE assets ADD COLUMN lighting_baseline TEXT",
      );
    }
    if (tableExists(db, "projects")) {
      ensureColumn(
        db,
        "projects",
        "import_state",
        "ALTER TABLE projects ADD COLUMN import_state TEXT NOT NULL DEFAULT 'ready'",
      );
    }
    if (tableExists(db, "video_candidates")) {
      ensureColumn(
        db,
        "video_candidates",
        "recovery_failing_since",
        "ALTER TABLE video_candidates ADD COLUMN recovery_failing_since INTEGER",
      );
      ensureColumn(
        db,
        "video_candidates",
        "link_refresh_count",
        "ALTER TABLE video_candidates ADD COLUMN link_refresh_count INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (tableExists(db, "media_asset_versions")) {
      db.$client.exec(`
        CREATE TABLE IF NOT EXISTS reference_breakdowns (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          source_media_version_id TEXT NOT NULL REFERENCES media_asset_versions(id) ON DELETE RESTRICT,
          title TEXT NOT NULL DEFAULT '',
          params TEXT NOT NULL,
          source_facts TEXT,
          state TEXT NOT NULL DEFAULT 'queued',
          phase TEXT NOT NULL DEFAULT 'probe',
          progress TEXT NOT NULL DEFAULT '{}',
          scan_checkpoint TEXT,
          rhythm TEXT,
          vision_state TEXT NOT NULL DEFAULT 'not_requested',
          vision_model_ref TEXT,
          dialogue TEXT NOT NULL DEFAULT '{"state":"unrecognized","reason":"not_started"}',
          task_id TEXT,
          failure_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS reference_breakdowns_project_idx
          ON reference_breakdowns(project_id, created_at);
        CREATE INDEX IF NOT EXISTS reference_breakdowns_source_idx
          ON reference_breakdowns(source_media_version_id);
      `);
    }
    if (tableExists(db, "reference_breakdowns")) {
      db.$client.exec(`
        CREATE TABLE IF NOT EXISTS reference_breakdown_shots (
          id TEXT PRIMARY KEY NOT NULL,
          breakdown_id TEXT NOT NULL REFERENCES reference_breakdowns(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          ord INTEGER NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          cut_score REAL,
          keyframe_ref TEXT,
          vision_state TEXT NOT NULL DEFAULT 'pending',
          vision TEXT,
          dialogue_lines TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS reference_breakdown_shots_ord_unique
          ON reference_breakdown_shots(breakdown_id, ord);
        CREATE INDEX IF NOT EXISTS reference_breakdown_shots_project_idx
          ON reference_breakdown_shots(project_id);
      `);
    }
    if (allTablesExist(db, ["storyboards", "reference_breakdowns", "reference_breakdown_shots"])) {
      db.$client.exec(`
        CREATE TABLE IF NOT EXISTS storyboard_reference_suggestions (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          storyboard_id TEXT NOT NULL REFERENCES storyboards(id) ON DELETE CASCADE,
          breakdown_id TEXT NOT NULL REFERENCES reference_breakdowns(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL REFERENCES reference_breakdown_shots(id) ON DELETE CASCADE,
          suggested TEXT NOT NULL,
          baseline TEXT NOT NULL,
          field_states TEXT NOT NULL,
          adopted_previous TEXT NOT NULL DEFAULT '{}',
          state TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS storyboard_reference_suggestions_pending_unique
          ON storyboard_reference_suggestions(storyboard_id) WHERE state = 'pending';
        CREATE INDEX IF NOT EXISTS storyboard_reference_suggestions_breakdown_idx
          ON storyboard_reference_suggestions(project_id, breakdown_id);
      `);
    }
    if (allTablesExist(db, ["projects", "agent_sessions"])) {
      db.$client.exec(`
        CREATE TABLE IF NOT EXISTS agent_queued_inputs (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          text TEXT NOT NULL,
          steer INTEGER NOT NULL DEFAULT 0,
          actor_id TEXT NOT NULL,
          model TEXT,
          effort TEXT,
          context TEXT,
          created_at INTEGER NOT NULL,
          CONSTRAINT agent_queued_inputs_steer_check CHECK(steer IN (0,1))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS agent_queued_inputs_session_seq_unique
          ON agent_queued_inputs(session_id, seq);
      `);
    }
    if (tableExists(db, "users")) {
      db.$client.exec(`
      CREATE TABLE IF NOT EXISTS provider_trials (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        provider_config_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        task_id TEXT,
        credential_fingerprint TEXT NOT NULL,
        request_params TEXT NOT NULL,
        exchanges TEXT NOT NULL DEFAULT '[]',
        omitted_exchanges INTEGER NOT NULL DEFAULT 0,
        result_ref TEXT,
        result_media_type TEXT,
        error_code TEXT,
        error_detail TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS provider_trials_owner_idx
        ON provider_trials(user_id, provider_config_id, created_at);
    `);
    }
  })();
}
