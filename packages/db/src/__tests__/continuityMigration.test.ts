import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "../index.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as Journal;
}

function continuityEntry(): JournalEntry {
  const entry = journal().entries.find((candidate) => candidate.tag.endsWith("_continuity"));
  if (!entry) throw new Error("Continuity migration is missing from the drizzle journal");
  return entry;
}

function previousReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-continuity-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  const legacyEntries = journal().entries.filter((entry) => entry.idx < continuityEntry().idx);
  for (const entry of legacyEntries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries: legacyEntries }),
  );
  return folder;
}

function continuityHash(): string {
  const entry = continuityEntry();
  return createHash("sha256")
    .update(readFileSync(join(drizzleDir, `${entry.tag}.sql`), "utf8"))
    .digest("hex");
}

function installPreviousRelease(db: ReturnType<typeof createDb>): void {
  migrate(db, { migrationsFolder: previousReleaseMigrations() });
}

function columns(db: ReturnType<typeof createDb>, table: string) {
  return db.$client.prepare(`PRAGMA table_info("${table}")`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }[];
}

function indexes(db: ReturnType<typeof createDb>) {
  return db.$client.prepare('PRAGMA index_list("episode_character_bindings")').all() as {
    name: string;
    unique: number;
  }[];
}

function createUnconstrainedLegacyBindingTable(db: ReturnType<typeof createDb>): void {
  db.$client.exec(`
    CREATE TABLE episode_character_bindings (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      script_episode_id TEXT NOT NULL,
      character_asset_id TEXT NOT NULL,
      bound_asset_kind TEXT NOT NULL DEFAULT 'asset',
      bound_asset_id TEXT NOT NULL
    )
  `);
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

describe("continuity migration", () => {
  it("新库一次安装策略列、绑定表、约束、外键与索引", () => {
    const db = createDb(":memory:");

    runMigrations(db, drizzleDir);

    expect(columns(db, "script_episodes")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "continuity_policy", notnull: 1, dflt_value: "'manual'" }),
        expect.objectContaining({
          name: "continuity_enforcement",
          notnull: 1,
          dflt_value: "'off'",
        }),
      ]),
    );
    expect(columns(db, "episode_character_bindings").map((column) => column.name)).toEqual([
      "id",
      "project_id",
      "script_episode_id",
      "character_asset_id",
      "bound_asset_kind",
      "bound_asset_id",
    ]);
    expect(indexes(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "ecb_episode_character_unique", unique: 1 }),
        expect.objectContaining({ name: "ecb_project_idx", unique: 0 }),
        expect.objectContaining({ name: "ecb_character_idx", unique: 0 }),
        expect.objectContaining({ name: "ecb_bound_target_idx", unique: 0 }),
      ]),
    );
    expect(
      db.$client.prepare('PRAGMA foreign_key_list("episode_character_bindings")').all(),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "script_episodes", from: "script_episode_id", to: "id" }),
        expect.objectContaining({ table: "assets", from: "character_asset_id", to: "id" }),
      ]),
    );
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO episode_character_bindings (id, project_id, script_episode_id, character_asset_id, bound_asset_kind, bound_asset_id) VALUES ('bad', 'p', 'e', 'a', 'other', 'target')",
        )
        .run(),
    ).toThrow();
    db.$client.close();
  });

  it("真实上一版本形状升级后保留 episode 行并补默认策略", () => {
    const db = createDb(":memory:");
    installPreviousRelease(db);
    db.$client
      .prepare(
        "INSERT INTO script_episodes (id, project_id, episode, name, content, structured, extract_state, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("episode_old", "project_old", 7, "旧分集", "旧内容", "{}", "idle", 3, 11, 12);

    runMigrations(db, drizzleDir);

    expect(
      db.$client
        .prepare(
          "SELECT id, project_id, episode, name, content, version, continuity_policy, continuity_enforcement FROM script_episodes WHERE id = ?",
        )
        .get("episode_old"),
    ).toEqual({
      id: "episode_old",
      project_id: "project_old",
      episode: 7,
      name: "旧分集",
      content: "旧内容",
      version: 3,
      continuity_policy: "manual",
      continuity_enforcement: "off",
    });
    db.$client.close();
  });

  it("已登记旧迁移的残缺绑定表会重建 CHECK、两条 FK 与四个索引", () => {
    const db = createDb(":memory:");
    installPreviousRelease(db);
    createUnconstrainedLegacyBindingTable(db);

    runMigrations(db, drizzleDir);

    const tableSql = db.$client
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'episode_character_bindings'",
      )
      .get() as { sql: string };
    expect(tableSql.sql).toMatch(/CHECK\s*\(bound_asset_kind IN \('asset', 'derived_asset'\)\)/i);
    expect(
      db.$client.prepare('PRAGMA foreign_key_list("episode_character_bindings")').all(),
    ).toHaveLength(2);
    expect(indexes(db).filter((index) => index.name.startsWith("ecb_"))).toHaveLength(4);
    expect(indexes(db).find((index) => index.name === "ecb_episode_character_unique")?.unique).toBe(
      1,
    );
    db.$client.close();
  });

  it("非法旧绑定数据使兼容修复整体回滚且不登记 continuity hash", () => {
    const db = createDb(":memory:");
    installPreviousRelease(db);
    createUnconstrainedLegacyBindingTable(db);
    db.$client
      .prepare(
        "INSERT INTO episode_character_bindings (id, project_id, script_episode_id, character_asset_id, bound_asset_kind, bound_asset_id) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("binding_bad", "project_old", "missing_episode", "missing_asset", "invalid", "x");

    expect(() => runMigrations(db, drizzleDir)).toThrow();

    expect(
      db.$client.prepare("SELECT * FROM episode_character_bindings WHERE id = 'binding_bad'").get(),
    ).toEqual({
      id: "binding_bad",
      project_id: "project_old",
      script_episode_id: "missing_episode",
      character_asset_id: "missing_asset",
      bound_asset_kind: "invalid",
      bound_asset_id: "x",
    });
    expect(
      db.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__episode_character_bindings_continuity_rebuild'",
        )
        .get(),
    ).toBeUndefined();
    expect(columns(db, "script_episodes").map((column) => column.name)).not.toContain(
      "continuity_policy",
    );
    expect(
      db.$client
        .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
        .get(continuityHash()),
    ).toBeUndefined();
    db.$client.close();
  });

  it("重复启动保持同一 schema 且 continuity migration 只登记一次", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    const before = db.$client
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
      .all();

    expect(() => runMigrations(db, drizzleDir)).not.toThrow();

    expect(
      db.$client
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
        .all(),
    ).toEqual(before);
    expect(
      db.$client
        .prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations WHERE hash = ?")
        .get(continuityHash()),
    ).toEqual({ count: 1 });
    db.$client.close();
  });

  it("迁移登记使用 continuity SQL 的 sha256 而不是文件名或占位值", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);

    expect(
      db.$client
        .prepare("SELECT hash FROM __drizzle_migrations WHERE created_at = ?")
        .get(continuityEntry().when),
    ).toEqual({ hash: continuityHash() });
    db.$client.close();
  });
});
