import { describe, expect, it } from "vitest";
import { serverContext } from "./context.js";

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
describe("regression: serverContext startup must not crash", () => {
  it("initializes db + task center without throwing", () => {
    const globalRef = globalThis as unknown as { __markartland?: unknown };
    delete globalRef.__markartland;

    const ctx = serverContext();
    expect(ctx.db).toBeDefined();
    expect(ctx.taskCenter).toBeDefined();

    ctx.taskCenter.stop();
    delete globalRef.__markartland;
  });
});
