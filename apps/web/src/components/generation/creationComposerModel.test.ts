/**
 * 生成卡模型层的纯函数契约：能力校验、结构问题、音频三态、引用排序与确认移除、选项排序与摘要、冲突→chip 映射。
 *
 * fixture：`VIDEO_PROJECTION` / `IMAGE_PROJECTION` 是最小的能力投影样本；选项顺序的期望值来自
 * `docs/design-rules/DESIGN.md` §7.1 的目录顺序（画幅、分辨率档、时长 chip），能力投影与配方的
 * D-009/D-016/D-017 出处见 `docs/designs/2026-09-11-首页会话式生成与项目选择.md`。
 */
import { visibleCreationCatalog } from "@/lib/creationModelCatalog";
import { localCatalogFixture, seedreamCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import type {
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  FALLBACK_CREATION_IMAGE_RESOLUTION_OPTIONS,
  FALLBACK_CREATION_RESOLUTION_OPTIONS,
  type UiCapabilityProjection,
  type UiModeCapability,
  VALIDATION_DEBOUNCE_MS,
  aspectOptionsFor,
  audioControlState,
  buildGenerationSummary,
  capabilityProjectionToValidationProfile,
  composerModelFamilyFallbackLabel,
  composerModelFamilyLabel,
  composerSpecTriggerLabel,
  conflictFieldKeys,
  conflictedReferenceKeys,
  countChoicesFor,
  draftFamilyOptions,
  draftIssues,
  durationOptionsFor,
  initialGenerationRecipe,
  isPristineDraft,
  isValidationDebounceElapsed,
  localCapabilityConflicts,
  mergeComposerConflicts,
  moveReferenceInput,
  newGenerationRequestId,
  optionsWithCurrent,
  ratioIconBoxSize,
  removeReferenceInputs,
  resolutionOptionsFor,
  resolutionTierQuality,
  retargetRecipeModality,
  selectedDraftFamily,
  suggestedRecipeFix,
  videoResolutionChoices,
  videoResolutionLabel,
  visibleComposerConflicts,
  visibleDraftIssues,
} from "./creationComposerModel";

describe("VIDEO-RES-001", () => {
  // 对应 docs/fixlog/2026-10-07-video-resolution-fixed.md；同档别名不能变成额外按钮。
  it("regression: 标准视频档优先原生别名且不显示额外档（2026-10-07）", () => {
    const mode: UiModeCapability = {
      ...VIDEO_PROJECTION.modes[0]!,
      resolutionDurations: ["2K", "768P", "1080p", "720p", "480P", "4K"].map((resolution) => ({
        resolution,
        durationsSec: [5],
      })),
    };
    expect(videoResolutionChoices(mode)).toEqual([
      { label: "480P", resolution: "480P" },
      { label: "720P", resolution: "720p" },
      { label: "1080P", resolution: "1080p" },
    ]);
    expect(["480P", "768P", "2k", "4K", "", "512P"].map(videoResolutionLabel)).toEqual([
      "480P",
      "720P",
      "1080P",
      null,
      null,
      null,
    ]);
    expect(
      videoResolutionChoices({ ...mode, resolutionDurations: [] }).every(
        (tier) => tier.resolution === null,
      ),
    ).toBe(true);
  });
});

/* D-009/D-016/D-017：本地能力校验、结构问题、音频三态、引用排序/确认移除、防抖与摘要。 */

type VideoRecipe = Extract<GenerationRecipe, { modality: "video" }>;
type ImageRecipe = Extract<GenerationRecipe, { modality: "image" }>;

/** 收窄联合类型，让用例能安全读到视频输出块。 */
function videoOutputOf(recipe: GenerationRecipe) {
  if (recipe.modality !== "video") throw new Error("expected a video recipe");
  return recipe.output.video;
}

/** 收窄联合类型，让用例能安全读到图片输出块。 */
function imageOutputOf(recipe: GenerationRecipe) {
  if (recipe.modality !== "image") throw new Error("expected an image recipe");
  return recipe.output.image;
}

const VIDEO_PROJECTION: UiCapabilityProjection = {
  profileRef: "prov_video:ModelV:1",
  providerId: "prov_video",
  modelName: "ModelV",
  modality: "video",
  modes: [
    {
      mode: "text",
      inputRoles: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: ["16:9"] },
      resolutionDurations: [
        { resolution: "768p", durationsSec: [4, 6, 8] },
        { resolution: "1080p", durationsSec: [6] },
      ],
      audioOutput: "always",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "reference",
      inputRoles: [
        { role: "reference_image", min: 0, max: 3 },
        { role: "reference_video", min: 0, max: 1 },
      ],
      maxMixedInputs: 4,
      aspect: { kind: "adaptive_or_fixed", values: ["16:9"] },
      resolutionDurations: [{ resolution: "768p", durationsSec: [4, 8] }],
      audioOutput: "optional",
      frameRatePolicies: ["provider_native", "24fps"],
      economyMode: true,
    },
  ],
};

const IMAGE_PROJECTION: UiCapabilityProjection = {
  profileRef: "prov_img:ModelI:2",
  providerId: "prov_img",
  modelName: "ModelI",
  modality: "image",
  modes: [
    {
      mode: "text",
      inputRoles: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: ["1:1", "16:9"] },
      resolutionDurations: [{ resolution: "1024x1024", durationsSec: [1] }],
      audioOutput: "none",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
  ],
};

