import { visibleCreationCatalog } from "@/lib/creationModelCatalog";
import { localCatalogFixture, seedreamCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { COMFYUI_LOCAL_GENERATION_PROFILES } from "@markartland/providers";
import { type GenerationRecipe, validateGenerationRecipeCapability } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  addReferences,
  applyFamily,
  applyMode,
  capabilityForRecipe,
  familyForRecipe,
  modelFamilies,
  recommendedRecipe,
  reconcileAfterRemoval,
  reconcileWithCatalog,
  referenceSlotPlan,
  remapInputsForMode,
  switchModality,
} from "./creationCatalogModel";
import { removeReferenceInputs, withPromptText, withRecipeInputs } from "./creationComposerModel";

/* 2026-09-24 生成卡重设计：目录驱动的默认值、路线推进与模型固定（真实本地注册表）。 */

const catalog = localCatalogFixture();
const image = (id: string) => ({ id, mediaType: "image/png" });

/**
 * 草稿在它 pin 住的 profile 上是否合法——提交时解析的就是这个 profile，所以这里比对的是同一条路径。
 */
function legalOnPinned(recipe: GenerationRecipe): boolean {
  if (recipe.selection.policy !== "pinned") return false;
  const { providerId, modelName } = recipe.selection;
  const profile = COMFYUI_LOCAL_GENERATION_PROFILES.find(
    (entry) => entry.providerId === providerId && entry.modelName === modelName,
  );
  if (!profile) return false;
  return validateGenerationRecipeCapability({ recipe, profile }).length === 0;
}

describe("model families", () => {
  it("groups the 4 studio H3 video workflows into ONE family (20261006 Config A 视频档下线)", () => {
    const video = modelFamilies(catalog, "video");
    expect(video.map((family) => family.id)).toEqual(["minimax-h3-local"]);
    // 20261006: the three Config A video workflows need the `MiniMaxH3HybridLoader`
    // custom node, which left every 8191 gateway backend — they are legacy now, so
    // only the four studio workflows remain. The studio set has no multi-reference
    // workflow, hence no `reference` mode (identity locking goes through a
    // reference image used as the i2v first frame).
    expect(video[0]?.entries).toHaveLength(4);
    expect(video[0]?.modes).toEqual(["text", "first", "first_last"]);
  });

  it("hides frame routes on images and keeps the studio image family (20261006 legacy 图片档下线)", () => {
    const [family] = modelFamilies(catalog, "image");
    // 20261006: the Config A t2i workflow's H3 nodes are gone from the gateway's
    // image backend, so its profile left COMFYUI_LOCAL_GENERATION_PROFILES —
    // Qwen-Image studio is the only local image family the composer offers.
    expect(family?.id).toBe("qwen-image-studio");
    expect(family?.modes).toEqual(["text", "reference"]);
  });

  it("shows no per-tier notes under the image family's K ladder (20261005 反馈)", () => {
    // 三个档位全是同一条「768P 生成 + 超分」，读起来是实现细节噪音——档位下不显示说明。
    const [family] = modelFamilies(catalog, "image");
    expect(family?.tierNotes).toEqual({});
  });
});

describe("recommended defaults", () => {
  it("boots a legal, pinned 9:16 × 768P × 5 s native-audio video draft", () => {
    const recipe = withPromptText(recommendedRecipe(catalog, "video"), "雨夜街角");
    expect(recipe.modality === "video" && recipe.output.video).toMatchObject({
      aspect: "9:16",
      resolution: "768P",
      durationSec: 5,
      audioIntent: "native",
    });
    expect(legalOnPinned(recipe)).toBe(true);
  });

  it("boots a legal image draft on the 高清 2K tier (即梦 K ladder default)", () => {
    const recipe = withPromptText(recommendedRecipe(catalog, "image"), "角色设定");
    expect(recipe.modality === "image" && recipe.output.image).toMatchObject({
      aspect: "9:16",
      resolution: "2K",
    });
    expect(legalOnPinned(recipe)).toBe(true);
  });

  it("keeps the prompt when switching modality", () => {
    const video = withPromptText(recommendedRecipe(catalog, "video"), "海边日落");
    const switched = switchModality(catalog, video, "image");
    expect(switched.modality).toBe("image");
    expect(switched.prompt.text).toBe("海边日落");
  });
});

