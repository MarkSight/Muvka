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
  routeImageModelByReferenceCount,
  routeStoryboardImageModel,
  storyboardImagePromptDialect,
} from "./storyboardImageModelRouting";

const T2I = `comfyui::comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`;
const REF1 = `comfyui::comfyui-studio-image-ref1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1}`;
const REF2 = `comfyui::comfyui-studio-image-ref2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2}`;
// 分镜图走 compose 档位（TextEncodeQwenImage21，按提示词合成新场景）；ref 档位只做同一人物变体，
// 拿它出分镜图会把设定板原样贴进画面（2026-10-07 实验）。
const COMPOSE1 = `comfyui::comfyui-studio-image-compose1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1}`;
const COMPOSE2 = `comfyui::comfyui-studio-image-compose2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2}`;

describe("routeStoryboardImageModel 未显式指定模型", () => {
  it("0 个引用路由到 studio 文生图", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 0 }),
    ).toEqual({
      ok: true,
      model: T2I,
    });
  });
  it("1 个引用路由到单参考合成档位，不是 ref1", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 1 }),
    ).toEqual({
      ok: true,
      model: COMPOSE1,
    });
  });
  it("2 个引用路由到双参考合成档位，不是 ref2", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: T2I, refCount: 2 }),
    ).toEqual({
      ok: true,
      model: COMPOSE2,
    });
  });
  it("分镜图无论默认模型还是引用数，自动路由结果都不会是 ref 档位", () => {
    for (const refCount of [0, 1, 2]) {
      const route = routeStoryboardImageModel({
        requestedModel: null,
        defaultModel: REF1,
        refCount,
      });
      expect(route.ok && route.model).not.toMatch(/studio-image-ref/);
    }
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
      requestedModel: COMPOSE1,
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
      routeStoryboardImageModel({ requestedModel: COMPOSE2, defaultModel: T2I, refCount: 2 }),
    ).toEqual({
      ok: true,
      model: COMPOSE2,
    });
  });
  it("显式选 ref 档位的分镜图被拒绝：它只会复制 / 粘贴参考图", () => {
    for (const requestedModel of [REF1, REF2]) {
      expect(
        routeStoryboardImageModel({ requestedModel, defaultModel: T2I, refCount: 1 }),
      ).toMatchObject({ ok: false, code: "storyboard_ref_tier_not_allowed" });
    }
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
      defaultModel: COMPOSE2,
      refCount,
    });
    expect(route).toMatchObject({ ok: true, model: COMPOSE2 });
  });
});

describe("资产入口仍按参考数走 ref 档位（同一人物变体）", () => {
  it("默认用途是资产：1 张 → ref1，2 张 → ref2", () => {
    expect(
      routeImageModelByReferenceCount({ requestedModel: null, defaultModel: T2I, refCount: 1 }),
    ).toEqual({ ok: true, model: REF1 });
    expect(
      routeImageModelByReferenceCount({ requestedModel: null, defaultModel: T2I, refCount: 2 }),
    ).toEqual({ ok: true, model: REF2 });
  });
  it("资产入口显式选 ref 档位仍然放行", () => {
    expect(
      routeImageModelByReferenceCount({ requestedModel: REF1, defaultModel: T2I, refCount: 1 }),
    ).toEqual({ ok: true, model: REF1 });
  });
});

describe("storyboardImagePromptDialect", () => {
  it("t2i 与 compose 档位（含带工作流 id 的引用与裸名）用合成方言", () => {
    expect(storyboardImagePromptDialect(T2I)).toBe("qwen_compose");
    expect(storyboardImagePromptDialect(COMPOSE1)).toBe("qwen_compose");
    expect(storyboardImagePromptDialect(COMPOSE2)).toBe("qwen_compose");
    expect(storyboardImagePromptDialect("comfyui-studio-image-compose2")).toBe("qwen_compose");
    expect(
      storyboardImagePromptDialect(
        `comfyui-studio-image-compose1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1}`,
      ),
    ).toBe("qwen_compose");
  });
  it("ref 档位与其他 provider 保持旧标签方言", () => {
    expect(storyboardImagePromptDialect(REF1)).toBe("legacy");
    expect(storyboardImagePromptDialect(REF2)).toBe("legacy");
    expect(storyboardImagePromptDialect("openai::gpt-image-1")).toBe("legacy");
    expect(storyboardImagePromptDialect(null)).toBe("legacy");
  });
});

