/**
 * 自动生产模式下的连续性准入回归：warn 级 `requires_confirmation` 免人工确认，硬阻断仍拒绝。
 *
 * 跨层：`admitGenerationConsumer` → `readAutomationPolicy`（settings 行）→ 真实连续性准入与审计 → 真实 sqlite。
 * 真实依赖：完整迁移、真实审计读模型（分集自由文本产生不可验证项）、真实目标/分集确认记忆写入。
 * 替身：无。测试默认（`MUVKA_AUTOMATION_MODE=review`）覆盖 review 模式不变；自动模式由写 settings 行开启。
 * 守住的契约：策略只可能把 `requires_confirmation` 变成 `ready`，`blocked` / `unavailable` 绝不因策略放行；
 * 自动确认与用户确认走同一条严格契约，并把自动化执行者身份写进记忆供事后审计与撤销。
 */
import { join } from "node:path";
import {
  type MuvkaDb,
  assets,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  settings,
  storyboards,
  users,
} from "@muvka/db";
import { AUTOMATION_ACTOR_ID } from "@muvka/shared";
import { eq, like } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { writeAutomationPolicy } from "./automationPolicy";
import { auditEpisodeContinuity, fingerprintContinuityAudit } from "./continuityAudit";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";
import {
  continuityGenerationAckKey,
  readContinuityGenerationAck,
} from "./dataObjects/continuityGenerationAckCommands";

const PROJECT_ID = "prj_auto";
const ACK_PREFIX = "continuity-generation-ack:";

/**
 * 一个用户 + 一个项目 + 三个分集：warn 档（有自由文本，审计出不可验证项）、
 * block_deterministic 档（分镜缺图 → 确定性阻断）、enforcement 损坏档（读模型不可用）。
 * 另有一个没有连续性结构化状态的旧角色资产，作为目标级（与分集无关）的 warn 级确认来源。
 */