function makeVideoRecipe(mutate?: (recipe: VideoRecipe) => GenerationRecipe): GenerationRecipe {
  const base: VideoRecipe = {
    modality: "video",
    mode: "text",
    prompt: { text: "sunset over the harbor" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: {
      video: {
        durationSec: 6,
        aspect: "16:9",
        resolution: "768p",
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
      },
    },
  };
  return mutate ? mutate(base) : base;
}

function makeImageRecipe(mutate?: (recipe: ImageRecipe) => GenerationRecipe): GenerationRecipe {
  const base: ImageRecipe = {
    modality: "image",
    mode: "text",
    prompt: { text: "a red umbrella" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: {
      image: { count: 1, aspect: "1:1", resolution: "1024x1024", format: "png" },
    },
  };
  return mutate ? mutate(base) : base;
}

function ref(
  role: GenerationInputRole,
  mediaVersionId: string,
  ordinal: number,
): GenerationRecipeInput {
  return { mediaVersionId, role, ordinal, frozenHash: `hash_${mediaVersionId}` };
}

describe("isValidationDebounceElapsed (300ms debounce)", () => {
  it("stays pending before the delay elapses", () => {
    expect(isValidationDebounceElapsed(0)).toBe(false);
    expect(isValidationDebounceElapsed(299)).toBe(false);
  });

  it("fires at and after the delay", () => {
    expect(isValidationDebounceElapsed(300)).toBe(true);
    expect(isValidationDebounceElapsed(301)).toBe(true);
    expect(VALIDATION_DEBOUNCE_MS).toBe(300);
  });

  it("honors a custom delay", () => {
    expect(isValidationDebounceElapsed(100, 100)).toBe(true);
    expect(isValidationDebounceElapsed(99, 100)).toBe(false);
  });
});

describe("capabilityProjectionToValidationProfile (shared validator reuse)", () => {
  it("rebuilds a schema-valid profile that accepts a matching recipe", () => {
    const profile = capabilityProjectionToValidationProfile(VIDEO_PROJECTION);
    expect(profile.channel).toBe("ui-projection");
    expect(profile.responseContract).toBe("ui-projection");
    expect(profile.profileVersion).toBe("1");
    expect(profile.modes).toHaveLength(2);
    expect(localCapabilityConflicts(makeVideoRecipe(), VIDEO_PROJECTION)).toEqual([]);
  });

  it("maps role limits and per-mode data through", () => {
    const profile = capabilityProjectionToValidationProfile(VIDEO_PROJECTION);
    const reference = profile.modes.find((mode) => mode.mode === "reference");
    expect(reference?.inputs).toEqual([
      { role: "reference_image", min: 0, max: 3 },
      { role: "reference_video", min: 0, max: 1 },
    ]);
    expect(reference?.aspect).toEqual({ kind: "adaptive_or_fixed", values: ["16:9"] });
    expect(reference?.audioOutput).toBe("optional");
  });
});

describe("localCapabilityConflicts (instant local feedback)", () => {
  it("reports an aspect outside the fixed policy", () => {
    const conflicts = localCapabilityConflicts(
      makeVideoRecipe((recipe) => ({
        ...recipe,
        output: { video: { ...recipe.output.video, aspect: "9:16" } },
      })),
      VIDEO_PROJECTION,
    );
    expect(conflicts.map((conflict) => conflict.code)).toContain("aspect_unsupported");
    const conflict = conflicts.find((entry) => entry.code === "aspect_unsupported");
    expect(conflict?.path).toEqual(["output", "video", "aspect"]);
    expect(conflict?.allowed).toEqual(["16:9"]);
  });

  it("reports silent intent against an always-audio mode", () => {
    const conflicts = localCapabilityConflicts(
      makeVideoRecipe((recipe) => ({
        ...recipe,
        output: { video: { ...recipe.output.video, audioIntent: "silent" } },
      })),
      VIDEO_PROJECTION,
    );
    expect(conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
  });

  it("reports economy mode when the mode does not support it", () => {
    const conflicts = localCapabilityConflicts(
      makeVideoRecipe((recipe) => ({
        ...recipe,
        controls: { ...recipe.controls, economyMode: true },
      })),
      VIDEO_PROJECTION,
    );
    expect(conflicts.map((conflict) => conflict.code)).toContain("economy_mode_unsupported");
  });

  it("returns structural problems separately instead of throwing", () => {
    const broken = makeVideoRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    expect(() => localCapabilityConflicts(broken, VIDEO_PROJECTION)).not.toThrow();
    expect(draftIssues(broken).map((issue) => issue.messageKey)).toContain(
      "generation_first_frame_required",
    );
  });
});

describe("draftIssues (structural draft problems)", () => {
  it("flags an empty prompt without references", () => {
    const issues = draftIssues(makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } })));
    expect(issues).toEqual([
      { path: ["prompt", "text"], messageKey: "generation_prompt_or_input_required" },
    ]);
  });

  it("flags a first-frame mode without the required role", () => {
    const issues = draftIssues(makeImageRecipe((recipe) => ({ ...recipe, mode: "first" })));
    expect(issues).toEqual([{ path: ["inputs"], messageKey: "generation_first_frame_required" }]);
  });

  it("returns nothing for a well-formed draft", () => {
    expect(draftIssues(makeVideoRecipe())).toEqual([]);
  });
});