describe("routes and references", () => {
  const base = withPromptText(recommendedRecipe(catalog, "video"), "少女回眸");

  it("one image on the text route advances to first frame on the I2V workflow", () => {
    const next = addReferences(catalog, base, [image("mv_a")]);
    expect(next.mode).toBe("first");
    expect(next.inputs.map((input) => input.role)).toEqual(["first_frame"]);
    expect(next.selection.policy === "pinned" && next.selection.modelName).toMatch(/i2v/);
    expect(legalOnPinned(next)).toBe(true);
  });

  it("a second image moves to first+last on the studio FL2V workflow (20261005 studio 切换)", () => {
    const first = addReferences(catalog, base, [image("mv_a")]);
    const next = addReferences(catalog, first, [image("mv_b")]);
    expect(next.mode).toBe("first_last");
    expect(next.inputs.map((input) => input.role)).toEqual(["first_frame", "last_frame"]);
    expect(next.selection.policy === "pinned" && next.selection.modelName).toMatch(/fl2v/);
    expect(legalOnPinned(next)).toBe(true);
  });

  it("an explicit frame slot replaces its occupant instead of stacking", () => {
    const first = addReferences(catalog, base, [image("mv_a")]);
    const replaced = addReferences(catalog, first, [image("mv_b")], "first_frame");
    expect(replaced.inputs.map((input) => input.mediaVersionId)).toEqual(["mv_b"]);
    expect(replaced.mode).toBe("first");
  });

  it("emptying the references falls back to the text route", () => {
    const first = addReferences(catalog, base, [image("mv_a")]);
    const emptied = withRecipeInputs(
      first,
      removeReferenceInputs(first.inputs, [`${first.inputs[0]?.mediaVersionId}:first_frame`]),
    );
    const next = reconcileAfterRemoval(catalog, emptied);
    expect(next.mode).toBe("text");
    expect(legalOnPinned(next)).toBe(true);
  });

  it("route switches remap roles but never drop inputs (D-009)", () => {
    const two = addReferences(catalog, addReferences(catalog, base, [image("mv_a")]), [
      image("mv_b"),
    ]);
    const first = applyMode(catalog, two, "first");
    expect(first.inputs).toHaveLength(2);
    expect(first.inputs.map((input) => input.role)).toEqual(["first_frame", "reference_image"]);
    expect(remapInputsForMode(first.inputs, "reference").map((input) => input.role)).toEqual([
      "reference_image",
      "reference_image",
    ]);
  });

  it("picking a family re-pins and keeps the route when it can", () => {
    // 一张首帧图落在 first 路线；重选同一族后路线与钉住的 profile 都保持。
    const first = applyMode(catalog, addReferences(catalog, base, [image("mv_a")]), "first");
    const again = applyFamily(catalog, first, "minimax-h3-local");
    expect(again.mode).toBe("first");
    expect(familyForRecipe(catalog, again)?.id).toBe("minimax-h3-local");
    // 20261006: studio 视频族没有多参考工作流（Config A Ref2VA 依赖已从网关移除的
    // `MiniMaxH3HybridLoader` 节点），reference 不再是这一族的能力——重选族时回落到
    // 它支持的第一条路线（text），而不是留在一个族里没有 profile 服务的模式上。
    const reference = applyMode(catalog, base, "reference");
    const settled = applyFamily(catalog, reference, "minimax-h3-local");
    expect(settled.mode).toBe("text");
    expect(familyForRecipe(catalog, settled)?.id).toBe("minimax-h3-local");
  });

  it("plans named frame slots and a capped reference pool from the route capability", () => {
    const firstCap = capabilityForRecipe(catalog, applyMode(catalog, base, "first"));
    expect(referenceSlotPlan(firstCap?.modes.find((m) => m.mode === "first") ?? null)).toEqual({
      frames: ["first_frame"],
      pool: { kinds: [], max: 0 },
    });
    // 20261006: 本地视频族只剩 studio 图，没有多参考位——reference 路线的参考池为空
    // （曾经的 `max: 9` 来自已下线的 Config A Ref2VA）。锁身份改走「Qwen-Image 参考图 →
    // studio i2v 首帧」，见 packages/providers/comfy-workflows/README.md。
    const refCap = capabilityForRecipe(catalog, applyMode(catalog, base, "reference"));
    expect(referenceSlotPlan(refCap?.modes.find((m) => m.mode === "reference") ?? null)).toEqual({
      frames: [],
      pool: { kinds: [], max: 0 },
    });
  });
});