function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_auto", name: "Auto", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: PROJECT_ID,
      userId: "usr_auto",
      name: "Auto production",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "episode_warn",
      projectId: PROJECT_ID,
      episode: 1,
      name: "Warn",
      continuityEnforcement: "warn",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "episode_blocked",
      projectId: PROJECT_ID,
      episode: 2,
      name: "Blocked",
      continuityEnforcement: "block_deterministic",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "episode_broken",
      projectId: PROJECT_ID,
      episode: 3,
      name: "Broken",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  // warn 分集：自由文本让审计报「天气/时间/服装/伤势不可验证」，属可确认的 warn 级告警；
  // 有图避免确定性缺图阻断。
  db.insert(storyboards)
    .values({
      id: "sbd_warn",
      projectId: PROJECT_ID,
      scriptEpisodeId: "episode_warn",
      order: 0,
      visualPrompt: "Rainy night on the rooftop, characters soaked.",
      imagePath: "/media/warn.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sbd_warn_2",
      projectId: PROJECT_ID,
      scriptEpisodeId: "episode_warn",
      order: 1,
      imagePath: "/media/warn-2.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  // block_deterministic 分集：分镜没有图 → 确定性 blocked。
  db.insert(storyboards)
    .values({
      id: "sbd_blocked",
      projectId: PROJECT_ID,
      scriptEpisodeId: "episode_blocked",
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sbd_broken",
      projectId: PROJECT_ID,
      scriptEpisodeId: "episode_broken",
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_legacy",
      projectId: PROJECT_ID,
      type: "character",
      name: "Legacy character",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  // 损坏的 enforcement 正常类型化写入构造不出来，直接改原始值模拟旧库脏数据。
  db.$client
    .prepare("UPDATE script_episodes SET continuity_enforcement = ? WHERE id = ?")
    .run("invalid", "episode_broken");
  return db;
}

/** 打开自动生产总模式；`gates` 可单独把某个门留在人工。 */
function activateAutomation(db: MuvkaDb, gates?: Record<string, "auto" | "manual">): void {
  writeAutomationPolicy({ mode: "auto", ...(gates ? { gates } : {}) }, db);
}

/** 目标级与分集级确认记忆的写入行数；`automation_policy` 行不算确认记忆。 */
function savedAckCount(db: MuvkaDb): number {
  return db
    .select()
    .from(settings)
    .where(like(settings.key, `${ACK_PREFIX}%`))
    .all().length;
}

function episodeAck(db: MuvkaDb, episodeId: string) {
  return db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, episodeId)).get()
    ?.continuityAck;
}

const legacyAsset = {
  projectId: PROJECT_ID,
  target: { kind: "asset" as const, assetId: "ast_legacy" },
};
const warnStoryboard = {
  projectId: PROJECT_ID,
  target: { kind: "storyboard" as const, storyboardId: "sbd_warn" },
};

describe("连续性准入的自动确认（review / auto / 硬阻断）", () => {
  it("review 模式与改动前完全一致：仍返回 continuity_confirmation_required 且不写任何记忆", () => {
    const db = makeDb();
    const ignored = admitGenerationConsumer(db, legacyAsset);
    expect(ignored).toMatchObject({
      ok: true,
      value: {
        decision: "requires_confirmation",
        errorCode: "continuity_confirmation_required",
        confirmation: { required: true, satisfied: false },
      },
    });
    expect(admitGenerationConsumer(db, warnStoryboard)).toMatchObject({
      ok: true,
      value: {
        decision: "requires_confirmation",
        errorCode: "continuity_confirmation_required",
        episode: { decision: "requires_confirmation" },
      },
    });
    expect(savedAckCount(db)).toBe(0);
    expect(episodeAck(db, "episode_warn")).toBeNull();
    // 硬阻断与读模型不可用在 review 下也照旧拒绝，不因下面用例开启自动模式而改变。
    expect(
      admitGenerationConsumer(db, {
        projectId: PROJECT_ID,
        target: { kind: "storyboard", storyboardId: "sbd_blocked" },
      }),
    ).toMatchObject({ ok: true, value: { decision: "blocked", errorCode: "continuity_blocked" } });
  });

  it("自动总开关打开但 continuityAck 门为 manual 时仍要求人工确认", () => {
    const db = makeDb();
    activateAutomation(db, { continuityAck: "manual" });
    expect(admitGenerationConsumer(db, legacyAsset)).toMatchObject({
      ok: true,
      value: {
        decision: "requires_confirmation",
        errorCode: "continuity_confirmation_required",
      },
    });
    expect(savedAckCount(db)).toBe(0);
  });

  it("auto 模式：同一输入从 requires_confirmation 变为 ready（errorCode 为 null）并以自动化身份保存记忆", () => {
    const db = makeDb();
    // 同一份输入、同一个库：先按 review 语义要求确认，再开启自动生产后免人工确认。
    expect(admitGenerationConsumer(db, legacyAsset)).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation", errorCode: "continuity_confirmation_required" },
    });
    activateAutomation(db);

    const admitted = admitGenerationConsumer(db, legacyAsset);
    expect(admitted).toMatchObject({
      ok: true,
      value: {
        decision: "ready",
        errorCode: null,
        requiresConfirmation: false,
        confirmation: { required: false, satisfied: true },
      },
    });
    expect(savedAckCount(db)).toBe(1);
    const saved = readContinuityGenerationAck(
      db,
      continuityGenerationAckKey(PROJECT_ID, "asset", "ast_legacy"),
    );
    expect(saved).toMatchObject({
      actor: AUTOMATION_ACTOR_ID,
      reason: expect.stringContaining("continuity_ack"),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    // 第二次调用复用自动化确认记忆，不再重写也不再要求确认。
    expect(admitGenerationConsumer(db, legacyAsset)).toMatchObject({
      ok: true,
      value: { decision: "ready", errorCode: null },
    });
    expect(savedAckCount(db)).toBe(1);
  });

  it("auto 模式：分集级确认同样自动覆盖，分集记忆让同集其它目标直接放行", () => {
    const db = makeDb();
    activateAutomation(db);

    expect(admitGenerationConsumer(db, warnStoryboard)).toMatchObject({
      ok: true,
      value: {
        decision: "ready",
        errorCode: null,
        episode: { decision: "ready" },
      },
    });
    // 分集 ack 的指纹必须等于本次判定消费的实时审计指纹（确认的就是判定看到的风险）。
    const expectedFingerprint = fingerprintContinuityAudit(
      auditEpisodeContinuity(db, { projectId: PROJECT_ID, episodeId: "episode_warn" }),
    );
    expect(episodeAck(db, "episode_warn")).toMatchObject({
      fingerprint: expectedFingerprint,
      enforcement: "warn",
    });
    // 目标级记忆落 `settings`，分集级记忆落 `script_episodes.continuityAck`，各写一条。
    expect(savedAckCount(db)).toBe(1);

    // 即使把策略切回 review，已自动确认的分集级记忆仍让同集其它目标免确认（与用户 ack 同语义）。
    writeAutomationPolicy({ mode: "review" }, db);
    expect(
      admitGenerationConsumer(db, {
        projectId: PROJECT_ID,
        target: { kind: "storyboard", storyboardId: "sbd_warn_2" },
      }),
    ).toMatchObject({ ok: true, value: { decision: "ready", errorCode: null } });
  });

  it("blocked 与 unavailable 绝不因自动策略放行，也不产生确认记忆", () => {
    const db = makeDb();
    activateAutomation(db);

    expect(
      admitGenerationConsumer(db, {
        projectId: PROJECT_ID,
        target: { kind: "storyboard", storyboardId: "sbd_blocked" },
      }),
    ).toMatchObject({
      ok: true,
      value: {
        decision: "blocked",
        errorCode: "continuity_blocked",
        episode: { decision: "blocked" },
      },
    });
    expect(
      admitGenerationConsumer(db, {
        projectId: PROJECT_ID,
        target: { kind: "storyboard", storyboardId: "sbd_broken" },
      }),
    ).toMatchObject({
      ok: true,
      value: {
        decision: "unavailable",
        errorCode: "continuity_unavailable",
      },
    });
    expect(savedAckCount(db)).toBe(0);
    expect(episodeAck(db, "episode_blocked")).toBeNull();
    expect(episodeAck(db, "episode_broken")).toBeNull();
  });

  it("自动模式下显式人工确认仍按人工归因保存（自动化不覆盖调用方身份）", () => {
    const db = makeDb();
    activateAutomation(db);

    expect(
      admitGenerationConsumer(db, {
        ...legacyAsset,
        confirmed: true,
        actor: "usr_auto",
        reason: "Reviewed the legacy visual manually.",
      }),
    ).toMatchObject({ ok: true, value: { decision: "ready", errorCode: null } });
    expect(
      readContinuityGenerationAck(
        db,
        continuityGenerationAckKey(PROJECT_ID, "asset", "ast_legacy"),
      ),
    ).toMatchObject({
      actor: "usr_auto",
      reason: "Reviewed the legacy visual manually.",
    });
  });
});
