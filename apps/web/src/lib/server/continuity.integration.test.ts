/**
 * 分镜与视频轨连续性 domain 的集成回归：素材解析、绑定命令、审计 code 与 API 投影。
 *
 * 跨层：`continuityResolver` 与 `continuityAudit` → `dataObjects/continuityCommands` →
 * `episodes/[episodeId]/continuity` 及其 `audit` 路由 → 真实 sqlite（跑真实迁移）。
 * 真实依赖：真实表结构；fixture 造两个项目（含跨项目对照）与带 legacy 形状的镜头数据。
 * 替身：路由部分 mock `@/lib/server/context` 与 `@/lib/server/guard`，用来注入内存库并让项目
 * 校验直接通过，这样不启动 Next 服务也能覆盖 400/404/409 响应分支。
 * 取舍：解析与命令两条路径不打桩，只有上下文与鉴权被替换，避免把域逻辑测成 mock 行为。
 */
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  derivedAssets,
  episodeCharacterBindings,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it, vi } from "vitest";
import { auditEpisodeContinuity } from "./continuityAudit";
import {
  resolveStoryboardContinuityMaterial,
  resolveVideoTrackContinuityMaterial,
} from "./continuityResolver";
import {
  deleteEpisodeCharacterBinding,
  getEpisodeContinuity,
  updateEpisodeContinuity,
  upsertEpisodeCharacterBinding,
} from "./dataObjects/continuityCommands";
import { compileImageGenerationIntent } from "./promptInjectionPolicy";

const routeState = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: routeState.db }) }));
vi.mock("@/lib/server/guard", () => ({ requireProject: async () => true }));

import { GET as getContinuityAudit } from "@/app/api/projects/[projectId]/episodes/[episodeId]/continuity/audit/route";
import {
  DELETE as deleteContinuity,
  GET as getContinuity,
  PATCH as patchContinuity,
  POST as postContinuity,
} from "@/app/api/projects/[projectId]/episodes/[episodeId]/continuity/route";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

/**
 * 两个项目、两个角色资产与两个派生资产；`ep_1` 用 `manual` 策略 + `off` 强制级别，
 * 保证默认不阻断生成。时间戳固定为 1。
 */
