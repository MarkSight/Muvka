/**
 * 启动期迁移编排：先跑打包的 drizzle 迁移，再用各功能的兼容钩子把老库收敛到当前 schema。
 *
 * 顺序不可交换：
 *   1. `reconcileLegacyMigrations` 调和旧库的迁移登记，避免 drizzle 误判 baseline 未应用而重建表；
 *   2. `ensureLegacyBaselineTables` 幂等重放 baseline 中缺失的建表与索引语句；
 *   3. `migrate()` 执行 `drizzle/**` 下的 SQL 迁移；
 *   4. 其余 `ensure*` 钩子按功能补列、建表与回填。
 * 所有钩子幂等；除 `clearStaleTaskFailureReasons`（只清终态任务行残留的失败原因，不改其他列）
 * 外只增结构、不改写既有行；中断后重跑安全。
 * 结构真相在 `schema.ts`，`drizzle/**` 是冻结的生成物（零注释、不手改）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { MuvkaDb } from "./client.js";
import { ensureCommerceSchema } from "./commerceSchema.js";
import { ensureLegacySchemaCompatibility } from "./legacySchema.js";
import {
  ensureCapabilityUpgradeWaveSchema,
  ensureOperationNodeSchema,
  ensurePersonalProviderSchema,
  ensureProductionRunSchema,
  ensureRevisionReviewSchema,
} from "./migrations.js";

/** 建两个热路径索引（任务按状态+时间取、候选按恢复时间扫）；`IF NOT EXISTS`，老库补跑安全。 */
export function ensurePerformanceIndexes(db: MuvkaDb): void {
  db.$client.exec(`
    CREATE INDEX IF NOT EXISTS tasks_state_created_idx ON tasks(state, created_at);
    CREATE INDEX IF NOT EXISTS candidates_state_recover_idx ON video_candidates(state, recover_after);
  `);
}

/**
 * 给任务表补执行租约列（`worker_owner`、`worker_heartbeat_at`）与租约索引。
 *
 * 列缺失才补，重启安全。最小化的旧库/测试库可以没有 `tasks` 表，此时直接返回——
 * 兼容钩子不能把本来可用的库弄失败（与 `ensureCreationScopeBackfill` 的空报告约定一致）。
 */
export function ensureTaskExecutionLeaseSchema(db: MuvkaDb): void {
  const columns = db.$client.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
  if (columns.length === 0) return;
  if (!columns.some((column) => column.name === "worker_owner")) {
    db.$client.exec("ALTER TABLE tasks ADD COLUMN worker_owner TEXT");
  }
  if (!columns.some((column) => column.name === "worker_heartbeat_at")) {
    db.$client.exec("ALTER TABLE tasks ADD COLUMN worker_heartbeat_at INTEGER");
  }
  db.$client.exec(
    "CREATE INDEX IF NOT EXISTS tasks_execution_lease_idx ON tasks(state, worker_heartbeat_at)",
  );
}

/**
 * 清掉终态任务行残留的 `failure_reason`（docs/fixlog/2026-10-05-task-failure-reason-residue.md）。
 *
 * 自动重试会把上次失败的原因写在行上供排队期展示；旧写入侧在任务随后成功/取消时不清它，
 * 前端按「failure_reason 非空就渲染失败详情」在已完成/已取消卡片下显示「任务失败」。
 * 写入侧已由任务中心修复（终态迁移一律清空），这里收敛存量行：只把 succeeded/cancelled
 * 行的 `failure_reason` 置 NULL，failed 与 pending（重试提示）的原因保留，其余列一概不动。
 * 幂等：清过之后 WHERE 条件不再命中。表或列缺失的旧库直接跳过——兼容钩子不能把
 * 本来可用的库弄失败（与 `ensureTaskExecutionLeaseSchema` 的空表约定一致）。
 */
export function clearStaleTaskFailureReasons(db: MuvkaDb): void {
  if (!columnExists(db, "tasks", "failure_reason")) return;
  db.$client
    .prepare(
      "UPDATE tasks SET failure_reason = NULL WHERE failure_reason IS NOT NULL AND state IN ('succeeded', 'cancelled')",
    )
    .run();
}

/** 包内打包的迁移目录（`dist` 或 `src` 的同级 `drizzle`）。 */
export function defaultMigrationsFolder(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
}

/**
 * 读迁移目录的日志条目；文件读不到或解析失败直接抛。
 * 迁移日志是行数据结构版本的唯一来源，`journalHasEntry` 与 `slice.ts` 的 `readSchemaJournalHead` 共用它，
 * 不再各自解析 `_journal.json`。
 */
export function readMigrationJournal(folder: string): { idx: number; tag: string }[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries?: { idx: number; tag: string }[];
  };
  return journal.entries ?? [];
}

/**
 * 应用打包的 SQL 迁移并在其后补齐兼容结构；每次启动都可调用。
 *
 * `migrationsFolder` 省略时用包内的 `drizzle` 目录（`dist` 同级）。已应用的迁移由 drizzle
 * 自己的 `__drizzle_migrations` 记录，重复调用不会重跑。
 * 目录不存在时抛错并提示先跑 `pnpm --filter @muvka/db generate`，不静默跳过迁移。
 */
export function runMigrations(db: MuvkaDb, migrationsFolder?: string) {
  const folder = migrationsFolder ?? defaultMigrationsFolder();
  if (!existsSync(folder)) {
    throw new Error(
      `Migrations folder not found at ${folder}. Run \`pnpm --filter @muvka/db generate\` first.`,
    );
  }
  // 0019 末尾的数据迁移要读 recovery_state；只有兼容钩子建出来的最小旧表可能没有这一列，必须在迁移前补上。
  if (journalHasEntry(folder, 19)) ensureVideoCandidateRecoveryStateColumn(db);
  reconcileLegacyMigrations(db, folder);
  ensureLegacyBaselineTables(db, folder);
  migrate(db, { migrationsFolder: folder });
  // 不能让更早版本的迁移 fixture / 旧库拿到更新条目才有的列：调和逻辑会因此把新条目
  // 登记为已应用并带上更晚的时间戳，drizzle 随后按时间戳跳过它前面的迁移。
  if (journalHasEntry(folder, 11)) ensureMediaCandidateFrozenInputSchema(db);
  ensureContinuitySchemaCompatibility(db, folder);
  ensureChapterEventSourceAnchorSchema(db);
  const promoMigration = join(folder, "0001_promo_pipeline.sql");
  // promo_purpose 只在 0001 已登记为已应用时才补：迁移还没跑的库不该提前拿到 promo 列。
  const promoApplied = existsSync(promoMigration)
    ? Boolean(
        db.$client
          .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
          .get(createHash("sha256").update(readFileSync(promoMigration, "utf8")).digest("hex")),
      )
    : false;
  ensureLegacySchemaCompatibility(db, { repairPromoPurpose: promoApplied });
  ensureSecuritySchema(db);
  ensureCommerceSchema(db);
  ensureAgentMemorySchema(db);
  ensureTaskExecutionLeaseSchema(db);
  clearStaleTaskFailureReasons(db);
  ensurePerformanceIndexes(db);
  ensureRevisionReviewSchema(db);
  ensurePersonalProviderSchema(db);
  // 与 idx 11 的守卫同理：较早的 journal fixture 不能提前拿到 0019 才有的结构，否则随后应用 0019 会重复加列。
  if (journalHasEntry(folder, 19)) ensureCapabilityUpgradeWaveSchema(db);
  ensureCreationScopeBackfill(db);
}

/** 视频候选表缺 `recovery_state` 时补列（只增结构，旧行取默认 `none`）；表不存在直接返回。 */
function ensureVideoCandidateRecoveryStateColumn(db: MuvkaDb): void {
  if (!tableExists(db, "video_candidates")) return;
  if (columnExists(db, "video_candidates", "recovery_state")) return;
  db.$client.exec(
    "ALTER TABLE video_candidates ADD COLUMN recovery_state TEXT NOT NULL DEFAULT 'none'",
  );
}

/**
 * 给跳过某个 journal 条目的旧库补上图片候选的冻结输入契约（只加列）。
 *
 * 只动结构：既有行保持 NULL，不碰媒体文件、哈希与选中状态。
 */
