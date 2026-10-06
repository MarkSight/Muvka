import { assets, mediaAssetVersions, storyboardAssets } from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";
import {
  countStoryboardImageReferences,
  routeStoryboardImageModel,
} from "./storyboardImageModelRouting";

const T2I = `comfyui::comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`;
const REF1 = `comfyui::comfyui-studio-image-ref1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1}`;
const REF2 = `comfyui::comfyui-studio-image-ref2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2}`;

describe("routeStoryboardImageModel 未显式指定模型", () => {
  it("0 个引用路由到 studio 文生图", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 0 }),
    ).toEqual({
      ok: true,
      model: T2I,
    });
  });
  it("1 个引用路由到单参考档位", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 1 }),
    ).toEqual({
      ok: true,
      model: REF1,
    });
  });
  it("2 个引用路由到双参考档位", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 2 }),
    ).toEqual({
      ok: true,
      model: REF2,
    });
  });
  it("3 个及以上引用拒绝并给出可读错误", () => {
    const result = routeStoryboardImageModel({
      requestedModel: null,
      defaultModel: T2I,
      refCount: 3,
    });
    expect(result).toMatchObject({ ok: false, code: "too_many_references" });
    if (!result.ok) expect(result.message).toContain("引用过多");
  });
  it("默认模型不是 studio 图片模型时不改写", () => {
    expect(
      routeStoryboardImageModel({
        requestedModel: null,
        defaultModel: "openai::gpt-image-1",
        refCount: 2,
      }),
    ).toEqual({ ok: true, model: "openai::gpt-image-1" });
  });
  it("没有默认模型时返回 model_not_configured", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: null, refCount: 0 }),
    ).toMatchObject({
      ok: false,
      code: "model_not_configured",
    });
  });
});

describe("routeStoryboardImageModel 显式指定模型", () => {
  it("参考位容量不匹配时报告所需张数与实际张数", () => {
    const result = routeStoryboardImageModel({
      requestedModel: REF1,
      defaultModel: T2I,
      refCount: 2,
    });
    expect(result).toMatchObject({ ok: false, code: "reference_count_mismatch" });
    if (!result.ok) expect(result.message).toBe("当前模型需要 1 张参考图，该镜头有 2 张");
  });
  it("文生图模型遇到带引用的镜头同样拒绝", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: T2I, defaultModel: T2I, refCount: 1 }),
    ).toMatchObject({
      ok: false,
      code: "reference_count_mismatch",
    });
  });
  it("容量匹配时原样放行", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: REF2, defaultModel: T2I, refCount: 2 }),
    ).toEqual({
      ok: true,
      model: REF2,
    });
  });
  it("非 studio 模型不校验容量", () => {
    expect(
      routeStoryboardImageModel({
        requestedModel: "openai::gpt-image-1",
        defaultModel: T2I,
        refCount: 5,
      }),
    ).toEqual({ ok: true, model: "openai::gpt-image-1" });
  });
});

describe("挂接超过 2 个资产的分镜", () => {
  it("只数前 2 个必需视觉参考，路由到 ref2 而不是 too_many_references", () => {
    const db = createVisualContinuityNovelFixture();
    db.insert(mediaAssetVersions)
      .values(
        Object.values(VISUAL_CONTINUITY_FIXTURE.images).map((dataRef, index) => ({
          id: `media-${index}`,
          ownerUserId: "usr_visual",
          dataRef,
          sha256: `sha256-${index}`,
          byteLength: 100 + index,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })),
      )
      .run();
    // 夹具里该镜已挂 场景 / 两个角色 / 道具；再补一个道具凑成 5 个挂接。
    db.insert(storyboardAssets)
      .values({
        id: "sba_extra_prop",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        storyboardId: "shot_ep1_01",
        assetId: "prop_red_lantern",
        assetKind: "asset",
        order: 4,
      })
      .run();
    expect(
      db
        .select()
        .from(storyboardAssets)
        .where(eq(storyboardAssets.storyboardId, "shot_ep1_01"))
        .all(),
    ).toHaveLength(5);
    expect(db.select().from(assets).all().length).toBeGreaterThan(4);

    const refCount = countStoryboardImageReferences(
      db,
      VISUAL_CONTINUITY_FIXTURE.projectId,
      "shot_ep1_01",
    );
    expect(refCount).toBe(2);
    const route = routeStoryboardImageModel({
      requestedModel: null,
      defaultModel: `comfyui::comfyui-studio-image-ref2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2}`,
      refCount,
    });
    expect(route).toMatchObject({ ok: true });
  });
});
