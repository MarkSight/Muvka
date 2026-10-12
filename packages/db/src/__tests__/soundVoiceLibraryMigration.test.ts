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
  tag: string;
}

function journalEntries(): JournalEntry[] {
  return (
    JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
      entries: JournalEntry[];
    }
  ).entries;
}

/** 只含 idx 16 之前迁移的目录，即「上一版发布」的真实旧表形状。 */
function previousReleaseMigrations(): string {
  const entries = journalEntries().filter((entry) => entry.idx < 16);
  const folder = mkdtempSync(join(tmpdir(), "markartland-sound-voice-legacy-"));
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

function tables(db: Db): string[] {
  return (
    db.$client.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function seedBase(db: Db) {
  db.$client
    .prepare("INSERT INTO users (id, name, password_hash, locale, created_at) VALUES (?,?,?,?,?)")
    .run("u1", "legacy", "x", "en", 1);
  db.$client
    .prepare("INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run("p1", "u1", "旧项目", 1, 2);
  db.$client
    .prepare(
      "INSERT INTO media_asset_versions (id, owner_user_id, data_ref, sha256, byte_length, media_kind, media_type, created_at) VALUES (?,?,?,?,?,?,?,?)",
    )
    .run("mv1", "u1", "storage/audio/a.wav", "h", 10, "audio", "audio/wav", 1);
}

const profile = (over: Record<string, unknown> = {}) => ({
  id: "vp1",
  project_id: "p1",
  name: "林晚 · 设计 1",
  source_kind: "designed",
  state: "draft",
  anchor_media_version_id: null,
  design_instructions: "年轻女声",
  source_voice_id: null,
  consent: JSON.stringify({ kind: "synthetic" }),
  ...over,
});

function insertProfile(db: Db, row: Record<string, unknown>) {
  db.$client
    .prepare(
      `INSERT INTO voice_profiles (id, project_id, name, source_kind, state, anchor_media_version_id, design_instructions, source_voice_id, consent, created_at, updated_at)
       VALUES (@id, @project_id, @name, @source_kind, @state, @anchor_media_version_id, @design_instructions, @source_voice_id, @consent, 1, 1)`,
    )
    .run(row);
}

const entry = (over: Record<string, unknown> = {}) => ({
  id: "se1",
  project_id: "p1",
  media_version_id: "mv1",
  layer: "ambient",
  category: "amb.room_tone",
  source: "procedural",
  recipe_id: "room_tone",
  recipe_version: 1,
  license: JSON.stringify({ kind: "own", declaredByUserId: "u1", declaredAt: 1 }),
  ...over,
});

function insertEntry(db: Db, row: Record<string, unknown>) {
  db.$client
    .prepare(
      `INSERT INTO sound_library_entries (id, project_id, media_version_id, layer, category, source, recipe_id, recipe_version, license, created_at)
       VALUES (@id, @project_id, @media_version_id, @layer, @category, @source, @recipe_id, @recipe_version, @license, 1)`,
    )
    .run(row);
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("音色库与音效素材库迁移", () => {
  it("旧库升级后保留既有行并新增三张表，重跑一致", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseMigrations() });
    expect(tables(db)).not.toContain("voice_profiles");
    seedBase(db);

    runMigrations(db);
    runMigrations(db);

    expect(tables(db)).toEqual(
      expect.arrayContaining(["voice_profiles", "sound_library_entries", "project_sound_choices"]),
    );
    expect(db.$client.prepare("SELECT name FROM projects WHERE id='p1'").get()).toEqual({
      name: "旧项目",
    });
  });

  it("迁移记录缺失但表已在的库按 IF NOT EXISTS 对账并登记，不撞已存在的表", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    const tag = journalEntries().find((item) => item.idx === 16)?.tag as string;
    const hash = createHash("sha256")
      .update(readFileSync(join(drizzleDir, `${tag}.sql`), "utf8"))
      .digest("hex");
    db.$client.prepare("DELETE FROM __drizzle_migrations WHERE hash = ?").run(hash);

    expect(() => runMigrations(db)).not.toThrow();
    expect(
      db.$client.prepare("SELECT 1 FROM __drizzle_migrations WHERE hash = ?").get(hash),
    ).toBeTruthy();
  });

  it("voice_profiles 的库层约束", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    seedBase(db);
    insertProfile(db, profile());
    // ready 必须有锚点
    expect(() => insertProfile(db, profile({ id: "vp2", state: "ready" }))).toThrow();
    insertProfile(db, profile({ id: "vp3", state: "ready", anchor_media_version_id: "mv1" }));
    // designed 必须有音色描述
    expect(() => insertProfile(db, profile({ id: "vp4", design_instructions: null }))).toThrow();
    // uploaded 必须有授权声明，合成类不得带真人授权
    expect(() => insertProfile(db, profile({ id: "vp5", source_kind: "uploaded" }))).toThrow();
    insertProfile(
      db,
      profile({
        id: "vp6",
        source_kind: "uploaded",
        design_instructions: null,
        consent: JSON.stringify({ kind: "own_voice", declaredByUserId: "u1", declaredAt: 1 }),
      }),
    );
    // 同项目同一预设音色只能有一条
    const preset = { source_kind: "preset", design_instructions: null, source_voice_id: "vivian" };
    insertProfile(db, profile({ id: "vp7", ...preset }));
    expect(() => insertProfile(db, profile({ id: "vp8", ...preset }))).toThrow();
    expect(() => insertProfile(db, profile({ id: "vp9", source_kind: "bogus" }))).toThrow();
  });

  it("sound_library_entries 只收四种授权，cc_by 必须署名，配方同版本幂等", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    seedBase(db);
    insertEntry(db, entry());
    for (const kind of ["cc0", "commercial_license"]) {
      insertEntry(
        db,
        entry({
          id: `se_${kind}`,
          recipe_id: kind,
          license: JSON.stringify({ kind, declaredByUserId: "u1", declaredAt: 1 }),
        }),
      );
    }
    const bad = (kind: string, extra: object = {}) =>
      entry({
        id: `bad_${kind}`,
        recipe_id: `bad_${kind}`,
        license: JSON.stringify({ kind, declaredByUserId: "u1", declaredAt: 1, ...extra }),
      });
    expect(() => insertEntry(db, bad("cc_by_nc"))).toThrow();
    expect(() => insertEntry(db, bad("unknown"))).toThrow();
    expect(() => insertEntry(db, bad("cc_by"))).toThrow();
    insertEntry(db, bad("cc_by", { attribution: "Author" }));
    expect(() => insertEntry(db, entry({ id: "dup" }))).toThrow();
    insertEntry(db, entry({ id: "v2", recipe_version: 2 }));
    expect(() => insertEntry(db, entry({ id: "lay", layer: "voice", recipe_id: "x" }))).toThrow();
  });

  it("project_sound_choices：关闭与选条目互斥，每个目标一条", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    seedBase(db);
    insertEntry(db, entry());
    const insert = db.$client.prepare(
      "INSERT INTO project_sound_choices (id, project_id, target_kind, target_key, category, entry_id, disabled, updated_at) VALUES (?,?,?,?,?,?,?,1)",
    );
    insert.run("c1", "p1", "scene_bed", "会议室", "amb.room_tone", "se1", 0);
    expect(() =>
      insert.run("c2", "p1", "scene_bed", "会议室", "amb.room_tone", "se1", 0),
    ).toThrow();
    expect(() => insert.run("c3", "p1", "episode_music", "ep1", "", null, 0)).toThrow();
    expect(() => insert.run("c4", "p1", "episode_music", "ep1", "", "se1", 1)).toThrow();
    insert.run("c5", "p1", "episode_music", "ep1", "", null, 1);
    expect(() => insert.run("c6", "p1", "weird", "x", "", null, 1)).toThrow();
  });
});
