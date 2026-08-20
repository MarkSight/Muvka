import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { ensureAgentMemorySchema, runMigrations } from "./migrate.js";

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

function tableColumns(db: ReturnType<typeof createDb>, table: string): string[] {
  return (db.$client.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

function tableExists(db: ReturnType<typeof createDb>, table: string): boolean {
  return Boolean(
    db.$client.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
  );
}

function seedProjectAndSession(db: ReturnType<typeof createDb>): void {
  db.$client
    .prepare(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run("user_memory", "memory-owner", "hash", "admin", "en", 1);
  db.$client
    .prepare(
      "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run("project_memory", "user_memory", "Memory project", 2, 2);
  db.$client
    .prepare(
      `INSERT INTO agent_sessions
       (id, project_id, system_prompt, model, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("session_memory", "project_memory", "frozen", "test-model", 3, 3);
}

describe("agent memory schema migration", () => {
  it("upgrades the current baseline with candidate, decision provenance, and pin contracts", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);

    expect(tableColumns(db, "creative_memory")).toEqual(
      expect.arrayContaining([
        "decision_key",
        "source_session_id",
        "source_turn_id",
        "candidate_fingerprint",
        "confirmed_at",
        "confirmed_by",
      ]),
    );
    expect(tableColumns(db, "agent_decision_candidates")).toEqual(
      expect.arrayContaining([
        "project_id",
        "session_id",
        "turn_id",
        "fingerprint",
        "decision_key",
        "status",
        "confirmed_memory_id",
      ]),
    );
    expect(tableColumns(db, "agent_context_pins")).toEqual(
      expect.arrayContaining([
        "project_id",
        "session_id",
        "episode_id",
        "message_id",
        "enabled",
        "ord",
        "snapshot",
        "content_hash",
      ]),
    );
  });

  it("preserves legacy creative memory rows and converges repeated startup idempotently", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);
    seedProjectAndSession(db);
    db.$client
      .prepare(
        "INSERT INTO creative_memory (id, project_id, kind, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("memory_legacy", "project_memory", "note", "Legacy", "preserve me", 4, 4);

    runMigrations(db, migrationsFolder);
    runMigrations(db, migrationsFolder);

    expect(
      db.$client
        .prepare("SELECT kind, title, content FROM creative_memory WHERE id=?")
        .get("memory_legacy"),
    ).toEqual({ kind: "note", title: "Legacy", content: "preserve me" });
    expect(
      db.$client
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('agent_decision_candidates','agent_context_pins')",
        )
        .get(),
    ).toEqual({ count: 2 });
  });

  it("upgrades a minimal legacy fixture without requiring real user data", () => {
    const db = createDb(":memory:");
    db.$client.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL
      );
      CREATE TABLE creative_memory (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO projects (id) VALUES ('project_fixture');
      INSERT INTO agent_sessions (id, project_id) VALUES ('session_fixture', 'project_fixture');
      INSERT INTO creative_memory
        (id, project_id, kind, title, content, created_at, updated_at)
        VALUES ('memory_fixture', 'project_fixture', 'note', 'Old', 'old content', 1, 1);
    `);

    ensureAgentMemorySchema(db);

    expect(tableExists(db, "agent_decision_candidates")).toBe(true);
    expect(tableExists(db, "agent_context_pins")).toBe(true);
    expect(
      db.$client.prepare("SELECT content FROM creative_memory WHERE id='memory_fixture'").get(),
    ).toEqual({ content: "old content" });
  });

  it("rolls back every schema change when a historical shape makes the upgrade fail", () => {
    const db = createDb(":memory:");
    db.$client.exec(`
      CREATE TABLE creative_memory (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE agent_context_pins (id TEXT PRIMARY KEY NOT NULL);
    `);
    const before = tableColumns(db, "creative_memory");

    expect(() => ensureAgentMemorySchema(db)).toThrow();

    expect(tableColumns(db, "creative_memory")).toEqual(before);
    expect(tableExists(db, "agent_decision_candidates")).toBe(false);
    expect(tableColumns(db, "agent_context_pins")).toEqual(["id"]);
  });

  it("enforces idempotency, status, pin ordering, and foreign-key deletion boundaries", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);
    seedProjectAndSession(db);

    const insertCandidate = db.$client.prepare(
      `INSERT INTO agent_decision_candidates
       (id, project_id, session_id, turn_id, fingerprint, decision_key, content, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertCandidate.run(
      "candidate_1",
      "project_memory",
      "session_memory",
      "turn_1",
      "fingerprint_1",
      "render.style",
      "Keep the blue palette",
      5,
      5,
    );
    expect(() =>
      insertCandidate.run(
        "candidate_duplicate",
        "project_memory",
        "session_memory",
        "turn_1",
        "fingerprint_1",
        "render.style",
        "duplicate",
        6,
        6,
      ),
    ).toThrow();
    expect(() =>
      db.$client
        .prepare("UPDATE agent_decision_candidates SET status='unknown' WHERE id='candidate_1'")
        .run(),
    ).toThrow();
    expect(() =>
      db.$client
        .prepare(
          `INSERT INTO agent_context_pins
           (id, project_id, session_id, message_id, ord, snapshot, content_hash, created_at, updated_at)
           VALUES ('pin_bad', 'project_memory', 'session_memory', 'message_bad', -1, 'x', 'hash', 7, 7)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      insertCandidate.run(
        "candidate_bad_fk",
        "project_memory",
        "missing_session",
        "turn_2",
        "fingerprint_2",
        "render.format",
        "invalid",
        8,
        8,
      ),
    ).toThrow();

    db.$client
      .prepare(
        `INSERT INTO agent_context_pins
         (id, project_id, session_id, message_id, snapshot, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "pin_1",
        "project_memory",
        "session_memory",
        "message_1",
        "Pinned context",
        "pin_hash",
        9,
        9,
      );
    db.$client.prepare("DELETE FROM agent_sessions WHERE id='session_memory'").run();

    expect(
      db.$client.prepare("SELECT COUNT(*) AS count FROM agent_decision_candidates").get(),
    ).toEqual({ count: 0 });
    expect(db.$client.prepare("SELECT COUNT(*) AS count FROM agent_context_pins").get()).toEqual({
      count: 0,
    });
  });
});
