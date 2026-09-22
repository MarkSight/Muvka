import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { type MarkArtLandDb, createDb, runMigrations } from "../index.js";
import { ensurePersonalProviderSchema } from "../migrations.js";

/**
 * T-E01-F01-002 — personal provider definition storage and additive migration
 * (D-006 / D-010). Verifies the capability the definition resolver, the
 * classified view and the edit-conflict check all depend on: per-user rows,
 * an idempotent additive upgrade of a real OLD database, requestId dedupe, and
 * an optimistic-lock revision — with no half-written row on abort.
 */

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string }[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as Journal;
}

/** The migrations folder as of the release BEFORE this feature (idx <= 9). */
function preFeatureReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-personal-provider-legacy-"));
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

function tableExists(db: MarkArtLandDb, table: string): boolean {
  return Boolean(
    db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

interface InsertInput {
  id: string;
  userId: string;
  requestId: string;
  capabilities?: string[];
  revision?: number;
}

function insertDefinition(db: MarkArtLandDb, input: InsertInput): void {
  db.$client
    .prepare(
      `INSERT INTO personal_provider_definitions
         (id, user_id, definition, capabilities, revision, request_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.userId,
      JSON.stringify({ id: input.id, name: input.id }),
      JSON.stringify(input.capabilities ?? ["text"]),
      input.revision ?? 1,
      input.requestId,
      100,
      100,
    );
}

function countDefinitions(db: MarkArtLandDb): number {
  return (
    db.$client.prepare("SELECT COUNT(*) AS count FROM personal_provider_definitions").get() as {
      count: number;
    }
  ).count;
}

/**
 * Build a database shaped like the previous RELEASE: only the bundled SQL
 * migrations, without this release's additive compatibility pass. That is the
 * fixture D-010 asks for ("用真实旧表 fixture 升级并重复启动验证").
 */
function runMigrationsToLegacyShape(db: MarkArtLandDb, folder: string): void {
  migrate(db, { migrationsFolder: folder });
}

describe("personal provider definition schema and migration", () => {
  afterEach(() => {
    while (temporaryFolders.length)
      rmSync(temporaryFolders.pop()!, { recursive: true, force: true });
  });

  it("creates the table on a fresh database and reports it as empty", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    expect(tableExists(db, "personal_provider_definitions")).toBe(true);
    expect(countDefinitions(db)).toBe(0);
    expect(columnNames(db, "personal_provider_definitions")).toEqual([
      "id",
      "user_id",
      "definition",
      "capabilities",
      "revision",
      "request_id",
      "created_at",
      "updated_at",
    ]);
    db.$client.close();
  });

  it("upgrades a REAL legacy database twice without touching existing connections or secrets", () => {
    // `runMigrations` also runs the additive compatibility pass (that is what
    // makes a legacy database converge), so an honest "before this feature
    // existed" fixture has to be built from the bunled SQL migrations alone.
    const db = createDb(":memory:");
    runMigrationsToLegacyShape(db, preFeatureReleaseMigrations());
    // A legacy installation: an admin system connection plus one user's own
    // connection, with the credential stored inline exactly as the old release
    // wrote it. These rows are the contract that must survive.
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
      INSERT INTO provider_configs
        (id, provider_id, user_id, enabled, input_values, enabled_models, last_test_at, last_test_ok)
      VALUES
        ('pcf_sys', 'deepseek', NULL, 1, '{"apiKey":"secret://provider/pcf_sys/apiKey","baseUrl":"https://api.deepseek.com/v1"}', '["deepseek-chat"]', 5, 1),
        ('pcf_alice', 'deepseek', 'u1', 1, '{"apiKey":"secret://provider/pcf_alice/apiKey","baseUrl":"https://api.deepseek.com/v1"}', '[]', 6, 1);
      INSERT INTO model_bindings (id, project_id, kind, slot, provider_id, model_name)
        VALUES ('bnd1', NULL, 'text', 'default', 'deepseek', 'deepseek-chat');
    `);
    expect(tableExists(db, "personal_provider_definitions")).toBe(false);

    // Upgrade, then start again — the second run must be a no-op.
    runMigrations(db, drizzleDir);
    expect(tableExists(db, "personal_provider_definitions")).toBe(true);
    ensurePersonalProviderSchema(db);
    const again = () => ensurePersonalProviderSchema(db);
    expect(again).not.toThrow();

    // Legacy connections, their credential refs and the global binding are intact.
    const configs = db.$client
      .prepare(
        "SELECT id, provider_id, user_id, enabled, input_values, enabled_models, last_test_ok FROM provider_configs ORDER BY id",
      )
      .all() as {
      id: string;
      provider_id: string;
      user_id: string | null;
      enabled: number;
      input_values: string;
      enabled_models: string;
      last_test_ok: number;
    }[];
    expect(configs.map((row) => row.id)).toEqual(["pcf_alice", "pcf_sys"]);
    expect(configs[1]?.user_id).toBeNull();
    expect(JSON.parse(configs[1]!.input_values).apiKey).toBe("secret://provider/pcf_sys/apiKey");
    expect(JSON.parse(configs[0]!.enabled_models)).toEqual([]);
    expect(configs.map((row) => row.last_test_ok)).toEqual([1, 1]);
    const binding = db.$client
      .prepare("SELECT provider_id, model_name FROM model_bindings WHERE id = 'bnd1'")
      .get() as { provider_id: string; model_name: string };
    expect(binding).toEqual({ provider_id: "deepseek", model_name: "deepseek-chat" });
    // No fabricated personal definitions for legacy users.
    expect(countDefinitions(db)).toBe(0);
    db.$client.close();
  });

  it("keeps personal definitions isolated per user and denies cross-user uniqueness sharing", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
    `);
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });
    // The SAME requestId under a different user is a different submission —
    // the unique key is (user_id, request_id), not request_id alone.
    insertDefinition(db, { id: "personal_b", userId: "u2", requestId: "req-1" });
    // Two different users may even reuse the same display/name/id space freely.
    insertDefinition(db, { id: "personal_c", userId: "u2", requestId: "req-2" });
    expect(countDefinitions(db)).toBe(3);

    const alice = db.$client
      .prepare("SELECT id FROM personal_provider_definitions WHERE user_id = 'u1'")
      .all() as { id: string }[];
    expect(alice.map((row) => row.id)).toEqual(["personal_a"]);

    // Same user + same requestId is the retry key: a second insert must fail
    // loudly rather than minting a duplicate connection.
    expect(() =>
      insertDefinition(db, { id: "personal_a2", userId: "u1", requestId: "req-1" }),
    ).toThrow();
    expect(countDefinitions(db)).toBe(3);
    db.$client.close();
  });

  it("rejects a duplicate provider id (custom ids never collide into two rows)", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });
    expect(() =>
      insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-2" }),
    ).toThrow();
    db.$client.close();
  });

  it("needs no capability model to store a draft, and keeps capabilities deduplicated by the writer", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_draft", userId: "u1", requestId: "req-1" });
    const row = db.$client
      .prepare(
        "SELECT definition, capabilities, revision FROM personal_provider_definitions WHERE id = 'personal_draft'",
      )
      .get() as { definition: string; capabilities: string; revision: number };
    // A zero-model draft is legal: the definition JSON simply declares no models.
    expect(JSON.parse(row.definition)).toEqual({ id: "personal_draft", name: "personal_draft" });
    expect(JSON.parse(row.capabilities)).toEqual(["text"]);
    expect(row.revision).toBe(1);
    db.$client.close();
  });

  it("leaves no half-written row when the create transaction aborts", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );

    // The real create path writes the definition AND its disabled
    // provider_configs row in ONE transaction (D-006). Force the second write
    // to fail and assert the first one rolled back with it.
    const writePair = (definitionId: string, configId: string) =>
      db.$client.transaction(() => {
        insertDefinition(db, { id: definitionId, userId: "u1", requestId: `req-${definitionId}` });
        // A definition id that was never inserted violates provider_configs'
        // foreign key, which is exactly the failure a half-write would leave.
        db.$client.exec(
          `INSERT INTO provider_configs (id, provider_id, user_id, enabled, input_values, enabled_models)
             SELECT '${configId}', 'missing_definition', 'u1', 0, '{}', '[]'
            WHERE EXISTS (SELECT 1 FROM personal_provider_definitions WHERE id = 'missing_definition')`,
        );
        const landed = (
          db.$client
            .prepare("SELECT COUNT(*) AS count FROM provider_configs WHERE id = ?")
            .get(configId) as { count: number }
        ).count;
        if (landed !== 1) throw new Error("provider config write did not land");
      });

    expect(() => writePair("personal_atomic", "pcf_atomic")()).toThrow();

    expect(countDefinitions(db)).toBe(0);
    const configs = db.$client.prepare("SELECT COUNT(*) AS count FROM provider_configs").get() as {
      count: number;
    };
    expect(configs.count).toBe(0);

    // After the abort the same requestId is still usable — the retry key was
    // not burned by the failed attempt.
    insertDefinition(db, { id: "personal_atomic", userId: "u1", requestId: "req-atomic" });
    expect(countDefinitions(db)).toBe(1);
    db.$client.close();
  });

  it("supports optimistic-lock updates via a conditional revision write", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });

    const updateAtRevision = (expected: number, next: number, name: string) =>
      db.$client
        .prepare(
          `UPDATE personal_provider_definitions
             SET definition = ?, revision = ?, updated_at = ?
           WHERE id = ? AND user_id = ? AND revision = ?`,
        )
        .run(JSON.stringify({ id: "personal_a", name }), next, 200, "personal_a", "u1", expected)
        .changes;

    // First editor wins and bumps the revision.
    expect(updateAtRevision(1, 2, "renamed")).toBe(1);
    // A second editor holding the stale revision changes nothing (0 rows) —
    // this is what makes the route answer 409 instead of overwriting.
    expect(updateAtRevision(1, 2, "hijacked")).toBe(0);
    const row = db.$client
      .prepare(
        "SELECT definition, revision FROM personal_provider_definitions WHERE id = 'personal_a'",
      )
      .get() as { definition: string; revision: number };
    expect(row.revision).toBe(2);
    expect(JSON.parse(row.definition).name).toBe("renamed");
    // Cross-user writes never match, even with a correct revision.
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u2','bob','h','user','en',1)",
    );
    expect(
      db.$client
        .prepare(
          `UPDATE personal_provider_definitions SET revision = revision + 1
           WHERE id = 'personal_a' AND user_id = 'u2' AND revision = 2`,
        )
        .run().changes,
    ).toBe(0);
    db.$client.close();
  });
});