describe("mergeComposerConflicts (local wins, deduped by code+path)", () => {
  it("dedupes identical code+path entries", () => {
    const local = localCapabilityConflicts(
      makeVideoRecipe((recipe) => ({
        ...recipe,
        output: { video: { ...recipe.output.video, aspect: "9:16" } },
      })),
      VIDEO_PROJECTION,
    );
    const merged = mergeComposerConflicts(local, local);
    expect(merged).toHaveLength(local.length);
  });

  it("keeps distinct entries from both sources", () => {
    const remote = [
      {
        code: "mode_unsupported" as const,
        path: ["mode"],
        messageKey: "generation.capability.mode_unsupported",
      },
    ];
    const merged = mergeComposerConflicts([], remote);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.messageKey).toBe("generation.capability.mode_unsupported");
  });
});

describe("audioControlState (D-009 L-006 audio semantics)", () => {
  it("hides the control and stays silent when output audio is none", () => {
    expect(audioControlState("none", "native")).toEqual({ kind: "hidden", intent: "silent" });
    expect(audioControlState("none", "silent")).toEqual({ kind: "hidden", intent: "silent" });
  });

  it("locks native output when audio is always", () => {
    expect(audioControlState("always", "native")).toEqual({
      kind: "locked-native",
      intent: "native",
    });
    expect(audioControlState("always", "silent")).toEqual({
      kind: "locked-native",
      intent: "native",
    });
  });

  it("offers the silent/native choice when optional, preserving the current intent", () => {
    expect(audioControlState("optional", "silent")).toEqual({ kind: "choice", intent: "silent" });
    expect(audioControlState("optional", "native")).toEqual({ kind: "choice", intent: "native" });
  });
});

describe("reference tray helpers (role + ordinal ordering)", () => {
  const inputs = [
    ref("reference_image", "mv_a", 0),
    ref("reference_image", "mv_b", 1),
    ref("reference_video", "mv_c", 2),
  ];

  it("moves a middle reference up and renumbers ordinals", () => {
    const moved = moveReferenceInput(inputs, 1, -1);
    expect(moved.map((input) => input.mediaVersionId)).toEqual(["mv_b", "mv_a", "mv_c"]);
    expect(moved.map((input) => input.ordinal)).toEqual([0, 1, 2]);
  });

  it("moves a reference down", () => {
    const moved = moveReferenceInput(inputs, 0, 1);
    expect(moved.map((input) => input.mediaVersionId)).toEqual(["mv_b", "mv_a", "mv_c"]);
  });

  it("is a no-op at the edges or for an unknown ordinal", () => {
    expect(moveReferenceInput(inputs, 0, -1).map((input) => input.mediaVersionId)).toEqual([
      "mv_a",
      "mv_b",
      "mv_c",
    ]);
    expect(moveReferenceInput(inputs, 2, 1).map((input) => input.mediaVersionId)).toEqual([
      "mv_a",
      "mv_b",
      "mv_c",
    ]);
    expect(moveReferenceInput(inputs, 99, 1).map((input) => input.mediaVersionId)).toEqual([
      "mv_a",
      "mv_b",
      "mv_c",
    ]);
  });

  it("removes by identity key and renumbers the survivors", () => {
    const kept = removeReferenceInputs(inputs, ["mv_a:reference_image", "mv_c:reference_video"]);
    expect(kept.map((input) => input.mediaVersionId)).toEqual(["mv_b"]);
    expect(kept[0]?.ordinal).toBe(0);
  });

  it("removes a Set of keys and sorts unsorted input", () => {
    const unsorted = [ref("reference_video", "mv_c", 2), ref("reference_image", "mv_a", 0)];
    const kept = removeReferenceInputs(unsorted, new Set(["mv_c:reference_video"]));
    expect(kept.map((input) => input.mediaVersionId)).toEqual(["mv_a"]);
    expect(kept[0]?.ordinal).toBe(0);
  });
});

describe("conflictedReferenceKeys (confirmed-removal candidates)", () => {
  it("collects keys of roles the mode does not support", () => {
    const recipe = makeVideoRecipe((recipe) => ({
      ...recipe,
      mode: "reference",
      inputs: [ref("reference_image", "mv_a", 0), ref("reference_audio", "mv_d", 1)],
    }));
    const conflicts = localCapabilityConflicts(recipe, VIDEO_PROJECTION);
    expect(conflictedReferenceKeys(recipe, conflicts)).toEqual(["mv_d:reference_audio"]);
  });

  it("ignores quantity conflicts — the user removes those by hand", () => {
    const recipe = makeVideoRecipe((recipe) => ({
      ...recipe,
      mode: "reference",
      inputs: [
        ref("reference_image", "mv_a", 0),
        ref("reference_image", "mv_b", 1),
        ref("reference_image", "mv_c", 2),
        ref("reference_image", "mv_d", 3),
      ],
    }));
    const conflicts = localCapabilityConflicts(recipe, VIDEO_PROJECTION);
    expect(conflicts.map((conflict) => conflict.code)).toContain("input_role_above_max");
    expect(conflictedReferenceKeys(recipe, conflicts)).toEqual([]);
  });
});

