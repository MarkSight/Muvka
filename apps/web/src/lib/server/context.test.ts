import { assets, eq, projects, tasks, users } from "@markartland/db";
import { now } from "@markartland/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverContext } from "./context.js";

const globalRef = globalThis as unknown as {
  __markartland?: { db: unknown; taskCenter: { stop: () => void } };
};

/**
 * 回归：后台启动必须不崩（20260708-server_error-旧库迁移不兼容）。
 *
 * 用户原话：「我现在打开后台还是server_error」
 * 根因：bb27384 压平迁移后，旧库 __drizzle_migrations 有 18 条记录，
 * drizzle 尝试重新 CREATE TABLE → 报错 → serverContext() 抛 → 所有 API
 * 返回 server_error。
 * 修复：runMigrations 前调和旧库迁移记录。
 * 本测试验证 serverContext() 在 VITEST 内存库下能完整初始化——
 * 覆盖 db 创建、迁移、model 绑定修复、text 状态修复、TaskCenter 启动
 * 全链路。
 */
describe("serverContext startup", () => {
  beforeAll(() => {
    delete globalRef.__markartland;
  });

  afterAll(() => {
    const ctx = globalRef.__markartland;
    if (ctx) ctx.taskCenter.stop();
    delete globalRef.__markartland;
  });

  it("initializes db + task center without throwing", () => {
    const ctx = serverContext();
    expect(ctx.db).toBeDefined();
    expect(ctx.taskCenter).toBeDefined();
  });

  it("系统启动后 db 与 taskCenter 全部就绪", () => {
    const ctx = serverContext();
    expect(() => ctx.db.select().from(tasks).limit(1).all()).not.toThrow();
  });

  it("系统启动后 globalThis 单例已挂载（dev reload 不重复初始化）", () => {
    const ctx = serverContext();
    expect(globalRef.__markartland).toBe(ctx);
  });

  it("重复 serverContext() 返回同一实例，不重复跑 migrations / start", () => {
    const first = serverContext();
    const second = serverContext();
    expect(second).toBe(first);
  });

  it("系统启动后 taskCenter 可创建任务（后台调度链路就绪）", () => {
    const ctx = serverContext();
    const task = ctx.taskCenter.create({
      projectId: "startup-smoke",
      type: "asset_image_generation",
    });
    expect(task.id).toMatch(/^tsk_/);
    expect(task.state).toBe("pending");
    ctx.taskCenter.cancel(task.id);
  });

  it("routes task terminal effects through the server context change hook", () => {
    const ctx = serverContext();
    const timestamp = now();
    ctx.db
      .insert(users)
      .values({
        id: "usr_terminal",
        name: "Terminal Owner",
        passwordHash: "hash",
        locale: "en",
        createdAt: timestamp,
      })
      .run();
    ctx.db
      .insert(projects)
      .values({
        id: "prj_terminal",
        userId: "usr_terminal",
        name: "Terminal Project",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    ctx.db
      .insert(assets)
      .values({
        id: "ast_terminal",
        projectId: "prj_terminal",
        type: "character",
        name: "Hero",
        generationState: "queued",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    const task = ctx.taskCenter.create({
      projectId: "prj_terminal",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: "ast_terminal" },
    });
    ctx.taskCenter.cancel(task.id);

    expect(
      ctx.db.select().from(assets).where(eq(assets.id, "ast_terminal")).get()?.generationState,
    ).toBe("idle");
  });

  it("系统启动后 health loop 已启动（schedulerPolicy 不抛错）", () => {
    const ctx = serverContext();
    expect(() => ctx.taskCenter.list("startup-smoke")).not.toThrow();
  });
});
