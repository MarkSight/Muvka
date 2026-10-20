/**
 * 写入侧连续性准入的共享实现回归：页面、Agent、批量三条消费者必须拿到同一个决定。
 *
 * 跨层：`admitGenerationConsumer` → 连续性判定与项目资产状态 → 真实 sqlite（跑真实迁移）。
 * 真实依赖：真实表结构；fixture 造一个没有结构化连续性状态的旧资产，命中 `unverifiable_legacy`。
 * 替身：无——三条消费者调用同一个函数，这里用三次相同入参证明决定逐字段一致；
 * 另外单独覆盖「只有布尔确认」与「带 actor + reason 的可归因确认」两种输入。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  settings,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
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

// 回归：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。
describe("regression: 无分集资产确认后不再反复弹框（2026-10-20）", () => {
  it("明确确认保存到数据库，下次调用无需再次确认且明细点名缺少身份规范", () => {
    const db = fixture();
    const common = {
      projectId: "prj_consumer",
      target: { kind: "asset" as const, assetId: "ast_legacy" },
    };
    const first = admitGenerationConsumer(db, common);
    expect(first).toMatchObject({
      ok: true,
      value: {
        details: {
          confirmationWarnings: [
            expect.objectContaining({
              code: "unverifiable_legacy",
              details: expect.objectContaining({
                identityPolicyFailure: "visual_spec_unavailable",
              }),
            }),
          ],
        },
      },
    });
    expect(
      admitGenerationConsumer(db, {
        ...common,
        confirmed: true,
        actor: "usr_consumer",
        reason: "reviewed",
      }),
    ).toMatchObject({ ok: true, value: { decision: "ready" } });
    expect(
      db.$client
        .prepare(
          "SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'continuity-generation-ack:%'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(admitGenerationConsumer(db, common)).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
  });
});

describe("regression: 确认记忆只接受相同问题（2026-10-20）", () => {
  const target = { kind: "asset" as const, assetId: "ast_legacy" };
  const common = { projectId: "prj_consumer", target };
  const confirmed = { confirmed: true, actor: "usr_consumer", reason: "reviewed" };

  it("裸布尔和取消前的预检不保存记忆，另一目标不共享确认", () => {
    const db = fixture();
    admitGenerationConsumer(db, { ...common, confirmed: true });
    expect(db.select().from(settings).all()).toHaveLength(0);
    admitGenerationConsumer(db, { ...common, ...confirmed });
    db.insert(assets)
      .values({
        id: "other",
        projectId: "prj_consumer",
        type: "character",
        name: "Other",
        structured: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      admitGenerationConsumer(db, {
        projectId: "prj_consumer",
        target: { kind: "asset", assetId: "other" },
      }),
    ).toMatchObject({ ok: true, value: { decision: "requires_confirmation" } });
    expect(admitGenerationConsumer(db, { projectId: "foreign", target })).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

  it("已确认后执行策略改变仍需确认，新的硬阻断不能绕过", () => {
    const db = fixture();
    db.insert(scriptEpisodes)
      .values({
        id: "episode",
        projectId: "prj_consumer",
        episode: 1,
        name: "Episode",
        continuityEnforcement: "warn",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const scoped = { ...common, episodeId: "episode" };
    expect(admitGenerationConsumer(db, { ...scoped, ...confirmed })).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
    expect(admitGenerationConsumer(db, scoped)).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
    db.update(scriptEpisodes)
      .set({ continuityEnforcement: "block_deterministic" })
      .where(eq(scriptEpisodes.id, "episode"))
      .run();
    expect(admitGenerationConsumer(db, scoped)).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation" },
    });
    db.update(assets)
      .set({ generatedImagePath: "/media/not-indexed.png" })
      .where(eq(assets.id, "ast_legacy"))
      .run();
    expect(admitGenerationConsumer(db, common)).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation" },
    });
    expect(
      admitGenerationConsumer(db, {
        ...common,
        target: { ...target, requestedMode: "preserve_identity" },
      }),
    ).toMatchObject({ ok: true, value: { decision: "blocked" } });
    expect(
      admitGenerationConsumer(db, {
        ...common,
        ...confirmed,
        target: { ...target, requestedMode: "preserve_identity" },
      }),
    ).toMatchObject({ ok: true, value: { decision: "blocked" } });
  });

  it("损坏的记忆按未确认处理，不把无效目标或不可用状态当成就绪", () => {
    const db = fixture();
    admitGenerationConsumer(db, { ...common, ...confirmed });
    db.update(settings).set({ value: "bad-json" }).run();
    expect(admitGenerationConsumer(db, common)).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation" },
    });
    expect(admitGenerationConsumer(db, { ...common, episodeId: "missing" })).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });
});

// 回归：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。
it("regression: 旧图被更换及读模型不可用时不复用旧确认（2026-10-20）", () => {
  const db = fixture();
  const common = {
    projectId: "prj_consumer",
    target: { kind: "asset" as const, assetId: "ast_legacy" },
  };
  const confirmed = { confirmed: true, actor: "usr_consumer", reason: "reviewed" };
  db.update(assets)
    .set({ generatedImagePath: "/media/old.png" })
    .where(eq(assets.id, "ast_legacy"))
    .run();
  admitGenerationConsumer(db, { ...common, ...confirmed });
  expect(admitGenerationConsumer(db, common)).toMatchObject({
    ok: true,
    value: { decision: "ready" },
  });
  db.update(assets)
    .set({ generatedImagePath: "/media/new.png" })
    .where(eq(assets.id, "ast_legacy"))
    .run();
  expect(admitGenerationConsumer(db, common)).toMatchObject({
    ok: true,
    value: { decision: "requires_confirmation" },
  });
  db.insert(scriptEpisodes)
    .values({
      id: "broken",
      projectId: "prj_consumer",
      episode: 1,
      name: "Broken",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  // 模拟已损坏的持久化值；正常类型化写入不能构造这个值。
  db.$client
    .prepare("UPDATE script_episodes SET continuity_policy = ? WHERE id = ?")
    .run("invalid", "broken");
  expect(
    admitGenerationConsumer(db, { ...common, ...confirmed, episodeId: "broken" }),
  ).toMatchObject({ ok: true, value: { decision: "unavailable" } });
});
