/**
 * 写入侧连续性准入的共享实现回归：页面、Agent、批量三条消费者必须拿到同一个决定。
 *
 * 跨层：`admitGenerationConsumer` → 连续性判定与项目资产状态 → 真实 sqlite（跑真实迁移）。
 * 真实依赖：真实表结构；fixture 造一个没有结构化连续性状态的旧资产，命中 `unverifiable_legacy`。
 * 替身：无——三条消费者调用同一个函数，这里用三次相同入参证明决定逐字段一致；
 * 另外单独覆盖「只有布尔确认」与「带 actor + reason 的可归因确认」两种输入。
 */
import { join } from "node:path";
import { assets, createDb, projects, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";

/** 一个用户 + 一个项目 + 一个没有结构化连续性状态的旧角色资产。时间戳固定为 1。 */
function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({
      id: "usr_consumer",
      name: "Consumer",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_consumer",
      userId: "usr_consumer",
      name: "Consumer",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_legacy",
      projectId: "prj_consumer",
      type: "character",
      name: "Legacy character",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("shared continuity generation consumers", () => {
  it("keeps page, Agent and batch decisions identical and requires attributable confirmation", () => {
    const db = fixture();
    const target = { kind: "asset" as const, assetId: "ast_legacy" };
    const common = { projectId: "prj_consumer", target };
    const decisions = [
      admitGenerationConsumer(db, common), // 页面路由适配层
      admitGenerationConsumer(db, common), // Agent 的 create_task 适配层
      admitGenerationConsumer(db, common), // 推广批次适配层
    ];
    for (const decision of decisions) {
      expect(decision).toMatchObject({
        ok: true,
        value: {
          decision: "requires_confirmation",
          errorCode: "continuity_confirmation_required",
          code: "unverifiable_legacy",
        },
      });
    }
    expect(decisions[1]).toEqual(decisions[0]);
    expect(decisions[2]).toEqual(decisions[0]);

    const bareBoolean = admitGenerationConsumer(db, { ...common, confirmed: true });
    expect(bareBoolean).toMatchObject({ ok: true, value: { decision: "requires_confirmation" } });
    const attributable = admitGenerationConsumer(db, {
      ...common,
      confirmed: true,
      actor: "usr_consumer",
      reason: "Accepted the unverifiable legacy visual from the generation form.",
    });
    expect(attributable).toMatchObject({ ok: true, value: { decision: "ready" } });
    // 准入只做判定，不落任务行。
    expect(db.$client.prepare("SELECT COUNT(*) AS count FROM tasks").get()).toEqual({ count: 0 });
  });
});