describe("suggestedRecipeFix (D-009: propose, never apply silently)", () => {
  it("repairs aspect, duration and audio intent toward allowed values", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: {
        video: { ...recipe.output.video, aspect: "9:16", durationSec: 5, audioIntent: "silent" },
      },
    }));
    const fix = suggestedRecipeFix(broken, VIDEO_PROJECTION);
    expect(fix.changed).toBe(true);
    expect(videoOutputOf(fix.recipe).aspect).toBe("16:9");
    expect(videoOutputOf(fix.recipe).durationSec).toBe(4);
    expect(videoOutputOf(fix.recipe).audioIntent).toBe("native");
  });

  it("keeps a fully valid recipe unchanged", () => {
    const recipe = makeVideoRecipe();
    const fix = suggestedRecipeFix(recipe, VIDEO_PROJECTION);
    expect(fix.changed).toBe(false);
    expect(fix.recipe).toBe(recipe);
  });

  it("switches to the first supported mode when the current one is gone", () => {
    const stale = makeVideoRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    const fix = suggestedRecipeFix(stale, VIDEO_PROJECTION);
    expect(fix.changed).toBe(true);
    expect(fix.recipe.mode).toBe("text");
  });

  it("turns economy mode off when the mode does not support it", () => {
    const recipe = makeVideoRecipe((recipe) => ({
      ...recipe,
      mode: "text",
      controls: { ...recipe.controls, economyMode: true },
    }));
    const fix = suggestedRecipeFix(recipe, VIDEO_PROJECTION);
    expect(fix.changed).toBe(true);
    expect(fix.recipe.controls.economyMode).toBe(false);
  });

  it("leaves image output unconstrained", () => {
    const fix = suggestedRecipeFix(
      makeImageRecipe((recipe) => ({
        ...recipe,
        output: { image: { ...recipe.output.image, count: 4 } },
      })),
      IMAGE_PROJECTION,
    );
    expect(fix.changed).toBe(false);
  });
});