function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "Main", createdAt: 1, updatedAt: 1 },
      { id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(scriptEpisodes)
    .values([
      {
        id: "ep_1",
        projectId: "prj_1",
        episode: 1,
        name: "Episode 1",
        continuityPolicy: "manual",
        continuityEnforcement: "off",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ep_2",
        projectId: "prj_2",
        episode: 1,
        name: "Other episode",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "char_a",
        projectId: "prj_1",
        type: "character",
        name: "A",
        generatedImagePath: "/base-a.png",
        sheetConfirmedImagePath: "/base-a.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "char_b",
        projectId: "prj_1",
        type: "character",
        name: "B",
        generatedImagePath: "/base-b.png",
        sheetConfirmedImagePath: "/base-b.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "foreign_char",
        projectId: "prj_2",
        type: "character",
        name: "Foreign",
        generatedImagePath: "/foreign.png",
        sheetConfirmedImagePath: "/foreign.png",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(derivedAssets)
    .values([
      {
        id: "drv_bound",
        projectId: "prj_1",
        baseAssetId: "char_a",
        kind: "costume",
        name: "A bound",
        generatedImagePath: "/bound-a.png",
        generationState: "succeeded",
        createdAt: 1,
      },
      {
        id: "drv_explicit",
        projectId: "prj_1",
        baseAssetId: "char_a",
        kind: "costume",
        name: "A explicit",
        generatedImagePath: "/explicit-a.png",
        generationState: "succeeded",
        createdAt: 1,
      },
    ])
    .run();
  return db;
}

/** 命令上下文；`operationId` 里带上 `expectedVersion`，让乐观锁用例的 operation 互不混淆。 */
function operation(projectId = "prj_1", expectedVersion?: number) {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `op-${projectId}-${expectedVersion ?? "none"}`,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  };
}

/** 构造带 JSON 体的请求；URL 固定，路由只用 method 与 body。 */
function jsonRequest(method: string, body: unknown): Request {
  return new Request("http://local.test/continuity", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Next 动态路由参数；默认打 `prj_1`/`ep_1`，跨项目用例改项目 id。 */
function params(projectId = "prj_1", episodeId = "ep_1") {
  return { params: Promise.resolve({ projectId, episodeId }) };
}

describe("分镜视频连贯性 domain 集中验证", () => {
  it("regression: 三镜头按显式派生 > episode binding > base 解析，且只注入实际出场角色（2026-08-13）", () => {
    const db = makeDb();
    db.insert(episodeCharacterBindings)
      .values([
        {
          id: "bind_a",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          characterAssetId: "char_a",
          boundAssetKind: "derived_asset",
          boundAssetId: "drv_bound",
        },
        {
          id: "bind_b",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          characterAssetId: "char_b",
          boundAssetKind: "asset",
          boundAssetId: "char_b",
        },
      ])
      .run();
    db.insert(storyboards)
      .values([
        {
          id: "shot_1",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          order: 1,
          visualPrompt: "A enters",
          imagePath: "/shot-1.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "shot_2",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          order: 2,
          visualPrompt: "A changes",
          imagePath: "/shot-2.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "shot_3",
          projectId: "prj_1",
          scriptEpisodeId: null,
          order: 3,
          visualPrompt: "legacy A",
          relatedAssetIds: ["char_a"],
          imagePath: "/shot-3.png",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(storyboardAssets)
      .values([
        {
          id: "sba_1",
          projectId: "prj_1",
          storyboardId: "shot_1",
          assetId: "char_a",
          assetKind: "asset",
          order: 0,
        },
        {
          id: "sba_2",
          projectId: "prj_1",
          storyboardId: "shot_2",
          assetId: "drv_explicit",
          assetKind: "derived_asset",
          order: 0,
        },
      ])
      .run();

    expect(
      resolveStoryboardContinuityMaterial(db, { projectId: "prj_1", storyboardId: "shot_1" }),
    ).toEqual([{ role: "identity_ref", value: "/bound-a.png", label: "A bound" }]);
    expect(
      resolveStoryboardContinuityMaterial(db, { projectId: "prj_1", storyboardId: "shot_2" }),
    ).toEqual([{ role: "identity_ref", value: "/explicit-a.png", label: "A explicit" }]);
    expect(
      resolveStoryboardContinuityMaterial(db, { projectId: "prj_1", storyboardId: "shot_3" }),
    ).toEqual([{ role: "identity_ref", value: "/base-a.png", label: "A" }]);
    const intent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "shot_1",
    });
    expect(intent.material).toEqual([
      { role: "identity_ref", value: "/bound-a.png", label: "A bound" },
    ]);
    expect(intent.material.some((item) => item.value === "/base-b.png")).toBe(false);
  });

  it("保留标准关系 role，并仅在标准关系缺席时使用 legacy fallback", () => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "shot_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        order: 1,
        imagePath: "/shot.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values([
        {
          id: "track_normalized",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          order: 1,
          storyboardImagePath: "/legacy-first-ignored.png",
          lastFrameImagePath: "/legacy-last-ignored.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "track_legacy",
          projectId: "prj_1",
          scriptEpisodeId: "ep_1",
          order: 2,
          referenceAssetIds: ["char_a"],
          storyboardImagePath: "/legacy-first.png",
          lastFrameImagePath: "/legacy-last.png",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: "vts_1",
        projectId: "prj_1",
        videoTrackId: "track_normalized",
        storyboardId: "shot_1",
        order: 0,
      })
      .run();
    db.insert(videoTrackReferences)
      .values([
        {
          id: "vtr_1",
          projectId: "prj_1",
          videoTrackId: "track_normalized",
          sourceKind: "storyboard_image",
          sourceId: "shot_1",
          role: "first_frame",
          order: 0,
        },
        {
          id: "vtr_2",
          projectId: "prj_1",
          videoTrackId: "track_normalized",
          sourceKind: "derived_asset",
          sourceId: "drv_explicit",
          role: "last_frame",
          order: 1,
        },
      ])
      .run();

    expect(
      resolveVideoTrackContinuityMaterial(db, {
        projectId: "prj_1",
        videoTrackId: "track_normalized",
      }),
    ).toEqual([
      { role: "first_frame", value: "/shot.png" },
      { role: "last_frame", value: "/explicit-a.png", label: "A explicit" },
    ]);
    expect(
      resolveVideoTrackContinuityMaterial(db, { projectId: "prj_1", videoTrackId: "track_legacy" }),
    ).toEqual([
      { role: "identity_ref", value: "/base-a.png", label: "A" },
      { role: "first_frame", value: "/legacy-first.png" },
      { role: "last_frame", value: "/legacy-last.png" },
    ]);
  });

  it("命令保持项目隔离、幂等写和乐观并发版本", () => {
    const db = makeDb();
    const binding = {
      scriptEpisodeId: "ep_1",
      characterAssetId: "char_a",
      boundAssetKind: "derived_asset" as const,
      boundAssetId: "drv_bound",
    };
    const created = upsertEpisodeCharacterBinding(db, operation(), binding);
    expect(created).toMatchObject({ ok: true, value: { boundAssetId: "drv_bound" } });
    expect("reused" in created).toBe(false);
    expect(upsertEpisodeCharacterBinding(db, operation(), binding)).toMatchObject({
      ok: true,
      reused: true,
    });
    expect(getEpisodeContinuity(db, operation("prj_2"), "ep_1")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(upsertEpisodeCharacterBinding(db, operation("prj_2"), binding)).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });

    expect(
      updateEpisodeContinuity(db, operation("prj_1", 0), {
        scriptEpisodeId: "ep_1",
        enforcement: "warn",
      }),
    ).toMatchObject({ ok: true, version: 1 });
    expect(
      updateEpisodeContinuity(db, operation("prj_1", 1), {
        scriptEpisodeId: "ep_1",
        enforcement: "warn",
      }),
    ).toMatchObject({ ok: true, version: 1, reused: true });
    expect(
      updateEpisodeContinuity(db, operation("prj_1", 0), {
        scriptEpisodeId: "ep_1",
        policy: "none",
      }),
    ).toMatchObject({ ok: false, code: "version_conflict", retryable: true });
    expect(
      deleteEpisodeCharacterBinding(db, operation(), {
        scriptEpisodeId: "ep_1",
        characterAssetId: "char_a",
      }),
    ).toMatchObject({ ok: true, value: { count: 1 } });
    expect(
      deleteEpisodeCharacterBinding(db, operation(), {
        scriptEpisodeId: "ep_1",
        characterAssetId: "char_a",
      }),
    ).toMatchObject({ ok: true, value: { count: 0 }, reused: true });
  });

  it("审计返回稳定 deterministic codes，并将自由文本与不可用状态区别于通过", () => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "shot_bad",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        order: 1,
        visualPrompt: "rainy night, torn coat",
        imagePath: null,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_dangling",
        projectId: "prj_1",
        storyboardId: "shot_bad",
        assetId: "missing",
        assetKind: "asset",
        order: 0,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "track_bad",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_bad",
        projectId: "prj_1",
        videoTrackId: "track_bad",
        sourceKind: "asset",
        sourceId: "char_a",
        role: "voice_text",
        order: 0,
      })
      .run();

    const first = auditEpisodeContinuity(db, { projectId: "prj_1", episodeId: "ep_1" });
    const second = auditEpisodeContinuity(db, { projectId: "prj_1", episodeId: "ep_1" });
    expect(first).toEqual(second);
    expect(first.status).toBe("blocked");
    expect(first.items.map((item) => item.code)).toEqual([
      "continuity_missing_image",
      "continuity_dangling_reference",
      "continuity_role_incompatible",
      // 同一套旧 fixture 上的视觉闭环检查（T-E05-F05-032）：镜头没有结构化连续性状态，
      // join 与轨道引用指向必需素材却拿不到可读哈希。这里没有一项是 pass，每条发现都带确定性标记。
      "unverifiable_legacy",
      "reference_unavailable",
      "reference_unavailable",
      "continuity_weather_unverifiable",
      "continuity_time_unverifiable",
      "continuity_clothing_unverifiable",
      "continuity_injury_unverifiable",
    ]);
    for (const item of first.items) {
      expect(["deterministic", "unverifiable"]).toContain(item.determinism);
    }
    expect(first.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "reference_unavailable",
          status: "blocked",
          determinism: "deterministic",
        }),
        expect.objectContaining({
          code: "unverifiable_legacy",
          status: "unverifiable",
          determinism: "unverifiable",
        }),
      ]),
    );
    expect(auditEpisodeContinuity(db, { projectId: "", episodeId: "ep_1" })).toMatchObject({
      status: "unavailable",
      items: [{ code: "continuity_audit_unavailable", status: "unavailable" }],
    });
    expect(auditEpisodeContinuity(db, { projectId: "prj_1", episodeId: "missing" })).toMatchObject({
      status: "unavailable",
      items: [{ code: "continuity_audit_unavailable" }],
    });
  });

  it("API 拒绝非法/跨项目输入，并投影幂等、版本冲突与审计结果", async () => {
    const db = makeDb();
    routeState.db = db;
    expect(
      (await patchContinuity(jsonRequest("PATCH", { enforcement: "warn" }), params())).status,
    ).toBe(400);
    expect(
      (await getContinuity(new Request("http://local.test"), params("prj_2", "ep_1"))).status,
    ).toBe(404);

    const patched = await patchContinuity(
      jsonRequest("PATCH", { enforcement: "warn", expectedVersion: 0 }),
      params(),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      continuity: { enforcement: "warn", version: 1 },
      version: 1,
    });
    expect(
      (
        await patchContinuity(
          jsonRequest("PATCH", { policy: "none", expectedVersion: 0 }),
          params(),
        )
      ).status,
    ).toBe(409);

    const body = {
      characterAssetId: "char_a",
      boundAssetKind: "derived_asset",
      boundAssetId: "drv_bound",
    };
    const createdBinding = await (await postContinuity(jsonRequest("POST", body), params())).json();
    expect(createdBinding).toMatchObject({ binding: { boundAssetId: "drv_bound" } });
    expect("reused" in createdBinding).toBe(false);
    expect(await (await postContinuity(jsonRequest("POST", body), params())).json()).toMatchObject({
      reused: true,
    });
    expect(
      await (
        await deleteContinuity(jsonRequest("DELETE", { characterAssetId: "char_a" }), params())
      ).json(),
    ).toMatchObject({ count: 1 });
    expect(
      await (
        await deleteContinuity(jsonRequest("DELETE", { characterAssetId: "char_a" }), params())
      ).json(),
    ).toMatchObject({ count: 0, reused: true });
    const auditResponse = await getContinuityAudit(new Request("http://local.test"), params());
    expect(auditResponse.status).toBe(200);
    expect(await auditResponse.json()).toMatchObject({
      audit: { episodeId: "ep_1", status: "pass", items: [] },
    });
  });
});
