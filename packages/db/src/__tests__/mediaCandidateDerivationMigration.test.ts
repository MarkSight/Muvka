import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { type MuvkaDb, createDb, runMigrations } from "../index.js";
import { ensureCapabilityUpgradeWaveSchema } from "../migrations.js";

/**
 * 能力升级三期的单条新迁移（0019）与它的幂等钩子。
 *
 * 「真实旧表形状」= 只含 0019 之前全部迁移的库：用它验证旧行在升级后保持原值、
 * 新列取 NULL 或默认值，且迁移与钩子无论跑几次结果一致。
 */
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

/** 新增的七张表。 */
const NEW_TABLES = [
  "media_candidate_sources",
  "reference_breakdowns",
  "reference_breakdown_shots",
  "storyboard_reference_suggestions",
  "agent_queued_inputs",
  "provider_trials",
];

/** 每张既有表上新增的列：表 -> 列名。 */
const NEW_COLUMNS: Record<string, string[]> = {
  media_candidates: ["derivation_kind", "derivation_params", "derivation_key"],
  derived_assets: ["view_spec"],
  assets: ["lighting_baseline"],
  projects: ["import_state"],
  video_candidates: ["recovery_failing_since", "link_refresh_count"],
};

function previousReleaseFolder(): string {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  const entries = journal.entries.filter((entry) => entry.idx < 19);
  const folder = mkdtempSync(join(tmpdir(), "muvka-capability-wave-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  for (const entry of entries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries }),
  );
  return folder;
}

function columnNames(db: MuvkaDb, table: string): string[] {
  return (db.$client.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

function tableNames(db: MuvkaDb): string[] {
  return (
    db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

/** 在旧表形状上插入每张受影响表各一行，返回插入后的整行快照。 */
function seedLegacyRows(db: MuvkaDb): Record<string, unknown[]> {
  db.$client.pragma("foreign_keys = OFF");
  db.$client
    .prepare("INSERT INTO users (id, name, password_hash, created_at) VALUES (?,?,?,?)")
    .run("u1", "legacy", "hash", 1);
  db.$client
    .prepare("INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run("p1", "u1", "旧项目", 1, 2);
  db.$client
    .prepare(
      "INSERT INTO assets (id, project_id, type, name, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run("a1", "p1", "scene", "旧场景", 1, 2);
  db.$client
    .prepare(
      "INSERT INTO derived_assets (id, project_id, base_asset_id, kind, name, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run("d1", "p1", "a1", "pose", "旧衍生", 3);
  db.$client
    .prepare(
      "INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run("m1", "p1", "asset", "a1", "image", 4);
  db.$client
    .prepare(
      "INSERT INTO video_tracks (id, project_id, ord, created_at, updated_at) VALUES (?,?,?,?,?)",
    )
    .run("t1", "p1", 0, 5, 5);
  db.$client
    .prepare(
      "INSERT INTO video_candidates (id, track_id, project_id, state, recovery_state, created_at) VALUES (?,?,?,?,?,?)",
    )
    .run("v1", "t1", "p1", "failed", "recovered", 6);
  db.$client.pragma("foreign_keys = ON");
  return snapshotLegacyRows(db);
}

/** 只读旧列，保证与新列无关的比较；recovery_state 会被 0019 的数据迁移改写，由 videoCandidateRecoveryStateMigration 单独验证。 */
function snapshotLegacyRows(db: MuvkaDb): Record<string, unknown[]> {
  const select = (sqlText: string) => db.$client.prepare(sqlText).all();
  return {
    projects: select(
      "SELECT id, user_id, name, intro, deleted_at, created_at, updated_at FROM projects",
    ),
    assets: select("SELECT id, project_id, type, name, created_at, updated_at FROM assets"),
    derived_assets: select("SELECT id, base_asset_id, kind, name, created_at FROM derived_assets"),
    media_candidates: select(
      "SELECT id, project_id, target_kind, target_id, media_kind, selected, created_at FROM media_candidates",
    ),
    video_candidates: select("SELECT id, track_id, state, created_at FROM video_candidates"),
  };
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("能力升级三期迁移（0019）", () => {
  it("旧库升级后旧行不变、新列为 NULL 或默认值，重复运行结果一致", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseFolder() });
    for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
      for (const column of columns) expect(columnNames(db, table)).not.toContain(column);
    }
    for (const table of NEW_TABLES) expect(tableNames(db)).not.toContain(table);
    const before = seedLegacyRows(db);

    runMigrations(db);
    runMigrations(db);

    expect(snapshotLegacyRows(db)).toEqual(before);
    const row = (sqlText: string) => db.$client.prepare(sqlText).get();
    expect(
      row("SELECT derivation_kind, derivation_params, derivation_key FROM media_candidates"),
    ).toEqual({ derivation_kind: null, derivation_params: null, derivation_key: null });
    expect(row("SELECT view_spec FROM derived_assets")).toEqual({ view_spec: null });
    expect(row("SELECT lighting_baseline FROM assets")).toEqual({ lighting_baseline: null });
    expect(row("SELECT import_state FROM projects")).toEqual({ import_state: "ready" });
    expect(row("SELECT recovery_failing_since, link_refresh_count FROM video_candidates")).toEqual({
      recovery_failing_since: null,
      link_refresh_count: 0,
    });
    for (const table of NEW_TABLES) expect(tableNames(db)).toContain(table);
  });

  it("全新库直接带有全部新列与新表", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    for (const [table, columns] of Object.entries(NEW_COLUMNS)) {
      for (const column of columns) expect(columnNames(db, table)).toContain(column);
    }
    for (const table of NEW_TABLES) expect(tableNames(db)).toContain(table);
  });

  it("钩子直接作用在旧表形状上补齐结构，跑两次一致且不改旧行", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseFolder() });
    const before = seedLegacyRows(db);

    ensureCapabilityUpgradeWaveSchema(db);
    const afterFirst = { columns: NEW_COLUMNS, tables: tableNames(db).sort() };
    ensureCapabilityUpgradeWaveSchema(db);

    expect(tableNames(db).sort()).toEqual(afterFirst.tables);
    for (const [table, columns] of Object.entries(afterFirst.columns)) {
      for (const column of columns) expect(columnNames(db, table)).toContain(column);
    }
    for (const table of NEW_TABLES) expect(tableNames(db)).toContain(table);
    expect(snapshotLegacyRows(db)).toEqual(before);
    expect(db.$client.prepare("SELECT import_state FROM projects").get()).toEqual({
      import_state: "ready",
    });
    // 部分唯一索引与唯一索引由钩子补齐。
    const indexes = (table: string) =>
      (db.$client.prepare(`PRAGMA index_list("${table}")`).all() as { name: string }[]).map(
        (index) => index.name,
      );
    expect(indexes("media_candidates")).toContain("media_candidates_derivation_key_idx");
    expect(indexes("media_candidate_sources")).toContain("media_candidate_sources_parent_idx");
    expect(indexes("storyboard_reference_suggestions")).toContain(
      "storyboard_reference_suggestions_pending_unique",
    );
    expect(indexes("agent_queued_inputs")).toContain("agent_queued_inputs_session_seq_unique");
  });

  it("缺上游表的最小库：钩子直接返回，不建任何新表也不抛错", () => {
    const db = createDb(":memory:");
    db.$client.exec("CREATE TABLE unrelated (id TEXT PRIMARY KEY NOT NULL)");
    expect(() => ensureCapabilityUpgradeWaveSchema(db)).not.toThrow();
    expect(tableNames(db).filter((name) => NEW_TABLES.includes(name))).toEqual([]);
  });

  it("只有 media_candidates 的最小库：补列并建来源表，其余依赖缺失的表不建", () => {
    const db = createDb(":memory:");
    db.$client.exec(
      "CREATE TABLE media_candidates (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL)",
    );
    ensureCapabilityUpgradeWaveSchema(db);
    expect(columnNames(db, "media_candidates")).toEqual(
      expect.arrayContaining(["derivation_kind", "derivation_params", "derivation_key"]),
    );
    expect(tableNames(db)).toContain("media_candidate_sources");
    expect(tableNames(db)).not.toContain("reference_breakdown_shots");
    expect(tableNames(db)).not.toContain("agent_queued_inputs");
  });
});