describe("select option helpers (invalid values stay visible)", () => {
  const textMode = VIDEO_PROJECTION.modes[0]!;

  it("builds aspect options per policy kind", () => {
    expect(aspectOptionsFor(textMode)).toEqual(["16:9"]);
    expect(aspectOptionsFor(VIDEO_PROJECTION.modes[1]!)).toEqual(["adaptive", "16:9"]);
  });

  it("appends the current value when it is disallowed", () => {
    expect(optionsWithCurrent(["16:9"], "9:16")).toEqual(["16:9", "9:16"]);
    expect(optionsWithCurrent(["16:9"], "16:9")).toEqual(["16:9"]);
  });

  it("resolves durations per resolution with a first-entry fallback, sorted per §7.1", () => {
    expect(durationOptionsFor(textMode, "1080p")).toEqual([6]);
    // 回落到列在第一个的分辨率时长 `[4, 6, 8]`；`sortDurations` 再按目录顺序 5、10、8、6、4 重排
    // （这里没有 5 和 10，所以是 8、6、4）。
    expect(durationOptionsFor(textMode, "9:16-missing")).toEqual([8, 6, 4]);
  });

  it("sorts fixed aspect values per §7.1 catalog order regardless of capability order", () => {
    const mode: UiModeCapability = {
      ...textMode,
      aspect: { kind: "fixed", values: ["21:9", "9:16", "1:1", "16:9", "4:3", "3:4"] },
    };
    expect(aspectOptionsFor(mode)).toEqual(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
  });

  it("keeps an unknown aspect after the known ones, and adaptive always first", () => {
    const mode: UiModeCapability = {
      ...textMode,
      aspect: { kind: "adaptive_or_fixed", values: ["4:3", "6:5", "9:16"] },
    };
    expect(aspectOptionsFor(mode)).toEqual(["adaptive", "4:3", "9:16", "6:5"]);
  });

  it("sorts resolution options per §7.1 tier order (480p, 720p, 1080p, 768P, 2K, 4K)", () => {
    const mode: UiModeCapability = {
      ...textMode,
      resolutionDurations: [
        { resolution: "1080p", durationsSec: [6] },
        { resolution: "768p", durationsSec: [4, 6, 8] },
        { resolution: "480p", durationsSec: [4] },
        { resolution: "720p", durationsSec: [4, 6] },
      ],
    };
    expect(resolutionOptionsFor(mode)).toEqual(["480p", "720p", "1080p", "768p"]);
  });

  it("sorts duration options per §7.1 chip order (5,10,8,6,4, then ascending)", () => {
    const mode: UiModeCapability = {
      ...textMode,
      resolutionDurations: [{ resolution: "768p", durationsSec: [6, 4, 12, 8, 5, 10] }],
    };
    expect(durationOptionsFor(mode, "768p")).toEqual([5, 10, 8, 6, 4, 12]);
  });

  /* B2 全分支覆盖（视觉规范 §7.1 的目录顺序 / 逻辑分支 B2）。 */

  it("B2 known aspects follow the §7.1 catalog order (21:9 → 16:9 → 4:3 → 1:1 → 3:4 → 9:16)", () => {
    const mode: UiModeCapability = {
      ...textMode,
      aspect: { kind: "fixed", values: ["4:3", "21:9", "1:1", "3:4", "16:9", "9:16"] },
    };
    expect(aspectOptionsFor(mode)).toEqual(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
  });

  it("B2 unknown aspects are kept after the known ones in their original relative order", () => {
    // `6:5` 不在目录里：已知值排前面，未知值保持传入时的相对顺序。
    const mode: UiModeCapability = {
      ...textMode,
      aspect: { kind: "fixed", values: ["8:5", "16:9", "6:5", "9:16", "5:4"] },
    };
    expect(aspectOptionsFor(mode)).toEqual(["16:9", "9:16", "8:5", "6:5", "5:4"]);
  });

  it("B2 adaptive is always first when it is present (adaptive_or_fixed keeps its recommendation)", () => {
    const fixed = { ...textMode, aspect: { kind: "adaptive_or_fixed" as const, values: ["21:9"] } };
    expect(aspectOptionsFor(fixed)).toEqual(["adaptive", "21:9"]);
    // adaptive 类分支本身只解析出一个 adaptive 选项。
    expect(aspectOptionsFor({ ...textMode, aspect: { kind: "adaptive", values: [] } })).toEqual([
      "adaptive",
    ]);
    expect(
      aspectOptionsFor({ ...textMode, aspect: { kind: "input_derived", values: [] } }),
    ).toEqual(["adaptive"]);
  });

  it("B2 an empty aspect set returns an empty set", () => {
    const mode: UiModeCapability = {
      ...textMode,
      aspect: { kind: "fixed", values: [] },
    };
    expect(aspectOptionsFor(mode)).toEqual([]);
  });

  it("B2 resolution order is 480p → 720p → 1080p → 768P → 1K → 1.5K → 2K → 4K with vendor tiers verbatim", () => {
    const mode: UiModeCapability = {
      ...textMode,
      resolutionDurations: [
        { resolution: "4K", durationsSec: [4] },
        { resolution: "2K", durationsSec: [4] },
        { resolution: "480p", durationsSec: [4] },
        { resolution: "1K", durationsSec: [4] },
        { resolution: "1.5K", durationsSec: [4] },
        { resolution: "768P", durationsSec: [4] },
        { resolution: "1080p", durationsSec: [4] },
        { resolution: "720p", durationsSec: [4] },
      ],
    };
    expect(resolutionOptionsFor(mode)).toEqual([
      "480p",
      "720p",
      "1080p",
      "768P",
      "1K",
      "1.5K",
      "2K",
      "4K",
    ]);
  });
});

/* 20261007 图片分辨率 K 档兜底（docs/designs/2026-10-07-图片分辨率K档兜底.md）：
   图片与视频的无投影兜底梯拆分，图片侧与真实图片模型目录的 K 梯口径一致。 */
describe("image K-ladder fallback (20261007 图片分辨率 1K/2K/4K)", () => {
  it("image fallback ladder is 1K/2K/4K while video keeps 480p/720p/1080p", () => {
    expect(FALLBACK_CREATION_IMAGE_RESOLUTION_OPTIONS).toEqual(["1K", "2K", "4K"]);
    expect(FALLBACK_CREATION_RESOLUTION_OPTIONS).toEqual(["480p", "720p", "1080p"]);
  });

  it("labels 1K with the standard quality prefix", () => {
    expect(resolutionTierQuality("1K")).toBe("standard");
    expect(resolutionTierQuality("1.5K")).toBe("standard");
    expect(resolutionTierQuality("768P")).toBeNull();
  });
});

describe("buildGenerationSummary (pre-submit expected result)", () => {
  it("summarizes an image recipe without audio", () => {
    const summary = buildGenerationSummary(makeImageRecipe());
    expect(summary).toEqual({
      modality: "image",
      mode: "text",
      selectionPolicy: "auto",
      pinnedModel: null,
      outputSpec: "1 × 1:1 · 1024x1024",
      audioIntent: null,
      referenceCount: 0,
    });
  });

  it("summarizes a pinned video recipe with references", () => {
    const summary = buildGenerationSummary(
      makeVideoRecipe((recipe) => ({
        ...recipe,
        inputs: [ref("reference_image", "mv_a", 0)],
        selection: { policy: "pinned", providerId: "prov_video", modelName: "ModelV" },
      })),
    );
    expect(summary.pinnedModel).toBe("prov_video:ModelV");
    expect(summary.outputSpec).toBe("6s · 16:9 · 768p");
    expect(summary.audioIntent).toBe("native");
    expect(summary.referenceCount).toBe(1);
  });
});

describe("newGenerationRequestId (C-005 idempotency key)", () => {
  it("delegates to the injected random generator", () => {
    expect(newGenerationRequestId(() => "req_test_1")).toBe("req_test_1");
  });
});

describe("initialGenerationRecipe / retargetRecipeModality", () => {
  it("defaults to a video/text draft with generic first-paint fallbacks", () => {
    const recipe = initialGenerationRecipe();
    expect(recipe).toEqual({
      modality: "video",
      mode: "text",
      prompt: { text: "" },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
      output: {
        video: {
          durationSec: 5,
          aspect: "16:9",
          resolution: "720p",
          frameRatePolicy: "provider_native",
          audioIntent: "native",
          format: "mp4",
          count: 1,
        },
      },
    });
  });

  it("builds image/text draft when image modality is explicitly requested", () => {
    const recipe = initialGenerationRecipe("image");
    expect(recipe).toEqual({
      modality: "image",
      mode: "text",
      prompt: { text: "" },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
      // 20261007：图片默认档与各族目录推荐档一致（2K），不再用视频口径的 720p。
      output: { image: { count: 1, aspect: "1:1", resolution: "2K", format: "png" } },
    });
  });

  it("seeds video defaults from the capability projection", () => {
    // §7.1 的分辨率排序把 1080p 排在 768p 之前，所以回落分辨率（该模式不提供本文件回落的 `768P`
    // 常量）取排序后的第一个 1080p，它只有 6 秒一档。
    const recipe = initialGenerationRecipe("video", VIDEO_PROJECTION);
    expect(recipe.mode).toBe("text");
    expect(videoOutputOf(recipe)).toEqual({
      durationSec: 6,
      aspect: "16:9",
      resolution: "1080p",
      frameRatePolicy: "provider_native",
      audioIntent: "native",
      format: "mp4",
      count: 1,
    });
  });

  it("ignores a projection of another modality", () => {
    const recipe = initialGenerationRecipe("image", VIDEO_PROJECTION);
    expect(imageOutputOf(recipe).aspect).toBe("1:1");
  });

  it("retargets modality keeping prompt, controls, selection and references", () => {
    const image = makeImageRecipe((recipe) => ({
      ...recipe,
      inputs: [ref("reference_image", "mv_a", 0)],
      controls: { promptEnhancement: true, seed: 7 },
    }));
    const video = retargetRecipeModality(image, "video", null);
    expect(video.modality).toBe("video");
    expect(video.prompt.text).toBe("a red umbrella");
    expect(video.controls).toEqual({ promptEnhancement: true, seed: 7 });
    expect(video.inputs).toHaveLength(1);
    expect(videoOutputOf(video).format).toBe("mp4");
    expect(videoOutputOf(video).audioIntent).toBe("native");
  });

  it("is identity when the modality is unchanged", () => {
    const image = makeImageRecipe();
    expect(retargetRecipeModality(image, "image", IMAGE_PROJECTION)).toBe(image);
  });
});

/* 2026-09-12 重设计：空草稿判定、可见结构问题与冲突 → chip 字段映射。 */

describe("isPristineDraft (空草稿无报错的判定基础)", () => {
  it("reads the untouched empty draft as pristine", () => {
    expect(
      isPristineDraft(makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }))),
    ).toBe(true);
  });

  it("treats whitespace-only prompts and present references as non-pristine / pristine", () => {
    expect(
      isPristineDraft(makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "   " } }))),
    ).toBe(true);
    expect(isPristineDraft(makeImageRecipe())).toBe(false);
    expect(
      isPristineDraft(
        makeImageRecipe((recipe) => ({
          ...recipe,
          prompt: { text: "" },
          inputs: [ref("reference_image", "mv_a", 0)],
        })),
      ),
    ).toBe(false);
  });
});

