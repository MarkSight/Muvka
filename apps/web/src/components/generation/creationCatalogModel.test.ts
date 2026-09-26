import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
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
  it("groups the three local H3 workflows (t2v, i2v, ref2va) into ONE family", () => {
    const video = modelFamilies(catalog, "video");
    expect(video.map((family) => family.id)).toEqual(["minimax-h3-local"]);
    expect(video[0]?.entries).toHaveLength(3);
    expect(video[0]?.modes).toEqual(["text", "first", "reference"]);
  });

  it("hides image routes the recipe schema can never satisfy (first/last frame on images)", () => {
    const [family] = modelFamilies(catalog, "image");
    expect(family?.id).toBe("comfyui-image-local");
    expect(family?.modes).toEqual(["text"]);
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

  it("boots a legal image draft on the native 768P tier", () => {
    const recipe = withPromptText(recommendedRecipe(catalog, "image"), "角色设定");
    expect(recipe.modality === "image" && recipe.output.image).toMatchObject({
      aspect: "9:16",
      resolution: "768P",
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

  it("a second image moves to multi-reference on Ref2VA (no first+last locally)", () => {
    const first = addReferences(catalog, base, [image("mv_a")]);
    const next = addReferences(catalog, first, [image("mv_b")]);
    expect(next.mode).toBe("reference");
    expect(next.inputs.map((input) => input.role)).toEqual(["reference_image", "reference_image"]);
    expect(next.selection.policy === "pinned" && next.selection.modelName).toMatch(/ref2va/);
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
    const reference = applyMode(catalog, base, "reference");
    const again = applyFamily(catalog, reference, "minimax-h3-local");
    expect(again.mode).toBe("reference");
    expect(familyForRecipe(catalog, again)?.id).toBe("minimax-h3-local");
  });

  it("plans named frame slots and a capped reference pool from the route capability", () => {
    const firstCap = capabilityForRecipe(catalog, applyMode(catalog, base, "first"));
    expect(referenceSlotPlan(firstCap?.modes.find((m) => m.mode === "first") ?? null)).toEqual({
      frames: ["first_frame"],
      pool: { kinds: [], max: 0 },
    });
    const refCap = capabilityForRecipe(catalog, applyMode(catalog, base, "reference"));
    // `max: 9` 来自本地 Ref2VA profile 的 `reference_image` 上限（`productionProfiles.ts`），改 profile 要同步。
    expect(referenceSlotPlan(refCap?.modes.find((m) => m.mode === "reference") ?? null)).toEqual({
      frames: [],
      pool: { kinds: ["image"], max: 9 },
    });
  });
});