export function ensureMediaCandidateFrozenInputSchema(db: MuvkaDb): void {
  if (!tableExists(db, "media_candidates")) return;
  db.$client.transaction(() => {
    if (!columnExists(db, "media_candidates", "generation_snapshot_ref")) {
      db.$client.exec("ALTER TABLE media_candidates ADD COLUMN generation_snapshot_ref TEXT");
    }
    if (!columnExists(db, "media_candidates", "input_fingerprint")) {
      db.$client.exec("ALTER TABLE media_candidates ADD COLUMN input_fingerprint TEXT");
    }
  })();
}

/**
 * 给老库补账号与登录态结构：`users.role`、`auth_sessions`、`login_attempts`、`auth_audit`。
 *
 * 仓库把历史迁移压平成了单一 baseline，老库在 baseline hash 调和之后要靠这里补形状。
 * 没标注角色的老账号一律成为普通用户；管理员由应用启动流程显式指定，不从数据里猜。
 */
export function ensureSecuritySchema(db: MuvkaDb): void {
  db.$client.transaction(() => {
    const columns = db.$client.prepare("PRAGMA table_info(users)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "role")) {
      db.$client.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
    }
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id);
      CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx ON auth_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS login_attempts (
        key TEXT PRIMARY KEY NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        window_started_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_audit (
        id TEXT PRIMARY KEY NOT NULL,
        ts INTEGER NOT NULL,
        event TEXT NOT NULL,
        username TEXT,
        user_id TEXT,
        ip TEXT,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS auth_audit_ts_idx ON auth_audit(ts);
    `);
  })();
}

/**
 * 给章节事件补来源锚点列（`source_start`/`source_end`/`source_quote`/`confirm_state`/`confirmed_at`）。
 *
 * 新列可空或带契约规定的安全默认值（`pending`、空串），老行因此仍是待审核状态，不会被误判为已确认。
 */
export function ensureChapterEventSourceAnchorSchema(db: MuvkaDb): void {
  if (!tableExists(db, "chapter_events")) return;

  const columns = [
    ["source_start", "ALTER TABLE chapter_events ADD COLUMN source_start INTEGER"],
    ["source_end", "ALTER TABLE chapter_events ADD COLUMN source_end INTEGER"],
    ["source_quote", "ALTER TABLE chapter_events ADD COLUMN source_quote TEXT NOT NULL DEFAULT ''"],
    [
      "confirm_state",
      "ALTER TABLE chapter_events ADD COLUMN confirm_state TEXT NOT NULL DEFAULT 'pending'",
    ],
    ["confirmed_at", "ALTER TABLE chapter_events ADD COLUMN confirmed_at INTEGER"],
  ] as const;

  db.$client.transaction(() => {
    for (const [column, statement] of columns) {
      if (!columnExists(db, "chapter_events", column)) db.$client.exec(statement);
    }
  })();
}

/**
 * 补决策候选与上下文钉住两张表及 `creative_memory` 的确认列。
 *
 * 全新 baseline 库与已登记压平 baseline 的旧库都走这里。所有语句共用同一个 SQLite 事务，
 * 历史表形状异常时不会留下升级到一半的 schema。
 */
export function ensureAgentMemorySchema(db: MuvkaDb): void {
  db.$client.transaction(() => {
    const memoryColumns = db.$client.prepare("PRAGMA table_info(creative_memory)").all() as {
      name: string;
    }[];
    const memoryColumnNames = new Set(memoryColumns.map((column) => column.name));
    const addMemoryColumn = (name: string, definition: string) => {
      if (!memoryColumnNames.has(name)) {
        db.$client.exec(`ALTER TABLE creative_memory ADD COLUMN ${name} ${definition}`);
        memoryColumnNames.add(name);
      }
    };

    addMemoryColumn("decision_key", "TEXT");
    addMemoryColumn("source_session_id", "TEXT");
    addMemoryColumn("source_turn_id", "TEXT");
    addMemoryColumn("candidate_fingerprint", "TEXT");
    addMemoryColumn("confirmed_at", "INTEGER");
    addMemoryColumn("confirmed_by", "TEXT");

    db.$client.exec(`
      CREATE INDEX IF NOT EXISTS memory_decision_key_idx
        ON creative_memory(project_id, kind, decision_key);
      CREATE INDEX IF NOT EXISTS memory_candidate_fingerprint_idx
        ON creative_memory(project_id, candidate_fingerprint);

      CREATE TABLE IF NOT EXISTS agent_decision_candidates (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        decision_key TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'provisional'
          CHECK (status IN ('provisional', 'confirmed', 'rejected')),
        confirmed_memory_id TEXT REFERENCES creative_memory(id) ON DELETE SET NULL,
        confirmed_at INTEGER,
        confirmed_by TEXT,
        rejected_at INTEGER,
        rejected_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_decision_candidate_idempotency_unique
        ON agent_decision_candidates(project_id, session_id, turn_id, fingerprint);
      CREATE INDEX IF NOT EXISTS agent_decision_candidates_project_status_idx
        ON agent_decision_candidates(project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS agent_decision_candidates_session_idx
        ON agent_decision_candidates(session_id, created_at);

      CREATE TABLE IF NOT EXISTS agent_context_pins (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        ord INTEGER NOT NULL DEFAULT 0 CHECK (ord >= 0),
        snapshot TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agent_context_pins_scope_message_unique
        ON agent_context_pins(project_id, session_id, episode_id, message_id);
      CREATE INDEX IF NOT EXISTS agent_context_pins_recall_idx
        ON agent_context_pins(project_id, session_id, episode_id, enabled, ord);
    `);
  })();
}

/**
 * 有些库的最后一条迁移时间戳比打包的 0004 continuity 迁移更晚，却缺它的结构
 * （例如历史被压平后升级）。这里按实际形状收敛，保证启动幂等，且中断的修复不会只装一半契约。
 *
 * 只有「前一条迁移已应用且 continuity 形状已经开始出现」时才动手：否则会把一个从没跑过
 * continuity 的库强行推成 0004 的形状。
 */
function ensureContinuitySchemaCompatibility(db: MuvkaDb, folder: string): void {
  const journal = JSON.parse(
    readFileSync(join(folder, "meta", "_journal.json"), "utf8"),
  ) as DrizzleJournal;
  const continuityEntry = journal.entries.find((entry) => entry.idx === 4);
  if (!continuityEntry) return;
  const migrationPath = join(folder, `${continuityEntry.tag}.sql`);
  if (!existsSync(migrationPath)) return;
  const lastMigration = db.$client
    .prepare("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
    .get() as { created_at: number } | undefined;
  // 最后一条登记记录的 when 都没越过 0004，说明它本来就没被跳过，交给 drizzle 正常执行。
  if (!lastMigration || Number(lastMigration.created_at) < continuityEntry.when) return;
  const migrationHash = createHash("sha256")
    .update(readFileSync(migrationPath, "utf8"))
    .digest("hex");

  db.$client.transaction(() => {
    convergeContinuityBindingTable(db);
    if (!columnExists(db, "script_episodes", "continuity_policy")) {
      db.$client.exec(
        "ALTER TABLE script_episodes ADD COLUMN continuity_policy TEXT NOT NULL DEFAULT 'manual'",
      );
    }
    if (!columnExists(db, "script_episodes", "continuity_enforcement")) {
      db.$client.exec(
        "ALTER TABLE script_episodes ADD COLUMN continuity_enforcement TEXT NOT NULL DEFAULT 'off'",
      );
    }
    // 形状没完全符合 0004 就抛错回滚：宁可下次启动重试，也不登记一条对不上的迁移。
    if (!continuitySchemaIsComplete(db)) {
      throw new Error(
        "Continuity schema compatibility repair did not converge to the 0004 contract",
      );
    }
    const migrationRegistered = db.$client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(migrationHash);
    if (!migrationRegistered) {
      db.$client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(migrationHash, continuityEntry.when);
    }
  })();
}

/** 0004 契约里绑定表的列，顺序即建表顺序；缺列或多出列都视为形状不符，触发重建。 */
const CONTINUITY_BINDING_COLUMNS = [
  "id",
  "project_id",
  "script_episode_id",
  "character_asset_id",
  "bound_asset_kind",
  "bound_asset_id",
] as const;

/**
 * 把 `episode_character_bindings` 收敛成 0004 契约的形状。
 *
 * 表不存在就建；形状已对就返回不动。形状不符时：有数据的表拒绝重建（改为抛错，
 * 因为 SQLite 无法安全地改列，重建会丢数据），空表则先建临时表再改名——
 * 临时表名残留也视为异常并抛错，避免覆盖上次中断的中间产物。
 */
function convergeContinuityBindingTable(db: MuvkaDb): void {
  if (!tableExists(db, "episode_character_bindings")) {
    createContinuityBindingTable(db, "episode_character_bindings");
    createContinuityBindingIndexes(db);
    return;
  }
  if (continuityBindingTableIsComplete(db)) return;

  const existingColumns = db.$client
    .prepare('PRAGMA table_info("episode_character_bindings")')
    .all() as { name: string }[];
  const expectedColumns = new Set<string>(CONTINUITY_BINDING_COLUMNS);
  const missingColumns = CONTINUITY_BINDING_COLUMNS.filter(
    (column) => !existingColumns.some((existing) => existing.name === column),
  );
  const unexpectedColumns = existingColumns.filter((column) => !expectedColumns.has(column.name));
  const rowCount = db.$client
    .prepare("SELECT COUNT(*) AS count FROM episode_character_bindings")
    .get() as { count: number };
  if (rowCount.count > 0 && (missingColumns.length > 0 || unexpectedColumns.length > 0)) {
    throw new Error(
      `Cannot safely repair episode_character_bindings with data: missing columns [${missingColumns.join(", ")}], unexpected columns [${unexpectedColumns.map((column) => column.name).join(", ")}]`,
    );
  }

  const rebuildTable = "__episode_character_bindings_continuity_rebuild";
  if (tableExists(db, rebuildTable)) {
    throw new Error(
      `Cannot safely repair episode_character_bindings: ${rebuildTable} already exists`,
    );
  }
  createContinuityBindingTable(db, rebuildTable);
  if (rowCount.count > 0) {
    // 有数据还能走到这里，说明列没缺没多，差异在 FK/CHECK/索引上；按列名整表搬运。
    const columns = CONTINUITY_BINDING_COLUMNS.join(", ");
    db.$client.exec(
      `INSERT INTO "${rebuildTable}" (${columns}) SELECT ${columns} FROM episode_character_bindings`,
    );
  }
  db.$client.exec(`
    DROP TABLE episode_character_bindings;
    ALTER TABLE "${rebuildTable}" RENAME TO episode_character_bindings;
  `);
  createContinuityBindingIndexes(db);
}

/** 按给定表名建绑定表；重建时传临时表名，建完再改名（SQLite 不支持直接改列）。 */
function createContinuityBindingTable(db: MuvkaDb, table: string): void {
  db.$client.exec(`
    CREATE TABLE "${table}" (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      script_episode_id TEXT NOT NULL REFERENCES script_episodes(id),
      character_asset_id TEXT NOT NULL REFERENCES assets(id),
      bound_asset_kind TEXT NOT NULL DEFAULT 'asset'
        CONSTRAINT ecb_bound_asset_kind_check
        CHECK (bound_asset_kind IN ('asset', 'derived_asset')),
      bound_asset_id TEXT NOT NULL
    )
  `);
}

/** 建 4 个索引；重建表后必须重跑，因为 DROP TABLE 会一并带走旧索引。 */
function createContinuityBindingIndexes(db: MuvkaDb): void {
  db.$client.exec(`
    CREATE UNIQUE INDEX ecb_episode_character_unique
      ON episode_character_bindings (script_episode_id, character_asset_id);
    CREATE INDEX ecb_project_idx ON episode_character_bindings (project_id);
    CREATE INDEX ecb_character_idx ON episode_character_bindings (character_asset_id);
    CREATE INDEX ecb_bound_target_idx
      ON episode_character_bindings (bound_asset_kind, bound_asset_id);
  `);
}

/** 0004 的完整契约：绑定表形状 + 剧集两个 continuity 列的类型/非空/默认值。 */
function continuitySchemaIsComplete(db: MuvkaDb): boolean {
  return (
    continuityBindingTableIsComplete(db) &&
    columnDefinitionMatches(db, "script_episodes", "continuity_policy", "TEXT", 1, "'manual'") &&
    columnDefinitionMatches(db, "script_episodes", "continuity_enforcement", "TEXT", 1, "'off'")
  );
}

/**
 * 比对某一列在 PRAGMA 里的声明：类型（大写比较）、是否 NOT NULL、默认值字面量。
 * `defaultValue` 传 SQLite 原样返回的表达式文本（如 `"'manual'"`，含引号）。
 */
function columnDefinitionMatches(
  db: MuvkaDb,
  table: string,
  name: string,
  type: string,
  notnull: number,
  defaultValue: string | null,
): boolean {
  const columns = db.$client.prepare(`PRAGMA table_info("${table}")`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
  }[];
  const column = columns.find((candidate) => candidate.name === name);
  return (
    column?.type.toUpperCase() === type &&
    column.notnull === notnull &&
    column.dflt_value === defaultValue
  );
}

/**
 * 逐项校验绑定表是否完全符合 0004：列（类型/非空/默认/主键）、外键目标、CHECK 表达式、4 个索引的列顺序。
 *
 * 不完整的表要么被重建（空表）要么让启动抛错（有数据），所以这里必须查得够细——
 * 只看表是否存在会把「结构不对但表在」的库放过去。
 */
function continuityBindingTableIsComplete(db: MuvkaDb): boolean {
  if (!tableExists(db, "episode_character_bindings")) return false;
  const columns = db.$client.prepare('PRAGMA table_info("episode_character_bindings")').all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }[];
  const expectedColumns: Record<
    (typeof CONTINUITY_BINDING_COLUMNS)[number],
    { type: string; notnull: number; dfltValue: string | null; pk: number }
  > = {
    id: { type: "TEXT", notnull: 1, dfltValue: null, pk: 1 },
    project_id: { type: "TEXT", notnull: 1, dfltValue: null, pk: 0 },
    script_episode_id: { type: "TEXT", notnull: 1, dfltValue: null, pk: 0 },
    character_asset_id: { type: "TEXT", notnull: 1, dfltValue: null, pk: 0 },
    bound_asset_kind: { type: "TEXT", notnull: 1, dfltValue: "'asset'", pk: 0 },
    bound_asset_id: { type: "TEXT", notnull: 1, dfltValue: null, pk: 0 },
  };
  if (
    columns.length !== CONTINUITY_BINDING_COLUMNS.length ||
    !CONTINUITY_BINDING_COLUMNS.every((name) => {
      const column = columns.find((candidate) => candidate.name === name);
      const expected = expectedColumns[name];
      return (
        column?.type.toUpperCase() === expected.type &&
        column.notnull === expected.notnull &&
        column.dflt_value === expected.dfltValue &&
        column.pk === expected.pk
      );
    })
  ) {
    return false;
  }

  const foreignKeys = db.$client
    .prepare('PRAGMA foreign_key_list("episode_character_bindings")')
    .all() as { table: string; from: string; to: string; on_update: string; on_delete: string }[];
  const expectedForeignKeys = [
    { table: "script_episodes", from: "script_episode_id", to: "id" },
    { table: "assets", from: "character_asset_id", to: "id" },
  ];
  if (
    foreignKeys.length !== expectedForeignKeys.length ||
    !expectedForeignKeys.every((expected) =>
      foreignKeys.some(
        (candidate) =>
          candidate.table === expected.table &&
          candidate.from === expected.from &&
          candidate.to === expected.to &&
          candidate.on_update.toUpperCase() === "NO ACTION" &&
          candidate.on_delete.toUpperCase() === "NO ACTION",
      ),
    )
  ) {
    return false;
  }

  const tableSql = db.$client
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("episode_character_bindings") as { sql: string } | undefined;
  if (
    !tableSql?.sql.match(
      /CHECK\s*\(\s*(?:(?:"|`|\[)?episode_character_bindings(?:"|`|\])?\s*\.\s*)?(?:"|`|\[)?bound_asset_kind(?:"|`|\])?\s+IN\s*\(\s*'asset'\s*,\s*'derived_asset'\s*\)\s*\)/i,
    )
  ) {
    return false;
  }

  const expectedIndexes = [
    {
      name: "ecb_episode_character_unique",
      unique: 1,
      columns: ["script_episode_id", "character_asset_id"],
    },
    { name: "ecb_project_idx", unique: 0, columns: ["project_id"] },
    { name: "ecb_character_idx", unique: 0, columns: ["character_asset_id"] },
    { name: "ecb_bound_target_idx", unique: 0, columns: ["bound_asset_kind", "bound_asset_id"] },
  ] as const;
  const indexes = db.$client.prepare('PRAGMA index_list("episode_character_bindings")').all() as {
    name: string;
    unique: number;
  }[];
  return expectedIndexes.every((expected) => {
    const index = indexes.find((candidate) => candidate.name === expected.name);
    if (!index || index.unique !== expected.unique) return false;
    const indexColumns = db.$client.prepare(`PRAGMA index_info("${expected.name}")`).all() as {
      name: string;
    }[];
    return (
      indexColumns.length === expected.columns.length &&
      expected.columns.every((column, position) => indexColumns[position]?.name === column)
    );
  });
}

/** `drizzle/meta/_journal.json` 里的一条迁移登记；`when` 是 drizzle 用来判断先后顺序的毫秒时间戳。 */
interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
}

/** 迁移 journal 的最小读取形状（只用到 entries）。 */
interface DrizzleJournal {
  entries: JournalEntry[];
}

/**
 * 调和旧库的迁移登记，避免压平 baseline 把老库卡死。
 *
 * 背景：20 个迁移被压平成单一 0000_baseline，而旧库 `__drizzle_migrations` 里有 18 条记录；
 * drizzle migrator 取最大 created_at 与 baseline 的 when 比较，baseline 更大会去重跑 CREATE TABLE，
 * 抛错让 `serverContext()` 初始化失败，所有 API 返回 server_error。见
 * `docs/fixlog/20260708-server_error-旧库迁移不兼容.md`。
 *
 * 策略：旧库已有业务行时把 baseline（以及各后续条目的 hash 在形状已存在时）登记为已应用，
 * 让 drizzle 跳过。设计上只承诺「不崩溃」，不保证老库 schema 与当前完全等价。
 * 每个条目一个独立判断块，只看形状是否已具备；其中 0004、0009、0010、0011 还要确认前一条
 * 真的已应用——先登记一个更晚的时间戳会让 drizzle 跳过它前面的迁移。
 */
function reconcileLegacyMigrations(db: MuvkaDb, folder: string) {
  const client = db.$client;

  const tableRow = client
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get() as { name: string } | undefined;
  // 从没跑过迁移的新库没有这张表：交给 drizzle 正常执行 baseline。
  if (!tableRow) return;

  const journalPath = join(folder, "meta", "_journal.json");
  let journal: DrizzleJournal;
  try {
    journal = JSON.parse(readFileSync(journalPath, "utf8")) as DrizzleJournal;
  } catch {
    // 调和只是尽力兜底；journal 缺失或损坏不该成为启动崩溃点，直接退出，
    // 让 drizzle 自己的 migrator 去报可操作的错误。
    return;
  }
  if (journal.entries.length === 0) return;

  const baselineEntry = journal.entries[0];
  if (!baselineEntry) return;
  const baselineSqlPath = join(folder, `${baselineEntry.tag}.sql`);
  const baselineSql = readFileSync(baselineSqlPath, "utf8");
  // hash 必须与 drizzle 登记时用的算法一致（sha256 of SQL 文本），否则对不上记录会重复执行。
  const baselineHash = createHash("sha256").update(baselineSql).digest("hex");

  const countRow = client.prepare("SELECT COUNT(*) as count FROM __drizzle_migrations").get() as {
    count: number;
  };
  // 一条记录都没有的库走正常迁移路径，不需要调和。
  if (countRow.count === 0) return;

  const alreadyApplied = client
    .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
    .get(baselineHash) as { hash: string } | undefined;
  if (!alreadyApplied) {
    client
      .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
      .run(baselineHash, baselineEntry.when);
  }

  // 历史 fixture / 旧库可能只有最小的兼容表。0001 promo 迁移依赖 assets 与 video_tracks 两张
  // baseline 表：两张都不在时把它登记为已应用，保持旧的「不重建」行为，再由
  // ensureLegacySchemaCompatibility 走补列路径；完整的旧库仍会正常执行 0001。
  const promoEntry = journal.entries.find((entry) => entry.idx === 1);
  const targetTablesPresent = ["assets", "video_tracks"].every((table) => tableExists(db, table));
  const promoSchemaAlreadyPresent =
    tableExists(db, "promo_batch_runs") &&
    columnExists(db, "assets", "sheet_kind") &&
    columnExists(db, "video_tracks", "aspect_ratio") &&
    columnExists(db, "video_tracks", "resolution");
  if (promoEntry && (!targetTablesPresent || promoSchemaAlreadyPresent)) {
    const promoSqlPath = join(folder, `${promoEntry.tag}.sql`);
    const promoHash = createHash("sha256").update(readFileSync(promoSqlPath, "utf8")).digest("hex");
    const promoAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(promoHash) as { hash: string } | undefined;
    if (!promoAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(promoHash, promoEntry.when);
    }
  }

  // idx 2 = 镜头控制（video_candidates 的 origin/source_*，video_track_references 的 hold_sec/segment_note）：
  // 形状已在的库（例如迁移历史被重置后重建的 fixture）不能再让 drizzle 重跑 ALTER TABLE。
  const cameraEntry = journal.entries.find((entry) => entry.idx === 2);
  const cameraColumnsPresent =
    tableExists(db, "video_candidates") &&
    tableExists(db, "video_track_references") &&
    ["origin", "source_candidate_id", "source_track_id"].every((column) =>
      columnExists(db, "video_candidates", column),
    ) &&
    ["hold_sec", "segment_note"].every((column) =>
      columnExists(db, "video_track_references", column),
    );
  if (cameraEntry && cameraColumnsPresent) {
    const cameraSqlPath = join(folder, `${cameraEntry.tag}.sql`);
    const cameraHash = createHash("sha256")
      .update(readFileSync(cameraSqlPath, "utf8"))
      .digest("hex");
    const applied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(cameraHash) as { hash: string } | undefined;
    if (!applied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(cameraHash, cameraEntry.when);
    }
  }

  // idx 3 = 资产标签（assets 的 tags/project_default_visible、derived_assets 的 tags）。
  const assetTagsEntry = journal.entries.find((entry) => entry.idx === 3);
  const assetTagsSchemaPresent =
    columnExists(db, "assets", "tags") &&
    columnExists(db, "assets", "project_default_visible") &&
    columnExists(db, "derived_assets", "tags");
  if (assetTagsEntry && assetTagsSchemaPresent) {
    const assetTagsSqlPath = join(folder, `${assetTagsEntry.tag}.sql`);
    const assetTagsHash = createHash("sha256")
      .update(readFileSync(assetTagsSqlPath, "utf8"))
      .digest("hex");
    const assetTagsAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(assetTagsHash) as { hash: string } | undefined;
    if (!assetTagsAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(assetTagsHash, assetTagsEntry.when);
    }
  }

  // idx 4 = continuity（绑定表 + 剧集两个策略列）。除了形状已在，还要求前一条（idx 3）确实已应用：
  // 否则提前登记 0004 会让 drizzle 按时间戳跳过它前面的迁移。
  const continuityEntry = journal.entries.find((entry) => entry.idx === 4);
  const previousEntry = journal.entries
    .filter((entry) => entry.idx < (continuityEntry?.idx ?? 0))
    .sort((left, right) => right.idx - left.idx)[0];
  const previousMigrationApplied = previousEntry
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(previousEntry.when),
      )
    : false;
  const continuityShapeStarted =
    tableExists(db, "episode_character_bindings") ||
    columnExists(db, "script_episodes", "continuity_policy") ||
    columnExists(db, "script_episodes", "continuity_enforcement");
  if (continuityEntry && previousMigrationApplied && continuityShapeStarted) {
    client.transaction(() => {
      convergeContinuityBindingTable(db);
      if (!columnExists(db, "script_episodes", "continuity_policy")) {
        client.exec(
          "ALTER TABLE script_episodes ADD COLUMN continuity_policy TEXT NOT NULL DEFAULT 'manual'",
        );
      }
      if (!columnExists(db, "script_episodes", "continuity_enforcement")) {
        client.exec(
          "ALTER TABLE script_episodes ADD COLUMN continuity_enforcement TEXT NOT NULL DEFAULT 'off'",
        );
      }
      if (!continuitySchemaIsComplete(db)) {
        throw new Error(
          "Cannot safely register continuity migration: existing schema does not match the 0004 contract",
        );
      }
      const continuitySqlPath = join(folder, `${continuityEntry.tag}.sql`);
      const continuityHash = createHash("sha256")
        .update(readFileSync(continuitySqlPath, "utf8"))
        .digest("hex");
      const continuityAlreadyApplied = client
        .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
        .get(continuityHash) as { hash: string } | undefined;
      if (!continuityAlreadyApplied) {
        client
          .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
          .run(continuityHash, continuityEntry.when);
      }
    })();
  }

  // idx 5 = provider 按用户分域（provider_configs.user_id、两张 reference 表的 config_id）。
  const providerUserScopeEntry = journal.entries.find((entry) => entry.idx === 5);
  const providerUserScopeSchemaPresent =
    columnExists(db, "provider_configs", "user_id") &&
    columnExists(db, "provider_file_references", "config_id") &&
    columnExists(db, "provider_skill_references", "config_id");
  if (providerUserScopeEntry && providerUserScopeSchemaPresent) {
    const providerUserScopeSqlPath = join(folder, `${providerUserScopeEntry.tag}.sql`);
    const providerUserScopeHash = createHash("sha256")
      .update(readFileSync(providerUserScopeSqlPath, "utf8"))
      .digest("hex");
    const providerUserScopeAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(providerUserScopeHash) as { hash: string } | undefined;
    if (!providerUserScopeAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(providerUserScopeHash, providerUserScopeEntry.when);
    }
  }

  // idx 6 = Agent 召回（agent_decision_candidates / agent_context_pins / creative_memory 决策列）
  // 与交付质量（delivery_gate_* / delivery_timeline* / delivery_variant_*）合并在一个增量迁移里。
  // 形状已在的库（迁移历史被重置后重建的 fixture）不能再让 drizzle 重跑 CREATE TABLE。
  const deliveryQualityEntry = journal.entries.find((entry) => entry.idx === 6);
  const deliveryQualitySchemaPresent =
    tableExists(db, "delivery_gate_runs") &&
    tableExists(db, "delivery_gate_results") &&
    tableExists(db, "delivery_timelines") &&
    tableExists(db, "delivery_timeline_items") &&
    tableExists(db, "delivery_variant_groups") &&
    tableExists(db, "delivery_variant_members") &&
    tableExists(db, "agent_decision_candidates") &&
    tableExists(db, "agent_context_pins") &&
    columnExists(db, "creative_memory", "decision_key");
  if (deliveryQualityEntry && deliveryQualitySchemaPresent) {
    const deliveryQualitySqlPath = join(folder, `${deliveryQualityEntry.tag}.sql`);
    const deliveryQualityHash = createHash("sha256")
      .update(readFileSync(deliveryQualitySqlPath, "utf8"))
      .digest("hex");
    const deliveryQualityAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(deliveryQualityHash) as { hash: string } | undefined;
    if (!deliveryQualityAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(deliveryQualityHash, deliveryQualityEntry.when);
    }
  }

  // 2026-08-26（多模态创作工作台对标优化 D-002）：idx 7 给 storyboards 加 blocking。
  // 列已在的库（迁移历史被重置后重建的 fixture）不能再让 drizzle 重跑 ALTER TABLE ADD COLUMN。
  const blockingEntry = journal.entries.find((entry) => entry.idx === 7);
  const blockingSchemaPresent = columnExists(db, "storyboards", "blocking");
  if (blockingEntry && blockingSchemaPresent) {
    const blockingSqlPath = join(folder, `${blockingEntry.tag}.sql`);
    const blockingHash = createHash("sha256")
      .update(readFileSync(blockingSqlPath, "utf8"))
      .digest("hex");
    const blockingAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(blockingHash) as { hash: string } | undefined;
    if (!blockingAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(blockingHash, blockingEntry.when);
    }
  }

  // 2026-09-05（提示词生成与媒体生成原子化）：idx 8 给 assets/derived_assets/storyboards 加
  // prompt_status。三列都已在的库不能再让 drizzle 重跑 ALTER TABLE ADD COLUMN。
  const promptStatusEntry = journal.entries.find((entry) => entry.idx === 8);
  const promptStatusSchemaPresent =
    columnExists(db, "assets", "prompt_status") &&
    columnExists(db, "derived_assets", "prompt_status") &&
    columnExists(db, "storyboards", "prompt_status");
  if (promptStatusEntry && promptStatusSchemaPresent) {
    const promptStatusSqlPath = join(folder, `${promptStatusEntry.tag}.sql`);
    const promptStatusHash = createHash("sha256")
      .update(readFileSync(promptStatusSqlPath, "utf8"))
      .digest("hex");
    const promptStatusAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(promptStatusHash) as { hash: string } | undefined;
    if (!promptStatusAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(promptStatusHash, promptStatusEntry.when);
    }
  }

  // 2026-09-12：idx 9 把 schema.ts 的视听创作方案（operation-node 图）表补齐——
  // operation_edges/operation_node_revisions/production_runs 等——外加一批派生列
  // （media_candidates.has_native_audio，video_candidates/video_tracks 的远端任务与快照引用）。
  // 形状已在的库（迁移历史被重置后重建的 fixture）不能让 drizzle 重跑 CREATE TABLE / ADD COLUMN。
  const operationGraphEntry = journal.entries.find((entry) => entry.idx === 9);
  const operationGraphPreviousEntry = journal.entries
    .filter((entry) => entry.idx < (operationGraphEntry?.idx ?? 0))
    .sort((left, right) => right.idx - left.idx)[0];
  const operationGraphPreviousApplied = operationGraphPreviousEntry
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(operationGraphPreviousEntry.when),
      )
    : false;
  const operationGraphShapeStarted =
    tableExists(db, "operation_command_receipts") ||
    tableExists(db, "operation_edges") ||
    tableExists(db, "operation_node_revisions") ||
    tableExists(db, "production_budget_events") ||
    tableExists(db, "production_events") ||
    tableExists(db, "production_operations") ||
    tableExists(db, "production_runs") ||
    tableExists(db, "workflow_definitions") ||
    columnExists(db, "media_candidates", "has_native_audio") ||
    columnExists(db, "video_tracks", "remote_job_id");
  if (operationGraphEntry && operationGraphPreviousApplied && operationGraphShapeStarted) {
    // 形状收敛归各兼容钩子所有；本函数只管 drizzle 的迁移登记，不在这里放第二份
    // CREATE/ALTER/索引语句。
    ensureProductionRunSchema(db);
    ensureOperationNodeSchema(db);
    ensureCommerceSchema(db);
  }
  const operationGraphSchemaPresent =
    tableExists(db, "operation_command_receipts") &&
    tableExists(db, "operation_edges") &&
    tableExists(db, "operation_node_revisions") &&
    tableExists(db, "production_budget_events") &&
    tableExists(db, "production_events") &&
    tableExists(db, "production_operations") &&
    tableExists(db, "production_runs") &&
    tableExists(db, "workflow_definitions") &&
    columnExists(db, "operation_node_revisions", "legacy_only") &&
    columnExists(db, "production_operations", "native_output_kind") &&
    columnExists(db, "media_candidates", "has_native_audio") &&
    columnExists(db, "video_candidates", "generation_snapshot_ref") &&
    columnExists(db, "video_candidates", "billing_reference") &&
    columnExists(db, "video_tracks", "remote_job_id") &&
    columnExists(db, "video_tracks", "generation_snapshot_ref");
  if (operationGraphEntry && operationGraphSchemaPresent) {
    const operationGraphSqlPath = join(folder, `${operationGraphEntry.tag}.sql`);
    const operationGraphHash = createHash("sha256")
      .update(readFileSync(operationGraphSqlPath, "utf8"))
      .digest("hex");
    const operationGraphAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(operationGraphHash) as { hash: string } | undefined;
    if (!operationGraphAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(operationGraphHash, operationGraphEntry.when);
    }
  }

  // 2026-09-12（首页会话式生成与项目选择）：idx 10 建创建台的表——creation_scopes/
  // creation_threads/media_asset_versions/media_asset_memberships，以及生成血缘五表
  // （generation_requests/inputs/attempts/outputs/events）。形状已在的库不能再重跑 CREATE TABLE。
  const creationHomeEntry = journal.entries.find((entry) => entry.idx === 10);
  const creationHomeTablesPresent =
    tableExists(db, "creation_scopes") &&
    tableExists(db, "creation_threads") &&
    tableExists(db, "media_asset_versions") &&
    tableExists(db, "media_asset_memberships") &&
    tableExists(db, "generation_requests") &&
    tableExists(db, "generation_request_inputs") &&
    tableExists(db, "generation_attempts") &&
    tableExists(db, "generation_request_outputs") &&
    tableExists(db, "generation_events");
  const creationHomePreviousEntry = journal.entries
    .filter((entry) => entry.idx < (creationHomeEntry?.idx ?? 0))
    .sort((left, right) => right.idx - left.idx)[0];
  const creationHomePreviousApplied = creationHomePreviousEntry
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(creationHomePreviousEntry.when),
      )
    : false;
  if (creationHomeEntry && creationHomePreviousApplied && creationHomeTablesPresent) {
    client.transaction(() => {
      if (!columnExists(db, "media_candidates", "scope_id")) {
        client.exec("ALTER TABLE media_candidates ADD COLUMN scope_id TEXT");
      }
      if (!columnExists(db, "tasks", "scope_id")) {
        client.exec("ALTER TABLE tasks ADD COLUMN scope_id TEXT");
      }
      client.exec(`
        CREATE INDEX IF NOT EXISTS media_candidates_scope_idx
          ON media_candidates(scope_id, created_at);
        CREATE INDEX IF NOT EXISTS tasks_scope_idx
          ON tasks(scope_id, state, created_at);
      `);
    })();
  }
  const creationHomeSchemaPresent =
    creationHomeTablesPresent &&
    columnExists(db, "tasks", "scope_id") &&
    columnExists(db, "media_candidates", "scope_id");
  if (creationHomeEntry && creationHomeSchemaPresent) {
    const creationHomeSqlPath = join(folder, `${creationHomeEntry.tag}.sql`);
    const creationHomeHash = createHash("sha256")
      .update(readFileSync(creationHomeSqlPath, "utf8"))
      .digest("hex");
    const creationHomeAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(creationHomeHash) as { hash: string } | undefined;
    if (!creationHomeAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(creationHomeHash, creationHomeEntry.when);
    }
  }

  // idx 11 把个人供应商表与可空的冻结输入列合并在一条迁移里。若兼容代码已经补出这些列，
  // 先幂等重放表/索引语句，并确认紧邻的前一条迁移已应用后才登记这条合并 SQL——
  // 提前登记一个更晚的时间戳会让 drizzle 跳过前一条。
  const imageSnapshotEntry = journal.entries.find((entry) => entry.idx === 11);
  const imageSnapshotPredecessor = journal.entries
    .filter((entry) => entry.idx < 11)
    .sort((left, right) => right.idx - left.idx)[0];
  const imageSnapshotPredecessorApplied = imageSnapshotPredecessor
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(imageSnapshotPredecessor.when),
      )
    : true;
  const frozenColumnStarted =
    tableExists(db, "media_candidates") &&
    (columnExists(db, "media_candidates", "generation_snapshot_ref") ||
      columnExists(db, "media_candidates", "input_fingerprint"));
  if (imageSnapshotEntry && imageSnapshotPredecessorApplied && frozenColumnStarted) {
    const imageSnapshotSqlPath = join(folder, `${imageSnapshotEntry.tag}.sql`);
    const imageSnapshotSql = readFileSync(imageSnapshotSqlPath, "utf8");
    db.$client.transaction(() => {
      for (const statement of imageSnapshotSql.split(/--> statement-breakpoint/)) {
        const sql = statement.trim();
        if (!sql) continue;
        // 只跳过「两条 ADD COLUMN 且列已在」的语句；其余语句原样重放，保持与迁移 SQL 一致。
        const column = sql.match(
          /^ALTER TABLE [`"]?media_candidates[`"]? ADD [`"]?(generation_snapshot_ref|input_fingerprint)[`"]?\s/i,
        )?.[1];
        if (column && columnExists(db, "media_candidates", column)) continue;
        client.exec(sql);
      }
    })();
    const imageSnapshotHash = createHash("sha256").update(imageSnapshotSql).digest("hex");
    const imageSnapshotAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(imageSnapshotHash) as { hash: string } | undefined;
    if (!imageSnapshotAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(imageSnapshotHash, imageSnapshotEntry.when);
    }
  }

  // 2026-09-25（20260925 反馈：`@` 参考菜单要显示图片名与缩略图）：idx 12 给
  // `media_asset_versions` 加可空的 `display_name` 列。库里已经有这一列时（例如迁移历史
  // 被重置后重建的 fixture），不能让 drizzle 的 migrator 再跑一次这条 `ALTER TABLE`。
  // 步骤同 idx 11：确认紧邻的前一条迁移已应用（提前登记更晚的时间戳会让 drizzle 跳过它
  // 前面的迁移）→ 在事务里逐条重放 idx 12 的 SQL → 按 SQL 文本的 sha256 登记
  // `__drizzle_migrations`（已有该 hash 就跳过登记）。
  // 幂等：重放只加列、列已在的语句会跳过，登记缺失时下次启动补上，中断后重跑安全。
  // 失败语义：读不到 idx 12 的 SQL 文件会直接抛出、启动失败，这里没有 try/catch 兜底——
  // 免得库停在缺列的旧形状上，等写入 `display_name` 时才炸；journal 缺失或损坏才是直接返回。
  const displayNameEntry = journal.entries.find((entry) => entry.idx === 12);
  const displayNamePredecessor = journal.entries
    .filter((entry) => entry.idx < 12)
    .sort((left, right) => right.idx - left.idx)[0];
  const displayNamePredecessorApplied = displayNamePredecessor
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(displayNamePredecessor.when),
      )
    : true;
  const displayNameColumnStarted =
    tableExists(db, "media_asset_versions") &&
    columnExists(db, "media_asset_versions", "display_name");
  if (displayNameEntry && displayNamePredecessorApplied && displayNameColumnStarted) {
    const displayNameSqlPath = join(folder, `${displayNameEntry.tag}.sql`);
    const displayNameSql = readFileSync(displayNameSqlPath, "utf8");
    db.$client.transaction(() => {
      for (const statement of displayNameSql.split(/--> statement-breakpoint/)) {
        const sql = statement.trim();
        if (!sql) continue;
        const column = sql.match(
          /^ALTER TABLE [`"]?media_asset_versions[`"]? ADD [`"]?(display_name)[`"]?\s/i,
        )?.[1];
        // 只跳过「ADD COLUMN 且列已在」的语句；其余原样重放，保持与迁移 SQL 一致。
        if (column && columnExists(db, "media_asset_versions", column)) continue;
        client.exec(sql);
      }
    })();
    const displayNameHash = createHash("sha256").update(displayNameSql).digest("hex");
    const displayNameAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(displayNameHash) as { hash: string } | undefined;
    if (!displayNameAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(displayNameHash, displayNameEntry.when);
    }
  }

  // 2026-10-09（连贯性确认记忆与自动修复）：idx 13 给 `script_episodes` 加可空的
  // `continuity_ack` 列。库形状已在（baseline 建齐或本钩子先补）而迁移记录缺失的旧库上，
  // 不登记就会让 drizzle 重放这条 ALTER 并撞「duplicate column」。步骤同 idx 12：
  // 确认 idx 12 已应用 → 事务内逐条重放 idx 13 SQL（列已在的 ADD 语句跳过）→ 按 SQL 文本
  // 的 sha256 幂等登记。失败语义同 idx 12：读不到 SQL 直接抛，不让库停在中间形状。
  const continuityAckEntry = journal.entries.find((entry) => entry.idx === 13);
  const continuityAckPredecessor = journal.entries
    .filter((entry) => entry.idx < 13)
    .sort((left, right) => right.idx - left.idx)[0];
  const continuityAckPredecessorApplied = continuityAckPredecessor
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(continuityAckPredecessor.when),
      )
    : true;
  const continuityAckColumnStarted =
    tableExists(db, "script_episodes") && columnExists(db, "script_episodes", "continuity_ack");
  if (continuityAckEntry && continuityAckPredecessorApplied && continuityAckColumnStarted) {
    const continuityAckSqlPath = join(folder, `${continuityAckEntry.tag}.sql`);
    const continuityAckSql = readFileSync(continuityAckSqlPath, "utf8");
    db.$client.transaction(() => {
      for (const statement of continuityAckSql.split(/--> statement-breakpoint/)) {
        const sql = statement.trim();
        if (!sql) continue;
        const column = sql.match(
          /^ALTER TABLE [`"]?script_episodes[`"]? ADD [`"]?(continuity_ack)[`"]?\s/i,
        )?.[1];
        // 只跳过「ADD COLUMN 且列已在」的语句；其余原样重放，保持与迁移 SQL 一致。
        if (column && columnExists(db, "script_episodes", column)) continue;
        client.exec(sql);
      }
    })();
    const continuityAckHash = createHash("sha256").update(continuityAckSql).digest("hex");
    const continuityAckAlreadyApplied = client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(continuityAckHash) as { hash: string } | undefined;
    if (!continuityAckAlreadyApplied) {
      client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(continuityAckHash, continuityAckEntry.when);
    }
  }

  // 2026-10-12（成片质量审计与配音架构调整 U4）：idx 14 给 `projects` 加可空的
  // `narration_voice_id` 列。列已在而迁移记录缺失的库（baseline 调和后重放当前形状）不登记
  // 会让 drizzle 重放这条 ALTER 并撞「duplicate column」。语义同 idx 12 / 13。
  // 列已改名为 `narrator_voice_profile_id`（idx 17）的库同样算已具备 idx 14 的形状：只登记、不重放。
  replayRegisteredMigration(
    db,
    folder,
    journal,
    14,
    () =>
      tableExists(db, "projects") &&
      (columnExists(db, "projects", "narration_voice_id") ||
        columnExists(db, "projects", "narrator_voice_profile_id")),
    () => null,
  );

  // 2026-10-12（角色设定板人工确认门 U2）：idx 15 给 `assets` 加 `sheet_confirmed_image_path` 并把
  // 存量角色的当前图一次性标为已确认。重放时回填只补仍为 NULL 的行，不覆盖用户之后的重置。
  replayRegisteredAddColumnMigration(
    db,
    folder,
    journal,
    15,
    "assets",
    "sheet_confirmed_image_path",
  );

  // 2026-10-12（音色库与音效素材库）：idx 16 新建 voice_profiles / sound_library_entries /
  // project_sound_choices。表已在而迁移记录缺失的库按 IF NOT EXISTS 重放并登记，免得 drizzle
  // 重放 CREATE 撞「table already exists」。
  replayRegisteredCreateTablesMigration(db, folder, journal, 16, [
    "voice_profiles",
    "sound_library_entries",
    "project_sound_choices",
  ]);

  // 2026-10-12（音色绑定旧结构退役）：idx 17 改名 `projects.narration_voice_id`、删除
  // `audio_bindings` 与 `assets.voice_id`，并把既有音色转成预设 profile。结构已是终态（新列都在）而
  // 迁移记录缺失的库只登记、不重放：重放会重复改名 / 重复删列。
  replayRegisteredMigration(
    db,
    folder,
    journal,
    17,
    () =>
      columnExists(db, "projects", "narrator_voice_profile_id") &&
      columnExists(db, "assets", "voice_profile_id"),
    () => null,
  );

  // 2026-10-12（成片装配入口）：idx 18 新建 delivery_compilations / delivery_compilation_members。
  // 表已在而迁移记录缺失的库按 IF NOT EXISTS 重放并登记。
  replayRegisteredCreateTablesMigration(db, folder, journal, 18, [
    "delivery_compilations",
    "delivery_compilation_members",
  ]);

  // 2026-11-05（能力升级三期）：idx 19 同时新建多张表、给多张表加列并改写视频候选失败终态。
  // 任一新结构已在而迁移记录缺失的库按幂等形式重放：建表建索引加 IF NOT EXISTS，
  // 已在的 ADD COLUMN 跳过，UPDATE 本身可重复执行。
  replayRegisteredMigration(
    db,
    folder,
    journal,
    19,
    () =>
      tableExists(db, "agent_queued_inputs") ||
      tableExists(db, "provider_trials") ||
      tableExists(db, "media_candidate_sources") ||
      columnExists(db, "projects", "import_state"),
    (sql) => {
      const addColumn = /^ALTER TABLE [`"]?(\w+)[`"]? ADD [`"]?(\w+)[`"]?\s/i.exec(sql);
      if (addColumn && columnExists(db, addColumn[1] as string, addColumn[2] as string))
        return null;
      return sql
        .replace(/^CREATE TABLE /i, "CREATE TABLE IF NOT EXISTS ")
        .replace(/^CREATE (UNIQUE )?INDEX /i, "CREATE $1INDEX IF NOT EXISTS ");
    },
  );
  replayRegisteredMigration(
    db,
    folder,
    journal,
    20,
    () => columnExists(db, "media_candidates", "dialogue_source_hash"),
    () => null,
  );
}

/**
 * 对「迁移记录缺失但结构已在」的库幂等重放某条迁移并登记 `__drizzle_migrations`。
 *
 * 仅当前一条迁移已应用、且 `started()` 为真（结构已部分或全部存在）时才动作；结构还没有的库
 * 交给 drizzle 正常执行。`rewrite` 把每条语句改写成幂等形式，返回 null 表示跳过该语句。
 * 读不到 SQL 文件直接抛，不让库停在中间形状。
 */
function replayRegisteredMigration(
  db: MuvkaDb,
  folder: string,
  journal: DrizzleJournal,
  idx: number,
  started: () => boolean,
  rewrite: (sql: string) => string | null,
): void {
  const client = db.$client;
  const entry = journal.entries.find((candidate) => candidate.idx === idx);
  const predecessor = journal.entries
    .filter((candidate) => candidate.idx < idx)
    .sort((left, right) => right.idx - left.idx)[0];
  const predecessorApplied = predecessor
    ? Boolean(
        client
          .prepare("SELECT 1 FROM __drizzle_migrations WHERE created_at >= ? LIMIT 1")
          .get(predecessor.when),
      )
    : true;
  if (!entry || !predecessorApplied || !started()) return;
  const sqlText = readFileSync(join(folder, `${entry.tag}.sql`), "utf8");
  client.transaction(() => {
    for (const statement of sqlText.split(/--> statement-breakpoint/)) {
      const sql = statement.trim();
      if (!sql) continue;
      const rewritten = rewrite(sql);
      if (rewritten !== null) client.exec(rewritten);
    }
  })();
  const hash = createHash("sha256").update(sqlText).digest("hex");
  if (!client.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(hash)) {
    client
      .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
      .run(hash, entry.when);
  }
}

/** 「只含 ADD COLUMN 的迁移」：目标列已在时跳过该 ADD，其余语句原样重放。 */
function replayRegisteredAddColumnMigration(
  db: MuvkaDb,
  folder: string,
  journal: DrizzleJournal,
  idx: number,
  table: string,
  column: string,
): void {
  const addColumn = new RegExp(
    `^ALTER TABLE [\`"]?${table}[\`"]? ADD [\`"]?(${column})[\`"]?\\s`,
    "i",
  );
  replayRegisteredMigration(
    db,
    folder,
    journal,
    idx,
    () => tableExists(db, table) && columnExists(db, table, column),
    (sql) => (addColumn.test(sql) && columnExists(db, table, column) ? null : sql),
  );
}

/** 「只含新建表与索引的迁移」：任一目标表已在就改写成 IF NOT EXISTS 重放。 */
function replayRegisteredCreateTablesMigration(
  db: MuvkaDb,
  folder: string,
  journal: DrizzleJournal,
  idx: number,
  tables: readonly string[],
): void {
  replayRegisteredMigration(
    db,
    folder,
    journal,
    idx,
    () => tables.some((table) => tableExists(db, table)),
    (sql) =>
      sql
        .replace(/^CREATE TABLE /i, "CREATE TABLE IF NOT EXISTS ")
        .replace(/^CREATE (UNIQUE )?INDEX /i, "CREATE $1INDEX IF NOT EXISTS "),
  );
}

/**
 * 旧 journal 声称压平后的 baseline 已应用，但库里只有它的一部分表。
 *
 * 直接重放原始 CREATE 语句不安全（有些老表已存在），所以把语句改写成幂等形式
 * （`CREATE TABLE IF NOT EXISTS`、`CREATE INDEX` / `CREATE UNIQUE INDEX IF NOT EXISTS`）
 * 后逐条执行——缺失的表连同它们的索引（含唯一索引）一起补齐：缺唯一索引会让
 * `onConflictDoNothing` 的唯一约束落空，seed 每次启动都会重复写入。
 * 重放索引时唯一容忍 `no such column`：兼容钩子时代的老表可能还没有 baseline 索引引用的列，
 * 这种索引按旧表形状跳过（留 warn 日志，可观测）；其余失败照常抛出让启动失败。
 * 仅在库里已有 `__drizzle_migrations` 记录时执行，空库交给 drizzle 正常跑 baseline。
 */
function ensureLegacyBaselineTables(db: MuvkaDb, folder: string): void {
  const hasJournal = db.$client
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'")
    .get();
  if (!hasJournal) return;
  const migrationCount = db.$client
    .prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations")
    .get() as { count: number };
  if (migrationCount.count === 0) return;
  const baselineEntry = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8"))
    .entries?.[0] as JournalEntry | undefined;
  if (!baselineEntry) return;
  const baselineSql = readFileSync(join(folder, `${baselineEntry.tag}.sql`), "utf8");
  // 已被后续迁移退役的表不能被 baseline 缺表修复建回来，否则每次启动都会复活它。
  const retiredBaselineTable = /`audio_bindings`|audio_bind_project_idx/;
  const statements = baselineSql
    .split(/--> statement-breakpoint/)
    .filter((statement) => !retiredBaselineTable.test(statement))
    .map((statement) => ({
      sql: statement
        .replace(/CREATE TABLE(?! IF NOT EXISTS)/g, "CREATE TABLE IF NOT EXISTS")
        .replace(/CREATE (UNIQUE )?INDEX(?! IF NOT EXISTS)/g, "CREATE $1INDEX IF NOT EXISTS")
        .trim(),
      isIndex: /^\s*CREATE (?:UNIQUE )?INDEX\b/i.test(statement),
    }))
    .filter((entry) => entry.sql);
  db.$client.transaction(() => {
    for (const { sql, isIndex } of statements) {
      try {
        db.$client.exec(sql);
      } catch (error) {
        if (isIndex && error instanceof Error && /no such column/i.test(error.message)) {
          console.warn(`[migrate] baseline index skipped (legacy table shape): ${error.message}`);
          continue;
        }
        throw error;
      }
    }
  })();
}

/** sqlite_master 里是否有该表。 */
function tableExists(db: MuvkaDb, table: string): boolean {
  return Boolean(
    db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/** sqlite_master 里是否有该列；表不存在时返回 false。 */
function columnExists(db: MuvkaDb, table: string, column: string): boolean {
  const columns = db.$client.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

/** journal 里是否有指定 idx 的条目；文件读不到或解析失败都返回 false（按「没有」处理）。 */
function journalHasEntry(folder: string, idx: number): boolean {
  try {
    return readMigrationJournal(folder).some((entry) => entry.idx === idx);
  } catch {
    return false;
  }
}

/**
 * `ensureCreationScopeBackfill` 的返回报告，用于启动日志与测试断言。
 *
 * 字段分两类：`*Backfilled` 是本次补出来的行数，`*UnknownProject` / `*MissingScope`
 * 是补不动的遗留状态（保持可见，不做猜测）。
 */
interface CreationScopeBackfillReport {
  /** 本次新建的 project 类型 creation scope 行数。 */
  projectScopesCreated: number;
  /** 本次重新推导出 `scope_id` 的任务 / 候选行数。 */
  tasksBackfilled: number;
  candidatesBackfilled: number;
  /** `scope_id` 仍为空、且 projectId 解析不到 scope 的行数（遗留脏数据）。 */
  tasksUnknownProject: number;
  candidatesUnknownProject: number;
  /** `scope_id` 仍为空的总行数（含上面解析不到项目的那部分）。 */
  tasksMissingScope: number;
  candidatesMissingScope: number;
}

/**
 * 首页会话式生成的 scope 归属回填（2026-09-11-首页会话式生成与项目选择 D-022）：
 * 每个项目行对应恰好一个 project 类型 scope，老任务 / 媒体候选行的 `scope_id` 由此投影出来。
 *
 * 只增不改：解析不到项目的行原样保留、不猜一个 private scope 给它，也不删改任何既有列；
 * 整个过程在一个事务里，可重复执行（中断后重跑补齐）。
 * 最小化的旧库/测试库没有任务或候选子系统时直接返回零报告，不让库变失败。
 */
export function ensureCreationScopeBackfill(db: MuvkaDb): CreationScopeBackfillReport {
  // 老 fixture 可能没有 tasks/media_candidates，或是有表但没有 project_id/scope_id 列；
  // 与任务租约钩子同一契约：兼容钩子不能让本来可用的库失败。
  const ready = (table: string): boolean =>
    tableExists(db, table) &&
    columnExists(db, table, "project_id") &&
    columnExists(db, table, "scope_id");
  const emptyReport: CreationScopeBackfillReport = {
    projectScopesCreated: 0,
    tasksBackfilled: 0,
    candidatesBackfilled: 0,
    tasksUnknownProject: 0,
    candidatesUnknownProject: 0,
    tasksMissingScope: 0,
    candidatesMissingScope: 0,
  };
  if (
    !tableExists(db, "creation_scopes") ||
    !tableExists(db, "projects") ||
    (!ready("tasks") && !ready("media_candidates"))
  ) {
    return emptyReport;
  }
  const client = db.$client;
  const report: CreationScopeBackfillReport = { ...emptyReport };
  client.transaction(() => {
    // 1. 每个项目一个 project 类型 scope：id 用确定性的 'scs-proj-<projectId>'，
    //    owner 镜像 projects.user_id；真正的授权仍在运行时由 requireProject 判定。
    const projectsWithoutScope = client
      .prepare(
        `SELECT p.id AS project_id, p.user_id AS owner_user_id FROM projects p
         WHERE NOT EXISTS (
           SELECT 1 FROM creation_scopes s WHERE s.kind = 'project' AND s.project_id = p.id
         )`,
      )
      .all() as { project_id: string; owner_user_id: string }[];
    const insertScope = client.prepare(
      `INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at)
       SELECT 'scs-proj-' || p.id, 'project', p.user_id, p.id, p.created_at FROM projects p
       WHERE p.id = ? AND NOT EXISTS (
         SELECT 1 FROM creation_scopes s WHERE s.kind = 'project' AND s.project_id = p.id
       )`,
    );
    for (const row of projectsWithoutScope) {
      report.projectScopesCreated += insertScope.run(row.project_id).changes;
    }

    // 2. 给项目能解析到的老行推导 scope_id 投影；投影悬空（scope 行已不在）的行按同一项目
    //    重新推导——投影不独立于它的 owner 存活。
    for (const [table, key] of [
      ["tasks", "tasksBackfilled"],
      ["media_candidates", "candidatesBackfilled"],
    ] as const) {
      if (!ready(table)) continue;
      report[key] = client
        .prepare(
          `UPDATE "${table}" SET scope_id = (
             SELECT s.id FROM creation_scopes s
             WHERE s.kind = 'project' AND s.project_id = "${table}".project_id
           )
           WHERE (scope_id IS NULL OR scope_id NOT IN (SELECT id FROM creation_scopes))
             AND EXISTS (
               SELECT 1 FROM creation_scopes s
               WHERE s.kind = 'project' AND s.project_id = "${table}".project_id
             )`,
        )
        .run().changes;
    }

    // 3. 对账：解析不到项目的老行保持原样并计数，留给运维处理。
    for (const [table, unknownKey, missingKey] of [
      ["tasks", "tasksUnknownProject", "tasksMissingScope"],
      ["media_candidates", "candidatesUnknownProject", "candidatesMissingScope"],
    ] as const) {
      if (!ready(table)) continue;
      report[unknownKey] = (
        client
          .prepare(
            `SELECT COUNT(*) AS count FROM "${table}" t
             WHERE t.scope_id IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM creation_scopes s
                 WHERE s.kind = 'project' AND s.project_id = t.project_id
               )`,
          )
          .get() as { count: number }
      ).count;
      report[missingKey] = (
        client.prepare(`SELECT COUNT(*) AS count FROM "${table}" WHERE scope_id IS NULL`).get() as {
          count: number;
        }
      ).count;
    }
  })();
  return report;
}