describe("visibleDraftIssues (pristine 草稿隐藏 prompt-required，其余照常)", () => {
  it("hides the prompt-required complaint on the pristine draft", () => {
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    expect(draftIssues(empty).map((issue) => issue.messageKey)).toContain(
      "generation_prompt_or_input_required",
    );
    expect(visibleDraftIssues(empty)).toEqual([]);
  });

  it("keeps every other structural problem visible in any state", () => {
    const stale = makeImageRecipe((recipe) => ({
      ...recipe,
      prompt: { text: "" },
      mode: "first" as never,
      inputs: [ref("reference_image", "mv_a", 0)],
    }));
    expect(visibleDraftIssues(stale).map((issue) => issue.messageKey)).toContain(
      "generation_first_frame_required",
    );
  });

  it("returns the full issue list once the draft is non-pristine", () => {
    // 提示词已填，但该模式要求的引用缺失：这已经不算全新草稿，所有结构问题按 `draftIssues` 原样渲染。
    const stale = makeImageRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    expect(visibleDraftIssues(stale)).toEqual(draftIssues(stale));
    // 合法非空草稿没有任何问题。
    expect(visibleDraftIssues(makeImageRecipe())).toEqual([]);
  });
});

describe("conflictFieldKeys (冲突 path → 规格 chip 字段)", () => {
  function conflict(path: (string | number)[]): GenerationCapabilityConflict {
    // 映射只读 `path`，任何合法 code 都带它。
    return {
      code: "aspect_unsupported",
      path,
      messageKey: "generation.capability.aspect_unsupported",
    };
  }

  it("maps each known path segment family onto its chip", () => {
    const fields = conflictFieldKeys([
      conflict(["mode"]),
      conflict(["selection", "policy"]),
      conflict(["output", "video", "aspect"]),
      conflict(["output", "video", "durationSec"]),
      conflict(["output", "video", "resolution"]),
      conflict(["output", "video", "audioIntent"]),
      conflict(["output", "image", "count"]),
      conflict(["prompt", "text"]),
      conflict(["inputs", 1, "role"]),
    ]);
    expect([...fields].sort()).toEqual([
      "aspect",
      "audio",
      "count",
      "duration",
      "inputs",
      "mode",
      "prompt",
      "resolution",
      "selection",
    ]);
  });

  it("prefers the specific field over the modality root and maps unknowns to nothing", () => {
    expect([...conflictFieldKeys([conflict(["output", "video", "aspect"])])]).toEqual(["aspect"]);
    expect([...conflictFieldKeys([conflict(["unknown", "path"])])]).toEqual([]);
    expect(conflictFieldKeys([])).toEqual(new Set());
  });
});