/*
 * 20260926 可见性规则: the shell hands the composer only the enabled
 * connections (`visibleCreationCatalog`), so a draft pinned to a family the
 * user has since disabled must re-pin onto an enabled one — keeping the
 * prompt — instead of targeting a model the dropdown no longer offers.
 */
describe("enabled-only visibility (已停用的模型不再被 pin)", () => {
  it("reconcile re-pins a draft pinned to a disabled family onto the enabled one", () => {
    // The draft was created while ComfyUI was enabled…
    const stored = withPromptText(recommendedRecipe(localCatalogFixture(), "image"), "角色设定");
    if (stored.selection.policy !== "pinned") throw new Error("expected a pinned draft");
    expect(stored.selection.providerId).toBe("comfyui");
    // …then ComfyUI was disabled and Seedream enabled: the shell passes only
    // the visible (enabled) entries to the composer.
    const visible = visibleCreationCatalog([
      ...localCatalogFixture("unavailable"),
      ...seedreamCatalogFixture(),
    ]);
    const reconciled = reconcileWithCatalog(visible, stored);
    if (reconciled.selection.policy !== "pinned") throw new Error("expected a re-pinned draft");
    expect(reconciled.selection.providerId).toBe("doubao-seedream");
    expect(reconciled.prompt.text).toBe("角色设定");
  });

  it("an empty visible catalog leaves the draft untouched (loading/zero-enabled guard)", () => {
    const stored = withPromptText(recommendedRecipe(localCatalogFixture(), "image"), "角色设定");
    // The shell never calls reconcile with an empty list in the zero-enabled
    // case (fresh drafts fall back to the unpinned initial recipe); the guard
    // exists for the still-loading transient and must not unpin mid-load.
    const reconciled = reconcileWithCatalog([], stored);
    expect(reconciled).toBe(stored);
  });
});

describe("cross-modality pin healing (regression: 跨模态切模态生成无响应，2026-10-07)", () => {
  it("reconcile re-pins an image draft whose pin names a video profile onto the image family", () => {
    // 存量脏草稿：视频会话钉视频档后切到图片（旧版 switchModality 保留 pin），
    // fixlog docs/fixlog/2026-10-07-跨模态切模态生成无响应.md。目录对账必须把它 heal 回
    // 图片族——模型触发器兜底显示的正是这个族，钉选不能与显示各说各话。
    const stored: GenerationRecipe = {
      modality: "image",
      mode: "text",
      prompt: { text: "一只黑色的猫咪" },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: {
        policy: "pinned",
        providerId: "comfyui",
        modelName: "comfyui-minimax-h3-studio-t2v:cwf_e50510508dc7e55e",
      },
      output: { image: { count: 1, aspect: "1:1", resolution: "2K", format: "png" } },
    };
    const reconciled = reconcileWithCatalog(localCatalogFixture(), stored);
    expect(reconciled.modality).toBe("image");
    const { selection } = reconciled;
    if (selection.policy !== "pinned") throw new Error("expected a pinned draft");
    // 重钉到图片族服务 text 模式的档（studio t2i），不是视频档。
    const imageEntries = COMFYUI_LOCAL_GENERATION_PROFILES.filter(
      (profile) => profile.modality === "image",
    );
    expect(
      imageEntries.some(
        (profile) =>
          profile.providerId === selection.providerId && profile.modelName === selection.modelName,
      ),
    ).toBe(true);
    expect(reconciled.prompt.text).toBe("一只黑色的猫咪");
  });
});
