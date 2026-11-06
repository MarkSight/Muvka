import { join } from "node:path";
import {
  type MuvkaDb,
  agentSessions,
  chapters,
  createDb,
  eq,
  novels,
  projects,
  providerConfigs,
  runMigrations,
  tasks,
} from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { describe, expect, it } from "vitest";

const migrationsFolder = join(__dirname, "..", "..", "drizzle");

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  return db;
}

describe("migrations 幂等 + schema 接入", () => {
  it("重复 runMigrations 不报错（启动幂等）", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);
    expect(() => runMigrations(db, migrationsFolder)).not.toThrow();
  });

  it("重复 runMigrations 不丢失已有数据（无重复写入/无重置）", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsFolder);

    const id = newId("tsk");
    db.insert(tasks)
      .values({
        id,
        projectId: "idempotent",
        type: "asset_image_generation",
        state: "pending",
        createdAt: now(),
      })
      .run();

    runMigrations(db, migrationsFolder);
    runMigrations(db, migrationsFolder);

    const row = db.select().from(tasks).where(eq(tasks.id, id)).get();
    expect(row?.projectId).toBe("idempotent");
    expect(row?.state).toBe("pending");
  });

  it("migrations 后核心表全部存在且可查询", () => {
    const db = makeDb();
    const coreTables = [tasks, projects, novels, chapters, providerConfigs, agentSessions];
    for (const table of coreTables) {
      expect(() => db.select().from(table).all()).not.toThrow();
    }
  });

  it("tasks 表可 CRUD（schema 正常接入 ORM）", () => {
    const db = makeDb();
    const id = newId("tsk");

    db.insert(tasks)
      .values({
        id,
        projectId: "crud",
        type: "asset_image_generation",
        state: "pending",
        createdAt: now(),
      })
      .run();

    const found = db.select().from(tasks).where(eq(tasks.id, id)).get();
    expect(found?.projectId).toBe("crud");

    db.update(tasks).set({ state: "succeeded" }).where(eq(tasks.id, id)).run();
    const updated = db.select().from(tasks).where(eq(tasks.id, id)).get();
    expect(updated?.state).toBe("succeeded");

    db.delete(tasks).where(eq(tasks.id, id)).run();
    expect(db.select().from(tasks).where(eq(tasks.id, id)).get()).toBeUndefined();
  });

  it("drizzle ORM 正确映射 JSON 字段（payload 读写一致）", () => {
    const db = makeDb();
    const id = newId("tsk");
    const payload = { key: "value", nested: { x: 1 }, list: [1, 2, 3] };

    db.insert(tasks)
      .values({
        id,
        projectId: "json",
        type: "video_generation",
        state: "pending",
        createdAt: now(),
        payload,
      })
      .run();

    const row = db.select().from(tasks).where(eq(tasks.id, id)).get();
    expect(row?.payload).toEqual(payload);

    db.delete(tasks).where(eq(tasks.id, id)).run();
  });

  it("能力升级三期新表在重复启动后仍可读写，新增表跑两次结构一致", () => {
    const db = makeDb();
    const snapshot = () =>
      db.$client
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE name IN ('agent_queued_inputs','provider_trials','reference_breakdowns','media_candidate_sources') ORDER BY name",
        )
        .all();
    const before = snapshot();
    expect(before).toHaveLength(4);
    runMigrations(db, migrationsFolder);
    expect(snapshot()).toEqual(before);
  });
});