describe("visibleComposerConflicts (始终过滤远端 recipe_incomplete)", () => {
  // 只走线上通道的 code：校验 API 针对空草稿发出 `recipe_incomplete`，它不在共享能力码联合里。
  const recipeIncomplete = {
    code: "recipe_incomplete",
    path: [],
    messageKey: "generation.capability.recipe_incomplete",
  } as unknown as GenerationCapabilityConflict;
  const aspect: GenerationCapabilityConflict = {
    code: "aspect_unsupported",
    path: ["output", "video", "aspect"],
    messageKey: "generation.capability.aspect_unsupported",
  };

  it("drops the validate API's empty-draft complaint on the pristine draft", () => {
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    expect(visibleComposerConflicts(empty, [recipeIncomplete])).toEqual([]);
  });

  it("also drops it once the draft is non-pristine (打字时不再弹出空草稿报错)", () => {
    // 父组件保留上一次校验答复直到新答复到达，所以用户敲下第一个字符时，空草稿的 `recipe_incomplete`
    // 还在 props 里；打字过程中同样不得渲染。
    expect(visibleComposerConflicts(makeImageRecipe(), [recipeIncomplete])).toEqual([]);
    const typed = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "雪山顶端" } }));
    expect(visibleComposerConflicts(typed, [recipeIncomplete])).toEqual([]);
    expect(visibleComposerConflicts(typed, [recipeIncomplete, aspect])).toEqual([aspect]);
  });

  it("keeps every other conflict in any state", () => {
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    expect(visibleComposerConflicts(empty, [aspect])).toEqual([aspect]);
  });
});

/* 20260926 模型选择器重设计：家族级下拉选项（只显示"MiniMax H3 / ComfyUI 图像"总称）。 */
describe("draftFamilyOptions / selectedDraftFamily (20260926 模型栏只显示模型总称)", () => {
  const IMAGE_RECIPE = makeImageRecipe();

  it("groups every profile of a family into ONE row, in catalog order", () => {
    const catalog = localCatalogFixture();
    const imageRows = draftFamilyOptions(IMAGE_RECIPE, catalog);
    // 20261006: the Config A t2i profile is legacy (its H3 nodes left the
    // gateway's image backend) — Qwen-Image studio is the only image family,
    // bundling the t2i and ref1 workflows into one row.
    expect(imageRows.map((family) => family.id)).toEqual(["qwen-image-studio"]);
    // Each family row reads as a name, never a raw profile id.
    expect(imageRows[0]?.label).toBe("Qwen-Image 2.1");
    expect(imageRows[0]?.options.length).toBeGreaterThan(1);

    const videoRows = draftFamilyOptions(makeVideoRecipe(), catalog);
    expect(videoRows.map((family) => family.id)).toEqual(["minimax-h3-local"]);
    // Local H3 profiles (3 Config A + 4 studio) collapse into one row —
    // never one dropdown entry per raw profile id.
    expect(videoRows).toHaveLength(1);
    expect(videoRows[0]?.options.length).toBeGreaterThan(1);
  });

  it("collects all local H3 profiles under the single MiniMax H3 family", () => {
    const videoRows = draftFamilyOptions(makeVideoRecipe(), localCatalogFixture());
    const h3 = videoRows.find((family) => family.id === "minimax-h3-local");
    expect(h3).toBeDefined();
    // The family row carries every profile, so the shell can re-pin the one
    // serving the draft's current mode.
    // 20261006: the three Config A video profiles are legacy (their H3 custom node
    // left the gateway), so the row now carries the four studio workflows — in
    // registry order, i.e. t2v → i2v → fl2v → lipsync.
    expect(h3?.options.map((option) => option.modelName)).toEqual([
      expect.stringContaining("comfyui-minimax-h3-studio-t2v"),
      expect.stringContaining("comfyui-minimax-h3-studio-i2v"),
      expect.stringContaining("comfyui-minimax-h3-studio-fl2v"),
      expect.stringContaining("comfyui-minimax-h3-studio-lipsync"),
    ]);
  });

  it("filters families by the draft's modality", () => {
    const catalog = localCatalogFixture();
    const imageIds = draftFamilyOptions(IMAGE_RECIPE, catalog).map((family) => family.id);
    const videoIds = draftFamilyOptions(makeVideoRecipe(), catalog).map((family) => family.id);
    expect(imageIds).toEqual(["qwen-image-studio"]);
    expect(videoIds).toEqual(["minimax-h3-local"]);
  });

  it("resolves the trigger family from the pinned profile, else the mode, else the first", () => {
    const catalog = localCatalogFixture();
    const families = draftFamilyOptions(makeVideoRecipe(), catalog);
    // Pinned profile wins. Pin the fixture's real modelName (it carries the
    // content-addressed workflow id), so this exercises the exact-match branch
    // rather than the mode fallback. 20261006: the Config A video profiles left
    // the catalog — studio i2v is the first-frame workflow now.
    const i2v = localCatalogFixture().find((entry) =>
      entry.capability.modelName.startsWith("comfyui-minimax-h3-studio-i2v"),
    );
    const pinned = makeVideoRecipe((recipe) => ({
      ...recipe,
      selection: {
        policy: "pinned",
        providerId: "comfyui",
        modelName: i2v!.capability.modelName,
      },
    }));
    expect(selectedDraftFamily(pinned, catalog, families)?.id).toBe("minimax-h3-local");
    // Auto falls back to the first offered family of the modality.
    expect(selectedDraftFamily(makeVideoRecipe(), catalog, families)?.id).toBe("minimax-h3-local");
    // No catalog → no family (the trigger keeps its placeholder).
    expect(selectedDraftFamily(makeVideoRecipe(), [], [])).toBeNull();
  });

  it("falls back to the raw family slug when the catalog ships no label", () => {
    expect(composerModelFamilyFallbackLabel("minimax-h3-local")).toBe("minimax h3 local");
    expect(composerModelFamilyFallbackLabel("acme:acme-video-v2")).toBe("acme acme video v2");
    const unlabeled = localCatalogFixture().map((entry) => ({ ...entry, familyLabel: "" }));
    const families = draftFamilyOptions(makeVideoRecipe(), unlabeled);
    expect(composerModelFamilyLabel(families[0]!)).toBe("minimax h3 local");
  });

  it("over the shell's visible catalog only ENABLED families reach the dropdown (20260926 可见性规则)", () => {
    // The raw API response: local ComfyUI disabled, cloud Seedream enabled.
    const raw = [...localCatalogFixture("unavailable"), ...seedreamCatalogFixture()];
    const visible = visibleCreationCatalog(raw); // what the shell feeds the composer
    // 20261003 反馈: the five declared Seedream models are five dropdown rows
    // (the old bundled "Seedream 图像" family hid what the API actually offers),
    // in the settings order — Pro, 5.0, Flash, 4.5, 4.0.
    const imageIds = draftFamilyOptions(IMAGE_RECIPE, visible).map((family) => family.id);
    expect(imageIds).toEqual([
      "doubao-seedream-5-0-pro",
      "doubao-seedream-5-0",
      "doubao-seedream-5-0-flash",
      "doubao-seedream-4-5",
      "doubao-seedream-4-0",
    ]);
    // A disabled family offers no video route either.
    expect(draftFamilyOptions(makeVideoRecipe(), visible)).toEqual([]);
  });
});

