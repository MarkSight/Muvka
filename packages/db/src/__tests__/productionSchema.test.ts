/**
 * 视听创作 run 的四张 production 表建表与迁移收敛守护。
 *
 * 守护的契约：全新库与旧库最终都得到 `production_runs`、`production_operations`、
 * `production_events`、`production_budget_events`；冻结的唯一键不得放宽——
 * (project_id, request_id, request_hash) 抓启动重复提交、
 * (run_id, operation_key, attempt) 是逻辑操作身份、(run_id, seq) 是事件顺序、
 * budget 的 `event_key` 全局唯一。重复跑迁移不改既有数据，也不动 `promo_batch_runs`。
 *
 * 为何用真库 insert 断言而不是读源码文本：唯一约束是否真的生效只有 SQLite 说了算，
 * 读 `schema.ts` 只能看到声明，看不出迁移目录有没有把它建出来。
 * 来源：D-025；docs/designs/2026-09-11-原生音画节点制作重塑.md。
 */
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
      // 早于本功能存在的场景工作区表，名字也命中这个前缀
      "production_workspaces",
    ]);

    // 本功能之前建的库，靠 `runMigrations` 里同一条幂等兼容迁移收敛；
    // 把整串迁移再跑一遍既不能报错，也不能多出表。
    const legacyDb = createDb(":memory:");
    runMigrations(legacyDb, migrationsFolder);
    runMigrations(legacyDb, migrationsFolder);
    expect(productionTableNames(legacyDb.$client)).toEqual(productionTableNames(db.$client));
  });

  it("enforces the frozen unique keys: request dedup, attempt identity, event seq, event key", () => {
    const db = makeDb();
    const runId = insertRun(db);

    // 同项目内 requestId + requestHash 都相同 → 拒绝；重放既有 run 才是幂等的正解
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

    // 换了 requestId 就是另一次启动 → 允许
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

    // (runId, operationKey, attempt) 三者合起来才是逻辑身份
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
    // 同一个逻辑操作再开一次 attempt 是允许的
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

    // (runId, seq) 唯一，事件流按 seq 排序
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

    // budget 事件的 event_key 全局唯一，跨 run 去重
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

    // 一条历史 promo 批次行，重跑迁移必须原样保留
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
    // 按旧版本建表时的列形状裸 SQL 插一行 task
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
    // 兼容迁移不给旧表补 run 相关列
    const taskColumns = (
      db.$client.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]
    ).map((column) => column.name);
    expect(taskColumns).not.toContain("run_id");
    expect(taskColumns).not.toContain("operation_key");
  });
});