// 2026-10-09 族选档（docs/designs/2026-10-09-资产清单图片模型选择.md D-005）：资产清单工具条
// 选「模型族」时产出裸族 ref，服务端按用途档位梯落具体档后再冻结任务。
const FAMILY = "comfyui::comfyui-studio-image";

describe("routeImageModelByReferenceCount 显式族 ref", () => {
  it("资产用途：0 → t2i，1 → ref1，2 → ref2", () => {
    expect(
      routeImageModelByReferenceCount({ requestedModel: FAMILY, defaultModel: null, refCount: 0 }),
    ).toEqual({ ok: true, model: T2I });
    expect(
      routeImageModelByReferenceCount({ requestedModel: FAMILY, defaultModel: null, refCount: 1 }),
    ).toEqual({ ok: true, model: REF1 });
    expect(
      routeImageModelByReferenceCount({ requestedModel: FAMILY, defaultModel: null, refCount: 2 }),
    ).toEqual({ ok: true, model: REF2 });
  });
  it("分镜用途：0 → t2i，1 → compose1，2 → compose2", () => {
    expect(
      routeStoryboardImageModel({ requestedModel: FAMILY, defaultModel: null, refCount: 0 }),
    ).toEqual({ ok: true, model: T2I });
    expect(
      routeStoryboardImageModel({ requestedModel: FAMILY, defaultModel: null, refCount: 1 }),
    ).toEqual({ ok: true, model: COMPOSE1 });
    expect(
      routeStoryboardImageModel({ requestedModel: FAMILY, defaultModel: null, refCount: 2 }),
    ).toEqual({ ok: true, model: COMPOSE2 });
  });
  it("3 个引用拒绝并给出可读错误", () => {
    expect(
      routeImageModelByReferenceCount({ requestedModel: FAMILY, defaultModel: null, refCount: 3 }),
    ).toMatchObject({ ok: false, code: "too_many_references", referenceCount: 3 });
  });
  it("默认模型为族 ref 时同样按用途落档", () => {
    expect(
      routeImageModelByReferenceCount({ requestedModel: null, defaultModel: FAMILY, refCount: 1 }),
    ).toEqual({ ok: true, model: REF1 });
    expect(
      routeStoryboardImageModel({ requestedModel: null, defaultModel: FAMILY, refCount: 1 }),
    ).toEqual({ ok: true, model: COMPOSE1 });
  });
  it("裸名不带 provider 前缀也算族 ref", () => {
    expect(
      routeImageModelByReferenceCount({
        requestedModel: "comfyui-studio-image",
        defaultModel: null,
        refCount: 1,
      }),
    ).toEqual({ ok: true, model: REF1 });
  });
  it("族 ref 落档结果一定是具体档位，不会被当未知模型放行", () => {
    const route = routeImageModelByReferenceCount({
      requestedModel: FAMILY,
      defaultModel: null,
      refCount: 1,
    });
    expect(route.ok && route.model.startsWith("comfyui::comfyui-studio-image-")).toBe(true);
  });
});

describe("storyboardImagePromptDialect 族 ref", () => {
  it("族 ref 用合成方言（族只会落 t2i / compose 档）", () => {
    expect(storyboardImagePromptDialect(FAMILY)).toBe("qwen_compose");
    expect(storyboardImagePromptDialect("comfyui-studio-image")).toBe("qwen_compose");
  });
});
