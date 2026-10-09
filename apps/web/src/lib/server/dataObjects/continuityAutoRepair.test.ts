/**
 * 连贯性自动修复计划的分类验收（2026-10-09 设计 D-03）。
 *
 * 审计用 partial mock 换成可控 finding 夹具，其余走真实内存库（含真实绑定表）。
 * 守护的契约：绑定层悬空 → 免费删除（按 boundAssetId 反查绑定行，且能删干净）；
 * 关系层悬空 / 冲突绑定 / 身份歧义 / hash 缺索引一律转人工；缺图与 stale 按目标类型
 * 分流成生成派发清单；天气/时间/服装/伤势四条不可验证项不进计划；同类动作去重。
 */
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  episodeCharacterBindings,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
} from "@markartland/db";
import type { ContinuityAuditItem, ContinuityAuditResult } from "@markartland/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ audit: null as ContinuityAuditResult | null }));

vi.mock("@/lib/server/continuityAudit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/continuityAudit")>();
  return {
    ...actual,
    auditEpisodeContinuity: vi.fn(() => {
      if (!fixture.audit) throw new Error("audit fixture not set");
      return fixture.audit;
    }),
  };
});

import { fingerprintContinuityAudit } from "@/lib/server/continuityAudit";
import { executeContinuityAutoRepair, planContinuityAutoRepair } from "./continuityAutoRepair";
import { createOperationContext } from "./contracts";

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

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project", userId: "usr", name: "Main", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({ id: "episode", projectId: "project", episode: 1, createdAt: 1, updatedAt: 1 })
    .run();
  // 绑定表的 characterAssetId 有外键，先落两个角色资产。
  db.insert(assets)
    .values([
      {
        id: "hero",
        projectId: "project",
        type: "character",
        name: "Lin",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "companion",
        projectId: "project",
        type: "character",
        name: "Mo",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  return db;
}

describe("连贯性自动修复计划", () => {
  let db: MarkArtLandDb;
  beforeEach(() => {
    db = makeDb();
    fixture.audit = { episodeId: "episode", status: "blocked", items: [] };
  });

  it("绑定层悬空删除绑定，关系层悬空与冲突绑定转人工", () => {
    db.insert(episodeCharacterBindings)
      .values([
        {
          id: "ecb_1",
          projectId: "project",
          scriptEpisodeId: "episode",
          characterAssetId: "hero",
          boundAssetKind: "derived_asset",
          boundAssetId: "gone-derived",
        },
        {
          id: "ecb_2",
          projectId: "project",
          scriptEpisodeId: "episode",
          characterAssetId: "companion",
          boundAssetKind: "asset",
          boundAssetId: "companion",
        },
      ])
      .run();
    fixture.audit = {
      episodeId: "episode",
      status: "blocked",
      items: [
        // 绑定层悬空：无 shotId/trackId，目标图不存在 → 删绑定。
        auditItem({
          code: "continuity_dangling_reference",
          status: "blocked",
          object: { kind: "derived_asset", id: "gone-derived" },
        }),
        // 关系层悬空：带 shotId（来自 storyboardAssets 关联行）→ 无法用绑定命令修，转人工。
        auditItem({
          code: "continuity_dangling_reference",
          status: "blocked",
          shotId: "shot_1",
          object: { kind: "asset", id: "ghost-asset" },
        }),
        // 冲突绑定：无法替用户决定保留哪个目标 → 转人工。
        auditItem({
          code: "continuity_conflicting_binding",
          status: "blocked",
          object: { kind: "asset", id: "hero" },
        }),
      ],
    };
    const planned = planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" });
    expect(planned).toMatchObject({ ok: true });
    if (!planned.ok) return;
    expect(planned.value.freeActions).toEqual([
      {
        kind: "delete_binding",
        characterAssetId: "hero",
        sourceCode: "continuity_dangling_reference",
      },
    ]);
    expect(planned.value.generationActions).toEqual([]);
    expect(planned.value.manualItems.map((item) => item.code)).toEqual([
      "continuity_dangling_reference",
      "continuity_conflicting_binding",
    ]);
  });

  it("缺图 / stale / 前驱缺产物 / 缺媒体按目标类型分流成生成清单，同类去重", () => {
    fixture.audit = {
      episodeId: "episode",
      status: "blocked",
      items: [
        auditItem({
          code: "continuity_missing_image",
          status: "blocked",
          shotId: "shot_1",
          object: { kind: "storyboard", id: "shot_1" },
        }),
        auditItem({
          code: "continuity_missing_image",
          status: "blocked",
          object: { kind: "asset", id: "hero" },
        }),
        // 同一资产的第二条缺图：去重后仍只有一个动作。
        auditItem({
          code: "continuity_missing_image",
          status: "blocked",
          shotId: "shot_2",
          object: { kind: "asset", id: "hero" },
        }),
        auditItem({
          code: "continuity_stale",
          status: "warning",
          trackId: "track_1",
          determinism: "unverifiable",
          object: { kind: "video_track", id: "track_1" },
        }),
        auditItem({
          code: "continuity_predecessor_output_missing",
          status: "blocked",
          trackId: "track_2",
          object: { kind: "video_track", id: "track_1" },
        }),
        auditItem({
          code: "reference_unavailable",
          status: "blocked",
          details: { missing: "media", sourceKind: "derived_asset", sourceId: "costume-1" },
        }),
      ],
    };
    const planned = planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" });
    expect(planned).toMatchObject({ ok: true });
    if (!planned.ok) return;
    expect(planned.value.freeActions).toEqual([]);
    // 同一目标的多个 finding（stale 与前驱缺产物都指向 track_1）去重成一个派发动作。
    expect(planned.value.generationActions).toEqual([
      { kind: "storyboard", id: "shot_1", sourceCode: "continuity_missing_image" },
      { kind: "asset", id: "hero", sourceCode: "continuity_missing_image" },
      { kind: "video_track", id: "track_1", sourceCode: "continuity_stale" },
      { kind: "derived_asset", id: "costume-1", sourceCode: "reference_unavailable" },
    ]);
    expect(planned.value.manualItems).toEqual([]);
  });

  it("hash 缺索引、身份歧义与四条自由文本不可验证项分别转人工或不进计划", () => {
    fixture.audit = {
      episodeId: "episode",
      status: "unverifiable",
      items: [
        auditItem({
          code: "reference_unavailable",
          status: "blocked",
          details: { missing: "content_hash", sourceKind: "asset", sourceId: "hero" },
        }),
        auditItem({
          code: "ambiguous_identity",
          status: "blocked",
          object: { kind: "asset", id: "hero" },
        }),
        auditItem({
          code: "continuity_weather_unverifiable",
          status: "unverifiable",
          determinism: "unverifiable",
          object: { kind: "episode", id: "episode" },
        }),
        auditItem({
          code: "continuity_time_unverifiable",
          status: "unverifiable",
          determinism: "unverifiable",
          object: { kind: "episode", id: "episode" },
        }),
        auditItem({
          code: "continuity_clothing_unverifiable",
          status: "unverifiable",
          determinism: "unverifiable",
          object: { kind: "episode", id: "episode" },
        }),
        auditItem({
          code: "continuity_injury_unverifiable",
          status: "unverifiable",
          determinism: "unverifiable",
          object: { kind: "episode", id: "episode" },
        }),
      ],
    };
    const planned = planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" });
    expect(planned).toMatchObject({ ok: true });
    if (!planned.ok) return;
    expect(planned.value.generationActions).toEqual([]);
    expect(planned.value.freeActions).toEqual([]);
    // 只有真正需要人工的进来；四条不可验证项由确认记忆消化，不制造噪音。
    expect(planned.value.manualItems.map((item) => item.code)).toEqual([
      "reference_unavailable",
      "ambiguous_identity",
    ]);
  });

  it("执行删除悬空绑定并按修复后状态写 ack，失败逐条报告不中断", () => {
    db.insert(episodeCharacterBindings)
      .values({
        id: "ecb_1",
        projectId: "project",
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        boundAssetKind: "derived_asset",
        boundAssetId: "gone-derived",
      })
      .run();
    fixture.audit = {
      episodeId: "episode",
      status: "blocked",
      items: [
        auditItem({
          code: "continuity_dangling_reference",
          status: "blocked",
          object: { kind: "derived_asset", id: "gone-derived" },
        }),
      ],
    };
    const executed = executeContinuityAutoRepair(
      db,
      createOperationContext({
        projectId: "project",
        actor: "user",
        source: "api",
        operationId: "op",
      }),
      { projectId: "project", episodeId: "episode" },
    );
    expect(executed).toMatchObject({ ok: true });
    if (!executed.ok) return;
    expect(executed.value.failures).toEqual([]);
    expect(executed.value.freeActionResults).toEqual([
      { kind: "delete_binding", characterAssetId: "hero", reused: false },
    ]);
    expect(executed.value.ack?.fingerprint).toBe(fingerprintContinuityAudit(fixture.audit));
    // 免费动作真实落库：绑定行已删除。
    expect(db.select().from(episodeCharacterBindings).all()).toHaveLength(0);
    // 执行后再计划：finding 已消除，免费项为空。
    const replanned = planContinuityAutoRepair(db, { projectId: "project", episodeId: "episode" });
    expect(replanned.ok && replanned.value.freeActions).toEqual([]);
  });
});