/* 20261004 视频规格对齐即梦：比例方框按比例变形、视频生成数量（1-4 档）。 */

describe("ratioIconBoxSize (画幅方框随比例变形)", () => {
  it("fits each ratio into the shared bounding box, keeping the shape", () => {
    // 21:9 贴满宽（14×6），9:16 贴满高（8×14），1:1 是正方块（14×14）。
    expect(ratioIconBoxSize("21:9")).toEqual({ width: 14, height: 6 });
    expect(ratioIconBoxSize("16:9")).toEqual({ width: 14, height: 8 });
    expect(ratioIconBoxSize("4:3")).toEqual({ width: 14, height: 11 });
    expect(ratioIconBoxSize("1:1")).toEqual({ width: 14, height: 14 });
    expect(ratioIconBoxSize("3:4")).toEqual({ width: 11, height: 14 });
    expect(ratioIconBoxSize("9:16")).toEqual({ width: 8, height: 14 });
  });

  it("returns null for values without a fixed ratio (adaptive fallback)", () => {
    expect(ratioIconBoxSize("adaptive")).toBeNull();
    expect(ratioIconBoxSize("auto")).toBeNull();
    expect(ratioIconBoxSize("")).toBeNull();
  });

  it("rejects malformed or degenerate ratios", () => {
    expect(ratioIconBoxSize("16")).toBeNull();
    expect(ratioIconBoxSize("0:9")).toBeNull();
    expect(ratioIconBoxSize("16:0")).toBeNull();
    expect(ratioIconBoxSize("-16:9")).toBeNull();
  });
});

describe("video 生成数量 (20261004 即梦对齐)", () => {
  it("composerSpecTriggerLabel keeps video triggers free of ×1 noise but shows multi-count", () => {
    expect(composerSpecTriggerLabel(makeVideoRecipe(), "智能")).toBe("16:9 · 720P · 6s");
    const multi = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, count: 3 } },
    }));
    expect(composerSpecTriggerLabel(multi, "智能")).toBe("16:9 · 720P · 6s · ×3");
  });

  it("buildGenerationSummary appends the count to the video spec only when it is above 1", () => {
    expect(buildGenerationSummary(makeVideoRecipe()).outputSpec).toBe("6s · 16:9 · 768p");
    const multi = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, count: 4 } },
    }));
    expect(buildGenerationSummary(multi).outputSpec).toBe("6s · 16:9 · 768p · ×4");
  });

  it("countChoicesFor offers 1-4 and keeps an out-of-range current value visible (D-009)", () => {
    expect(countChoicesFor(1)).toEqual([1, 2, 3, 4]);
    expect(countChoicesFor(3)).toEqual([1, 2, 3, 4]);
    expect(countChoicesFor(6)).toEqual([1, 2, 3, 4, 6]);
  });
});
