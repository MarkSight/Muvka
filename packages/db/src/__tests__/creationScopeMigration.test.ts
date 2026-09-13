import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type MarkArtLandDb,
  createDb,
  ensureCreationScopeBackfill,
  runMigrations,
} from "../index.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string }[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as Journal;
}

/** Migrations folder as of the previous release (before creation home, idx <= 9). */
function previousReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-scope-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  const legacyEntries = journal().entries.filter((entry) => entry.idx <= 9);
  for (const entry of legacyEntries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries: legacyEntries }),
  );
  return folder;
}

function columnNames(db: MarkArtLandDb, table: string): string[] {
  return (db.$client.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

describe("creation scope additive migration and backfill", () => {
  afterEach(() => {
    while (temporaryFolders.length)
      rmSync(temporaryFolders.pop()!, { recursive: true, force: true });
  });

  it("a fresh database starts with zero backfill debt and no fabricated private scopes", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    const scopes = db.$client.prepare("SELECT COUNT(*) AS count FROM creation_scopes").get() as {
      count: number;
    };
    expect(scopes.count).toBe(0);
    const report = ensureCreationScopeBackfill(db);
    expect(report).toEqual({
      projectScopesCreated: 0,
      tasksBackfilled: 0,
      candidatesBackfilled: 0,
      tasksUnknownProject: 0,
      candidatesUnknownProject: 0,
      tasksMissingScope: 0,
      candidatesMissingScope: 0,
    });
    db.$client.close();
  });

  it("backfills project scopes and scope projections from a real legacy schema with two users", () => {
    const db = createDb(":memory:");
    // Build the database exactly as the previous release shipped it.
    runMigrations(db, previousReleaseMigrations());
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES
        ('p1', 'u1', 'Drama A', 10, 10),
        ('p2', 'u2', 'Promo B', 11, 11);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES
        ('t1', 'p1', 'video_generation', 'pending', '{}', 20),
        ('t2', 'p2', 'image_generation', 'pending', '{}', 21);
      INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, state, created_at) VALUES
        ('c1', 'p1', 'asset', 'a1', 'image', 'idle', 30),
        ('c2', 'p2', 'storyboard', 'sb1', 'video', 'idle', 31);
    `);
    // Legacy columns carry no scope projection yet.
    expect(columnNames(db, "tasks")).not.toContain("scope_id");
    expect(columnNames(db, "media_candidates")).not.toContain("scope_id");

    runMigrations(db, drizzleDir);

    const scopes = db.$client
      .prepare("SELECT id, kind, owner_user_id, project_id FROM creation_scopes ORDER BY id")
      .all() as { id: string; kind: string; owner_user_id: string; project_id: string | null }[];
    expect(scopes).toEqual([
      { id: "scs-proj-p1", kind: "project", owner_user_id: "u1", project_id: "p1" },
      { id: "scs-proj-p2", kind: "project", owner_user_id: "u2", project_id: "p2" },
    ]);
    const taskScope = (id: string) =>
      (
        db.$client.prepare("SELECT scope_id FROM tasks WHERE id = ?").get(id) as {
          scope_id: string;
        }
      ).scope_id;
    const candidateScope = (id: string) =>
      (
        db.$client.prepare("SELECT scope_id FROM media_candidates WHERE id = ?").get(id) as {
          scope_id: string;
        }
      ).scope_id;
    expect(taskScope("t1")).toBe("scs-proj-p1");
    expect(taskScope("t2")).toBe("scs-proj-p2");
    expect(candidateScope("c1")).toBe("scs-proj-p1");
    expect(candidateScope("c2")).toBe("scs-proj-p2");
    // Additive migration keeps every legacy column intact.
    for (const column of ["project_id", "retry_count", "max_retries", "payload"]) {
      expect(columnNames(db, "tasks")).toContain(column);
    }
    for (const column of ["project_id", "has_native_audio", "selected"]) {
      expect(columnNames(db, "media_candidates")).toContain(column);
    }
    db.$client.close();
  });

  it("is idempotent on repeated execution and self-heals corrupted projections", () => {
    const db = createDb(":memory:");
    runMigrations(db, previousReleaseMigrations());
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES ('t1', 'p1', 'video_generation', 'pending', '{}', 20);
    `);
    // runMigrations (current release) performs the backfill inline; the
    // explicit hook is a no-op once the projection is consistent.
    runMigrations(db, drizzleDir);
    const settled = ensureCreationScopeBackfill(db);
    expect(settled).toEqual({
      projectScopesCreated: 0,
      tasksBackfilled: 0,
      candidatesBackfilled: 0,
      tasksUnknownProject: 0,
      candidatesUnknownProject: 0,
      tasksMissingScope: 0,
      candidatesMissingScope: 0,
    });

    // Simulate a pre-migration crash artifact: scope row gone. A rerun must
    // rebuild it under the same deterministic id, which revalidates the
    // existing projection — without duplicates or guesses.
    db.$client.exec("DELETE FROM creation_scopes WHERE id = 'scs-proj-p1'");
    const healed = ensureCreationScopeBackfill(db);
    expect(healed.projectScopesCreated).toBe(1);
    expect(healed.tasksMissingScope).toBe(0);
    const healedTaskScope = (
      db.$client.prepare("SELECT scope_id FROM tasks WHERE id = 't1'").get() as {
        scope_id: string;
      }
    ).scope_id;
    expect(healedTaskScope).toBe("scs-proj-p1");
    const scopeCount = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes")
      .get() as {
      count: number;
    };
    expect(scopeCount.count).toBe(1);
    db.$client.close();
  });

  it("never guesses a private scope for an unresolvable legacy projectId", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES
        ('t1', 'p1', 'video_generation', 'pending', '{}', 20),
        ('t2', 'ghost', 'video_generation', 'pending', '{}', 21);
    `);
    const report = ensureCreationScopeBackfill(db);
    expect(report.tasksBackfilled).toBe(1);
    expect(report.tasksUnknownProject).toBe(1);
    expect(report.tasksMissingScope).toBe(1);
    // No private scope was fabricated for the dangling row.
    const privateScopes = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes WHERE kind = 'private'")
      .get() as { count: number };
    expect(privateScopes.count).toBe(0);
    db.$client.close();
  });
});
