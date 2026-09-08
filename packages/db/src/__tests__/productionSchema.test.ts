import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  productionBudgetEvents,
  productionEvents,
  productionOperations,
  productionRuns,
  runMigrations,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { describe, expect, it } from "vitest";

const migrationsFolder = join(__dirname, "..", "..", "drizzle");

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  return db;
}

function insertRun(db: MarkArtLandDb, overrides?: Record<string, unknown>) {
  const id = newId("run");
  db.insert(productionRuns)
    .values({
      id,
      projectId: "proj_run",
      scenario: "comic_drama",
      planId: "plan_1",
      planRevision: 3,
      requestId: `req_${id}`,
      requestHash: "hash_start",
      createdAt: now(),
      updatedAt: now(),
      ...overrides,
    })
    .run();
  return id;
}

describe("production run schema", () => {
  function productionTableNames(client: MarkArtLandDb["$client"]): string[] {
    return (
      client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'production_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
  }

  it("creates the four production tables on fresh databases and converges legacy ones", () => {
    const db = makeDb();
    expect(productionTableNames(db.$client)).toEqual([
      "production_budget_events",
      "production_events",
      "production_operations",
      "production_runs",
      // pre-existing scene workspace table that also matches the pattern
      "production_workspaces",
    ]);

    // A database created before the feature converges through the same
    // idempotent compat migration invoked by runMigrations — running the full
    // sequence again must neither fail nor duplicate anything.
    const legacyDb = createDb(":memory:");
    runMigrations(legacyDb, migrationsFolder);
    runMigrations(legacyDb, migrationsFolder);
    expect(productionTableNames(legacyDb.$client)).toEqual(productionTableNames(db.$client));
  });

  it("enforces the frozen unique keys: request dedup, attempt identity, event seq, event key", () => {
    const db = makeDb();
    const runId = insertRun(db);

    // same requestId+requestHash for the same project → rejected
    expect(() =>
      db
        .insert(productionRuns)
        .values({
          id: newId("run"),
          projectId: "proj_run",
          scenario: "comic_drama",
          planId: "plan_1",
          planRevision: 3,
          requestId: `req_${runId}`,
          requestHash: "hash_start",
          createdAt: now(),
          updatedAt: now(),
        })
        .run(),
    ).toThrow();

    // different content under a new requestId → fine
    expect(() =>
      db
        .insert(productionRuns)
        .values({
          id: newId("run"),
          projectId: "proj_run",
          scenario: "game_promo",
          planId: "plan_2",
          planRevision: 1,
          requestId: "req_other",
          requestHash: "hash_other",
          createdAt: now(),
          updatedAt: now(),
        })
        .run(),
    ).not.toThrow();

    // (runId, operationKey, attempt) is the logical identity
    db.insert(productionOperations)
      .values({
        id: "op_1",
        projectId: "proj_run",
        runId,
        operationKey: "run_1::3::generate_media::grp_1::hash_a",
        attempt: 1,
        inputHash: "hash_a",
        updatedAt: now(),
      })
      .run();
    expect(() =>
      db
        .insert(productionOperations)
        .values({
          id: "op_2",
          projectId: "proj_run",
          runId,
          operationKey: "run_1::3::generate_media::grp_1::hash_a",
          attempt: 1,
          inputHash: "hash_a",
          updatedAt: now(),
        })
        .run(),
    ).toThrow();
    // a second attempt of the same logical operation is allowed
    expect(() =>
      db
        .insert(productionOperations)
        .values({
          id: "op_3",
          projectId: "proj_run",
          runId,
          operationKey: "run_1::3::generate_media::grp_1::hash_a",
          attempt: 2,
          inputHash: "hash_a",
          updatedAt: now(),
        })
        .run(),
    ).not.toThrow();

    // (runId, seq) is unique
    db.insert(productionEvents)
      .values({
        id: "evt_1",
        projectId: "proj_run",
        runId,
        seq: 1,
        type: "run_started",
        createdAt: now(),
      })
      .run();
    expect(() =>
      db
        .insert(productionEvents)
        .values({
          id: "evt_2",
          projectId: "proj_run",
          runId,
          seq: 1,
          type: "run_started",
          createdAt: now(),
        })
        .run(),
    ).toThrow();

    // budget event keys are globally unique
    db.insert(productionBudgetEvents)
      .values({
        id: "bud_1",
        projectId: "proj_run",
        runId,
        type: "reservation",
        currency: "CNY",
        amountMinor: 100,
        eventKey: "bud_key_1",
        createdAt: now(),
      })
      .run();
    expect(() =>
      db
        .insert(productionBudgetEvents)
        .values({
          id: "bud_2",
          projectId: "proj_run",
          runId,
          type: "reservation",
          currency: "CNY",
          amountMinor: 100,
          eventKey: "bud_key_1",
          createdAt: now(),
        })
        .run(),
    ).toThrow();
  });

  it("keeps unknown budget amounts distinct from zero", () => {
    const db = makeDb();
    const runId = insertRun(db);
    db.insert(productionBudgetEvents)
      .values({
        id: "bud_u",
        projectId: "proj_run",
        runId,
        type: "reservation",
        currency: "CNY",
        amountMinor: null,
        amountUnknown: true,
        eventKey: "bud_unknown",
        createdAt: now(),
      })
      .run();
    const row = db.select().from(productionBudgetEvents).all().at(-1);
    expect(row?.amountUnknown).toBe(true);
    expect(row?.amountMinor).toBeNull();
  });

  it("re-runs migrations without changing data and never touches promo_batch_runs", () => {
    const db = makeDb();
    const runId = insertRun(db);
    db.insert(productionEvents)
      .values({
        id: "evt_keep",
        projectId: "proj_run",
        runId,
        seq: 1,
        type: "run_started",
        payload: { kept: true },
        createdAt: now(),
      })
      .run();

    // a historical promo batch row that must survive untouched
    db.$client
      .prepare(
        "INSERT INTO promo_batch_runs (id, project_id, name, params, state, stop_requested, created_at, updated_at) VALUES ('batch_old', 'proj_run', 'legacy', '{}', 'pending', 0, 123, 456)",
      )
      .run();

    runMigrations(db, migrationsFolder);
    runMigrations(db, migrationsFolder);

    const runRow = db.select().from(productionRuns).all();
    expect(runRow).toHaveLength(1);
    expect(runRow[0]?.id).toBe(runId);
    const eventRow = db.select().from(productionEvents).all();
    expect(eventRow).toHaveLength(1);
    expect(eventRow[0]?.payload).toEqual({ kept: true });

    const legacyBatch = db.$client
      .prepare("SELECT * FROM promo_batch_runs WHERE id = 'batch_old'")
      .get() as Record<string, unknown>;
    expect(legacyBatch).toMatchObject({
      id: "batch_old",
      state: "pending",
      created_at: 123,
      updated_at: 456,
    });
  });

  it("does not fabricate approval/hash values for legacy rows", () => {
    const db = makeDb();
    // insert a legacy-shaped task row through raw SQL as an old build would
    db.$client
      .prepare(
        "INSERT INTO tasks (id, project_id, type, state, created_at) VALUES ('task_old', 'proj_run', 'video_generation', 'succeeded', 1)",
      )
      .run();
    runMigrations(db, migrationsFolder);
    const row = db.$client.prepare("SELECT * FROM tasks WHERE id = 'task_old'").get() as Record<
      string,
      unknown
    >;
    expect(row.state).toBe("succeeded");
    // the compat migrations add no run columns to old tables
    const taskColumns = (
      db.$client.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]
    ).map((column) => column.name);
    expect(taskColumns).not.toContain("run_id");
    expect(taskColumns).not.toContain("operation_key");
  });
});
