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

/** 只含 idx 18 之前迁移的目录，即 0017 发布后的真实旧表形状。 */
function previousReleaseMigrations(): string {
  const entries = journalEntries().filter((entry) => entry.idx < 18);
  const folder = mkdtempSync(join(tmpdir(), "markartland-compilation-legacy-"));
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

const tableNames = (db: Db) =>
  (
    db.$client.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
      name: string;
    }[]
  ).map((row) => row.name);

function seed(db: Db) {
  const run = (sql: string, ...args: unknown[]) => db.$client.prepare(sql).run(...args);
  run(
    "INSERT INTO users (id, name, password_hash, locale, created_at) VALUES ('u1','n','x','en',1)",
  );
  run(
    "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1','u1','项目',1,1)",
  );
  run(
    "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p2','u1','项目2',1,1)",
  );
  for (const [id, episode] of [
    ["e1", 1],
    ["e2", 2],
  ] as const) {
    run(
      "INSERT INTO script_episodes (id, project_id, episode, name, created_at, updated_at) VALUES (?,?,?,?,1,1)",
      id,
      "p1",
      episode,
      `EP${episode}`,
    );
    run(
      "INSERT INTO delivery_timelines (id, project_id, timeline_key, source_fingerprint, aspect_ratio, locale, created_at, updated_at) VALUES (?,?,?,?,?,?,1,1)",
      `t${id}`,
      "p1",
      `ep:${id}`,
      "fp",
      "9:16",
      "zh",
    );
    run(
      "INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, created_at) VALUES (?,?,?,?,?,1)",
      `c${id}`,
      "p1",
      "delivery_timeline",
      `t${id}`,
      "video",
    );
    run(
      "INSERT INTO delivery_gate_runs (id, project_id, candidate_kind, candidate_id, policy_version, source_fingerprint, created_at, updated_at) VALUES (?,?,?,?,?,?,1,1)",
      `g${id}`,
      "p1",
      "media_candidate",
      `c${id}`,
      "1",
      "fp",
    );
  }
}

const compilation = (id: string, key: string, projectId = "p1") =>
  [id, projectId, key, "fp", "9:16", "zh"] as const;

function insertCompilation(db: Db, values: readonly string[]) {
  db.$client
    .prepare(
      "INSERT INTO delivery_compilations (id, project_id, compilation_key, source_fingerprint, aspect_ratio, locale, created_at, updated_at) VALUES (?,?,?,?,?,?,1,1)",
    )
    .run(...values);
}

function insertMember(db: Db, id: string, compilationId: string, ord: number, episode: string) {
  db.$client
    .prepare(
      "INSERT INTO delivery_compilation_members (id, project_id, compilation_id, ord, script_episode_id, timeline_id, output_candidate_id, output_gate_run_id, created_at) VALUES (?,?,?,?,?,?,?,?,1)",
    )
    .run(id, "p1", compilationId, ord, episode, `t${episode}`, `c${episode}`, `g${episode}`);
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("全片合集表迁移", () => {
  it("旧库升级后保留既有行并新增两张表，重跑一致", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseMigrations() });
    expect(tableNames(db)).not.toContain("delivery_compilations");
    seed(db);

    runMigrations(db);
    runMigrations(db);

    expect(tableNames(db)).toEqual(
      expect.arrayContaining(["delivery_compilations", "delivery_compilation_members"]),
    );
    expect(db.$client.prepare("SELECT COUNT(*) AS n FROM delivery_timelines").get()).toEqual({
      n: 2,
    });
  });

  it("迁移记录缺失但表已在的库按 IF NOT EXISTS 对账并登记", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    const tag = journalEntries().find((item) => item.idx === 18)?.tag as string;
    const hash = createHash("sha256")
      .update(readFileSync(join(drizzleDir, `${tag}.sql`), "utf8"))
      .digest("hex");
    db.$client.prepare("DELETE FROM __drizzle_migrations WHERE hash = ?").run(hash);

    expect(() => runMigrations(db)).not.toThrow();
    expect(
      db.$client.prepare("SELECT 1 FROM __drizzle_migrations WHERE hash = ?").get(hash),
    ).toBeTruthy();
  });

  it("合集键在项目内唯一，成员序号与剧集在合集内唯一", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    seed(db);
    insertCompilation(db, compilation("k1", "series:9:16:zh"));
    expect(() => insertCompilation(db, compilation("k2", "series:9:16:zh"))).toThrow();
    insertCompilation(db, compilation("k3", "series:9:16:zh", "p2"));
    expect(
      db.$client.prepare("SELECT status FROM delivery_compilations WHERE id='k1'").get(),
    ).toEqual({
      status: "preview",
    });

    insertMember(db, "m1", "k1", 0, "e1");
    expect(() => insertMember(db, "m2", "k1", 0, "e2")).toThrow();
    expect(() => insertMember(db, "m3", "k1", 1, "e1")).toThrow();
    insertMember(db, "m4", "k1", 1, "e2");
  });

  it("成员引用的时间线、候选与剧集受 restrict 外键保护，合集删除级联成员", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    seed(db);
    insertCompilation(db, compilation("k1", "series:9:16:zh"));
    insertMember(db, "m1", "k1", 0, "e1");
    expect(() =>
      db.$client.prepare("DELETE FROM delivery_timelines WHERE id='te1'").run(),
    ).toThrow();
    expect(() => db.$client.prepare("DELETE FROM media_candidates WHERE id='ce1'").run()).toThrow();
    expect(() => insertMember(db, "bad", "k1", 5, "missing")).toThrow();

    db.$client.prepare("DELETE FROM delivery_compilations WHERE id='k1'").run();
    expect(
      db.$client.prepare("SELECT COUNT(*) AS n FROM delivery_compilation_members").get(),
    ).toEqual({
      n: 0,
    });
  });
});
