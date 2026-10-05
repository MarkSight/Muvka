/**
 * 终态任务行残留 `failure_reason` 的收敛守卫（docs/fixlog/2026-10-05-task-failure-reason-residue.md）。
 *
 * 为何这么测：bug 出在「自动重试成功/取消后旧失败原因留在行上」，修复分两层——写入侧由
 * 任务中心在终态迁移时清空（packages/tasks 的回归测试覆盖），存量行由 `runMigrations` 的
 * `clearStaleTaskFailureReasons` 收敛。这里走真实迁移管线（内存 SQLite + 打包的 drizzle 目录），
 * 断言的是升级后库里的行状态，不是 ORM 定义。
 * 守护的契约：
 *   1. succeeded/cancelled 行不再携带 failure_reason（前端不再在已完成/已取消下渲染「任务失败」）；
 *   2. failed 行的原因与 pending 行的重试提示原样保留；
 *   3. 幂等：重复执行是空操作；
 *   4. 没有 `failure_reason` 列的旧库桩表直接跳过，启动不崩。
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type MarkArtLandDb,
  clearStaleTaskFailureReasons,
  createDb,
  runMigrations,
} from "../index.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** 取一行当前的 failure_reason（可能为 null）。 */
function failureReasonOf(db: MarkArtLandDb, id: string): string | null {
  return (
    db.$client.prepare("SELECT failure_reason FROM tasks WHERE id = ?").get(id) as {
      failure_reason: string | null;
    }
  ).failure_reason;
}

describe("stale task failure_reason residue", () => {
  it("clears terminal rows through the real migration pipeline and keeps live reasons", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at)
        VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at)
        VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, failure_reason, created_at) VALUES
        ('t_succeeded', 'p1', 'story_bible_generation', 'succeeded', '{}', 'provider exploded', 1),
        ('t_cancelled', 'p1', 'video_generation', 'cancelled', '{}', 'provider exploded', 2),
        ('t_failed', 'p1', 'video_generation', 'failed', '{}', 'provider exploded', 3),
        ('t_pending', 'p1', 'video_generation', 'pending', '{}', 'provider exploded', 4);
    `);

    // 第二次 runMigrations：drizzle 按登记跳过全部迁移，兼容钩子照常执行并收敛数据。
    runMigrations(db, drizzleDir);

    expect(failureReasonOf(db, "t_succeeded")).toBeNull();
    expect(failureReasonOf(db, "t_cancelled")).toBeNull();
    expect(failureReasonOf(db, "t_failed")).toBe("provider exploded");
    expect(failureReasonOf(db, "t_pending")).toBe("provider exploded");
    db.$client.close();
  });

  it("is idempotent: a second explicit pass changes nothing and does not throw", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at)
        VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at)
        VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, failure_reason, created_at) VALUES
        ('t_succeeded', 'p1', 'story_bible_generation', 'succeeded', '{}', 'stale reason', 1),
        ('t_failed', 'p1', 'video_generation', 'failed', '{}', 'live reason', 2);
    `);
    clearStaleTaskFailureReasons(db);
    expect(failureReasonOf(db, "t_succeeded")).toBeNull();
    expect(failureReasonOf(db, "t_failed")).toBe("live reason");

    expect(() => clearStaleTaskFailureReasons(db)).not.toThrow();
    expect(failureReasonOf(db, "t_failed")).toBe("live reason");
    db.$client.close();
  });

  it("skips legacy stub tables without the column instead of failing startup", () => {
    const db = createDb(":memory:");
    // 旧库的 tasks 可能只有最小兼容形状（见 migrationIntegrity 的 14 条迁移 fixture）。
    db.$client.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO tasks (id, state, created_at) VALUES ('t_legacy', 'succeeded', 1);
    `);

    expect(() => clearStaleTaskFailureReasons(db)).not.toThrow();
    const row = db.$client.prepare("SELECT state FROM tasks WHERE id = 't_legacy'").get() as {
      state: string;
    };
    expect(row.state).toBe("succeeded");
    db.$client.close();
  });
});
