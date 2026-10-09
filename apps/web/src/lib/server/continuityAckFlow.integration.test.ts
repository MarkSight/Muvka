/**
 * 连贯性确认记忆（ack）闭环的集成验收（2026-10-09 设计 D-01/D-02）。
 *
 * 审计本身是重读路径，这里用 partial mock 把 `auditEpisodeContinuity` 换成可控夹具，
 * 其余全部走真实内存库：指纹用真实现计算、ack 落真实 `script_episodes` 列、准入读真实行。
 * 守护的契约：warn 档确认一次后同指纹免弹窗（requires_confirmation → ready）；
 * finding 变化使指纹失配、enforcement 变更使 ack 失配；blocked 分支确认与 ack 都绕不过；
 * off 档与 ack 无关；审计不可用时 ack 拒写。
 */
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
} from "@markartland/db";
import type {
  ContinuityAck,
  ContinuityAuditItem,
  ContinuityAuditResult,
  ContinuityEnforcement,
} from "@markartland/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** 当前审计夹具；每个用例自行设置，mock 把它原样返回。 */
const fixture = vi.hoisted(() => ({ audit: null as ContinuityAuditResult | null }));

vi.mock("@/lib/server/continuityAudit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/continuityAudit")>();
  return {
    ...actual,
    // 刻意不做真实审计回落：mock 内引用 actual 会把「夹具未设置」的语义变模糊，
    // 不可用场景改用合成 unavailable 夹具表达（见「审计不可用」用例）。
    auditEpisodeContinuity: vi.fn(() => {
      if (!fixture.audit) throw new Error("audit fixture not set");
      return fixture.audit;
    }),
  };
});

import { admitEpisodeContinuity } from "@/lib/server/continuityAdmission";
import { fingerprintContinuityAudit } from "@/lib/server/continuityAudit";
import {
  executeContinuityAutoRepair,
  planContinuityAutoRepair,
} from "@/lib/server/dataObjects/continuityAutoRepair";
import {
  getEpisodeContinuity,
  writeEpisodeContinuityAck,
} from "@/lib/server/dataObjects/continuityCommands";
import { createOperationContext } from "@/lib/server/dataObjects/contracts";

function auditItem(
  overrides: Partial<ContinuityAuditItem> & Pick<ContinuityAuditItem, "code" | "status">,
): ContinuityAuditItem {
  return {
    episodeId: "episode",
    determinism: "deterministic",
    reason: "fixture reason",
    remediation: "fixture remediation",
    ...overrides,
  };
}

function audit(items: ContinuityAuditItem[]): ContinuityAuditResult {
  return { episodeId: "episode", status: "warning", items };
}

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project", userId: "usr", name: "Main", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({ id: "episode", projectId: "project", episode: 1, createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function context(projectId = "project") {
  return createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: "test-op",
  });
}

/** 与夹具指纹对应的 ack 行内容；直接写库模拟「上次会话已确认」。 */
function seedAck(
  db: MarkArtLandDb,
  fingerprint: string,
  enforcement: ContinuityEnforcement = "warn",
) {
  db.update(scriptEpisodes)
    .set({
      continuityEnforcement: enforcement,
      continuityAck: { fingerprint, enforcement, confirmedAt: 1 },
    })
    .run();
}

