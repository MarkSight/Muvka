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
  tag: string;
}

/** 只含 idx 17 之前迁移的目录，即 0016 发布后的真实旧表形状。 */
function previousReleaseMigrations(): string {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
    entries: JournalEntry[];
  };
  const entries = journal.entries.filter((entry) => entry.idx < 17);
  const folder = mkdtempSync(join(tmpdir(), "markartland-voice-retire-legacy-"));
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

type Db = ReturnType<typeof createDb>;

const columns = (db: Db, table: string) =>
  (db.$client.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
    (column) => column.name,
  );

const tableNames = (db: Db) =>
  (
    db.$client.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
      name: string;
    }[]
  ).map((row) => row.name);

function seedLegacy(db: Db) {
  db.$client
    .prepare("INSERT INTO users (id, name, password_hash, locale, created_at) VALUES (?,?,?,?,?)")
    .run("u1", "legacy", "x", "en", 1);
  db.$client
    .prepare(
      "INSERT INTO projects (id, user_id, name, narration_voice_id, created_at, updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run("p1", "u1", "旧项目", "vivian", 1, 2);
  db.$client
    .prepare(
      "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p2','u1','无旁白',1,2)",
    )
    .run();
  const insert = db.$client.prepare(
    "INSERT INTO assets (id, project_id, type, name, voice_id, voice_bind_state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  insert.run("a1", "p1", "character", "林晚", "serena", "succeeded", 1, 1);
  insert.run("a2", "p1", "character", "周岚", "serena", "succeeded", 1, 1);
  insert.run("a3", "p1", "character", "程叙", "ryan", "succeeded", 1, 1);
  insert.run("a4", "p1", "character", "无音色", null, "idle", 1, 1);
  insert.run("a5", "p2", "character", "别项目", "serena", "succeeded", 1, 1);
  db.$client
    .prepare(
      "INSERT INTO audio_bindings (id, project_id, character_asset_id, voice_id, created_at) VALUES ('ab1','p1','a1','serena',1)",
    )
    .run();
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("音色绑定旧结构退役迁移", () => {
  it("旧库升级：旁白列改名、audio_bindings 与 assets.voice_id 删除、既有音色转成预设 profile", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseMigrations() });
    seedLegacy(db);

    runMigrations(db);
    runMigrations(db);

    expect(columns(db, "projects")).toContain("narrator_voice_profile_id");
    expect(columns(db, "projects")).not.toContain("narration_voice_id");
    expect(tableNames(db)).not.toContain("audio_bindings");
    expect(columns(db, "assets")).not.toContain("voice_id");
    expect(columns(db, "assets")).toEqual(
      expect.arrayContaining(["voice_profile_id", "voice_locked_at", "voice_bind_state"]),
    );
    expect(
      db.$client.prepare("SELECT narrator_voice_profile_id AS v FROM projects ORDER BY id").all(),
    ).toEqual([{ v: "vivian" }, { v: null }]);

    const profiles = db.$client
      .prepare(
        "SELECT project_id, source_kind, state, source_voice_id FROM voice_profiles ORDER BY project_id, source_voice_id",
      )
      .all();
    expect(profiles).toEqual([
      { project_id: "p1", source_kind: "preset", state: "draft", source_voice_id: "ryan" },
      { project_id: "p1", source_kind: "preset", state: "draft", source_voice_id: "serena" },
      { project_id: "p2", source_kind: "preset", state: "draft", source_voice_id: "serena" },
    ]);

    const bound = db.$client
      .prepare(
        "SELECT a.id, vp.source_voice_id AS voice, a.voice_bind_state AS bind FROM assets a LEFT JOIN voice_profiles vp ON vp.id = a.voice_profile_id ORDER BY a.id",
      )
      .all();
    expect(bound).toEqual([
      { id: "a1", voice: "serena", bind: "idle" },
      { id: "a2", voice: null, bind: "idle" },
      { id: "a3", voice: "ryan", bind: "idle" },
      { id: "a4", voice: null, bind: "idle" },
      { id: "a5", voice: "serena", bind: "idle" },
    ]);
  });

  it("一个音色在项目内只能属于一个角色（库层部分唯一索引）", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    db.$client
      .prepare(
        "INSERT INTO users (id, name, password_hash, locale, created_at) VALUES ('u1','n','x','en',1)",
      )
      .run();
    db.$client
      .prepare(
        "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1','u1','p',1,1)",
      )
      .run();
    db.$client
      .prepare(
        "INSERT INTO voice_profiles (id, project_id, name, source_kind, source_voice_id, consent, created_at, updated_at) VALUES ('vp1','p1','v','preset','vivian','{\"kind\":\"synthetic\"}',1,1)",
      )
      .run();
    const insert = db.$client.prepare(
      "INSERT INTO assets (id, project_id, type, name, voice_profile_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
    );
    insert.run("a1", "p1", "character", "A", "vp1", 1, 1);
    expect(() => insert.run("a2", "p1", "character", "B", "vp1", 1, 1)).toThrow();
    insert.run("a3", "p1", "character", "C", null, 1, 1);
    insert.run("a4", "p1", "character", "D", null, 1, 1);
  });

  it("启动时的 baseline 缺表修复不会把已退役的 audio_bindings 建回来", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    runMigrations(db);
    expect(tableNames(db)).not.toContain("audio_bindings");
  });
});