describe("连贯性确认记忆闭环", () => {
  let db: MarkArtLandDb;
  beforeEach(() => {
    db = makeDb();
    db.update(scriptEpisodes).set({ continuityEnforcement: "warn" }).run();
    fixture.audit = audit([
      auditItem({
        code: "continuity_weather_unverifiable",
        status: "unverifiable",
        determinism: "unverifiable",
      }),
    ]);
  });

  it("指纹对 finding 集合稳定：顺序无关、文案无关、增减必变", () => {
    const base = audit([
      auditItem({ code: "continuity_stale", status: "warning", trackId: "t1" }),
      auditItem({ code: "continuity_missing_image", status: "blocked", shotId: "s1" }),
    ]);
    const reordered = audit([...base.items].reverse());
    expect(fingerprintContinuityAudit(base)).toBe(fingerprintContinuityAudit(reordered));
    const reworded = audit(base.items.map((item) => ({ ...item, reason: "reworded reason" })));
    expect(fingerprintContinuityAudit(base)).toBe(fingerprintContinuityAudit(reworded));
    const grown = audit([
      ...base.items,
      auditItem({ code: "ambiguous_identity", status: "blocked" }),
    ]);
    expect(fingerprintContinuityAudit(base)).not.toBe(fingerprintContinuityAudit(grown));
    // 生成进度类 finding（缺图被补、门证据还没跑）不参与指纹：确认记忆衡量风险属性，不是生成进度。
    const progressGone = audit(
      base.items.filter((item) => item.code !== "continuity_missing_image"),
    );
    expect(fingerprintContinuityAudit(base)).toBe(fingerprintContinuityAudit(progressGone));
  });

  it("生成进度翻转不触发重新确认；门证据 warn 才是真信号", () => {
    writeEpisodeContinuityAck(db, context(), {
      scriptEpisodeId: "episode",
      fingerprint: fingerprintContinuityAudit(fixture.audit!),
    });
    // 生成完成后的典型审计：缺图消失、新候选出现「门证据还没跑」的不可验证项——都是进度翻转。
    fixture.audit = audit([
      auditItem({
        code: "visual_gate_confirmation_required",
        status: "unverifiable",
        determinism: "unverifiable",
        shotId: "s1",
        object: { kind: "storyboard", id: "s1" },
      }),
      auditItem({
        code: "continuity_weather_unverifiable",
        status: "unverifiable",
        determinism: "unverifiable",
      }),
    ]);
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({ ok: true, value: { decision: "ready" } });
    // 评估器真的查出了问题（warn）才是新风险属性：重新要求确认。
    fixture.audit = audit([
      auditItem({
        code: "visual_gate_confirmation_required",
        status: "warning",
        determinism: "unverifiable",
        shotId: "s1",
        object: { kind: "storyboard", id: "s1" },
      }),
      auditItem({
        code: "continuity_weather_unverifiable",
        status: "unverifiable",
        determinism: "unverifiable",
      }),
    ]);
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({ ok: true, value: { decision: "requires_confirmation" } });
  });

  it("warn 档未确认时 requires_confirmation；确认记忆命中后同指纹免弹窗", () => {
    const denied = admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" });
    expect(denied).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation", errorCode: "continuity_confirmation_required" },
    });

    const written = writeEpisodeContinuityAck(db, context(), {
      scriptEpisodeId: "episode",
      fingerprint: fingerprintContinuityAudit(fixture.audit!),
    });
    expect(written).toMatchObject({ ok: true });
    const admitted = admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" });
    expect(admitted).toMatchObject({ ok: true, value: { decision: "ready", errorCode: null } });

    // 同指纹重复确认幂等：不产生第二次写入语义。
    expect(
      writeEpisodeContinuityAck(db, context(), {
        scriptEpisodeId: "episode",
        fingerprint: fingerprintContinuityAudit(fixture.audit!),
      }),
    ).toMatchObject({ ok: true, reused: true });
  });

  it("finding 变化使指纹失配，重新要求确认", () => {
    writeEpisodeContinuityAck(db, context(), {
      scriptEpisodeId: "episode",
      fingerprint: fingerprintContinuityAudit(fixture.audit!),
    });
    fixture.audit = audit([
      ...fixture.audit!.items,
      auditItem({
        code: "continuity_stale",
        status: "warning",
        trackId: "t1",
        determinism: "unverifiable",
      }),
    ]);
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation" },
    });
  });

  it("enforcement 变更使 ack 失配；off 档与 ack 无关直接放行", () => {
    const fingerprint = fingerprintContinuityAudit(fixture.audit!);
    seedAck(db, fingerprint);
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
    db.update(scriptEpisodes).set({ continuityEnforcement: "off" }).run();
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
    // 改回 warn 后 ack 里的 enforcement 也失配（ack 记录的是 off 时的档位）。
    seedAck(db, fingerprint, "off");
    db.update(scriptEpisodes).set({ continuityEnforcement: "warn" }).run();
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "requires_confirmation" },
    });
  });

  it("block_deterministic 的确定性阻断不被确认或 ack 绕过", () => {
    db.update(scriptEpisodes).set({ continuityEnforcement: "block_deterministic" }).run();
    fixture.audit = audit([
      auditItem({ code: "continuity_dangling_reference", status: "blocked" }),
      auditItem({
        code: "continuity_weather_unverifiable",
        status: "unverifiable",
        determinism: "unverifiable",
      }),
    ]);
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode", confirmed: true }),
    ).toMatchObject({ ok: true, value: { decision: "blocked", errorCode: "continuity_blocked" } });
    writeEpisodeContinuityAck(db, context(), {
      scriptEpisodeId: "episode",
      fingerprint: fingerprintContinuityAudit(fixture.audit!),
    });
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "blocked" },
    });
  });

  it("审计不可用时计划与执行都拒绝（不装作可修复）", () => {
    fixture.audit = {
      episodeId: "episode",
      status: "unavailable",
      items: [
        auditItem({
          code: "continuity_audit_unavailable",
          status: "unavailable",
          determinism: "unverifiable",
        }),
      ],
    };
    expect(
      planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: false,
      code: "continuity_unavailable",
    });
    expect(
      executeContinuityAutoRepair(db, context(), { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({ ok: false, code: "continuity_unavailable" });
  });

  it("自动修复执行免费项后按修复后状态写 ack", () => {
    // 执行后审计夹具切换成「修复后」的 finding 集合，模拟真实世界里修复消除了问题。
    const before = audit([
      auditItem({
        code: "continuity_stale",
        status: "warning",
        trackId: "t1",
        determinism: "unverifiable",
        object: { kind: "video_track", id: "t1" },
      }),
    ]);
    const after = audit([
      auditItem({
        code: "continuity_weather_unverifiable",
        status: "unverifiable",
        determinism: "unverifiable",
      }),
    ]);
    fixture.audit = before;
    const planned = planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" });
    expect(planned).toMatchObject({ ok: true });
    expect(planned.ok && planned.value.generationActions).toEqual([
      { kind: "video_track", id: "t1", sourceCode: "continuity_stale" },
    ]);
    expect(planned.ok && planned.value.freeActions).toEqual([]);

    fixture.audit = after;
    const executed = executeContinuityAutoRepair(db, context(), {
      projectId: "project",
      episodeId: "episode",
    });
    expect(executed).toMatchObject({ ok: true });
    if (executed.ok) {
      expect(executed.value.freeActionResults).toEqual([]);
      expect(executed.value.ack?.fingerprint).toBe(fingerprintContinuityAudit(after));
    }
    // 修复后的 ack 命中：同状态再提交生成不再要求确认。
    expect(
      admitEpisodeContinuity(db, { projectId: "project", episodeId: "episode" }),
    ).toMatchObject({
      ok: true,
      value: { decision: "ready" },
    });
  });

  it("连续性视图透出 ack；存量坏值按未确认处理", () => {
    writeEpisodeContinuityAck(db, context(), {
      scriptEpisodeId: "episode",
      fingerprint: fingerprintContinuityAudit(fixture.audit!),
    });
    const view = getEpisodeContinuity(db, context(), "episode");
    expect(view.ok && view.value.ack?.enforcement).toBe("warn");
    db.update(scriptEpisodes)
      .set({ continuityAck: { broken: true } as unknown as ContinuityAck })
      .run();
    const broken = getEpisodeContinuity(db, context(), "episode");
    expect(broken.ok && broken.value.ack).toBeNull();
  });
});
