/**
 * Generation composer model (首页会话式生成与项目选择 D-009/D-016/D-017, T-E06-F03-033).
 *
 * Pure logic only. Everything the composer shows or enables derives from the
 * standard `GenerationRecipe` plus the UI capability projection
 * (`projectGenerationCapabilityForUi` output) — the component never branches
 * on provider names and never fetches:
 *   - immediate feedback is computed locally by rebuilding the
 *     `GenerationCapabilityProfile` shape from the projection and running the
 *     shared `validateGenerationRecipeCapability` (the single validation
 *     owner, D-017);
 *   - the remote `POST /api/generations/validate` call is owned by the parent
 *     (Shell) and only triggered through the debounced `onValidateRequest`
 *     callback; its conflicts flow back in via props.
 *
 * D-009: invalid selections are never silently dropped — the model only
 * *proposes* fixes; applying them is a user action in the component.
 */

import type { CreationModelCatalogEntry } from "@/lib/creationModelCatalog";
import {
  type CreationGenerationMode,
  type GenerationAudioOutputPolicy,
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  type GenerationInputRole,
  type GenerationModality,
  type GenerationRecipe,
  type GenerationRecipeInput,
  GenerationRecipeSchema,
  type projectGenerationCapabilityForUi,
  sortAspects,
  sortDurations,
  sortResolutions,
  validateGenerationRecipeCapability,
} from "@markartland/shared";

/** UI capability projection consumed by the composer (D-017 / T-E05-F02-027). */
export type UiCapabilityProjection = ReturnType<typeof projectGenerationCapabilityForUi>;
export type UiModeCapability = UiCapabilityProjection["modes"][number];

/** Modality-narrowed recipe shapes (the shared recipe is a discriminated union). */
export type ImageGenerationRecipe = Extract<GenerationRecipe, { modality: "image" }>;
export type VideoGenerationRecipe = Extract<GenerationRecipe, { modality: "video" }>;

/**
 * D-002/D-009: the composer requests a remote validate pass 300ms after the
 * draft stops changing. The component uses `setTimeout(VALIDATION_DEBOUNCE_MS)`;
 * this predicate keeps the threshold itself unit-testable.
 */
export const VALIDATION_DEBOUNCE_MS = 300;

export function isValidationDebounceElapsed(
  elapsedMs: number,
  delayMs: number = VALIDATION_DEBOUNCE_MS,
): boolean {
  return elapsedMs >= delayMs;
}

/**
 * Rebuilds the shared `GenerationCapabilityProfile` from the UI projection so
 * the local precheck runs the exact same validation owner as the validate API
 * and the submit resolver. `endpoint`/`channel`/`responseContract` never
 * participate in capability decisions — they are filled with a marker value
 * so the strict schema accepts the shape.
 */
export function capabilityProjectionToValidationProfile(
  projection: UiCapabilityProjection,
): GenerationCapabilityProfile {
  return {
    providerId: projection.providerId,
    modelName: projection.modelName,
    profileVersion: projection.profileRef.split(":")[2] || "ui-projection",
    modality: projection.modality,
    channel: "ui-projection",
    modes: projection.modes.map((mode) => ({
      mode: mode.mode,
      endpoint: "ui-projection",
      inputs: mode.inputRoles.map((entry) => ({
        role: entry.role,
        min: entry.min,
        max: entry.max,
      })),
      maxMixedInputs: mode.maxMixedInputs,
      aspect: { kind: mode.aspect.kind, values: [...mode.aspect.values] },
      resolutionDurations: mode.resolutionDurations.map((entry) => ({
        resolution: entry.resolution,
        durationsSec: [...entry.durationsSec],
      })),
      audioOutput: mode.audioOutput,
      frameRatePolicies: [...mode.frameRatePolicies],
      economyMode: mode.economyMode,
    })),
    responseContract: "ui-projection",
  };
}

/**
 * Local, instant capability feedback (D-009 first layer). Structural problems
 * of the *draft* are reported separately by `draftIssues` — the shared
 * validator throws on structurally invalid recipes, so those are swallowed
 * here and surfaced through the structural list instead.
 */
export function localCapabilityConflicts(
  recipe: GenerationRecipe,
  projection: UiCapabilityProjection,
): GenerationCapabilityConflict[] {
  try {
    return validateGenerationRecipeCapability({
      recipe,
      profile: capabilityProjectionToValidationProfile(projection),
    });
  } catch {
    return [];
  }
}

export interface ComposerDraftIssue {
  path: readonly (string | number)[];
  messageKey: string;
}

/**
 * Structurally invalid *draft* states (e.g. prompt cleared with no references,
 * mode switched to `first` without a first-frame input). Returns the zod issue
 * paths plus the shared message keys so the composer can render field-level
 * problems before the recipe would be rejected at submit time.
 */
export function draftIssues(recipe: GenerationRecipe): ComposerDraftIssue[] {
  const parsed = GenerationRecipeSchema.safeParse(recipe);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => ({
    path: issue.path as (string | number)[],
    messageKey: issue.message,
  }));
}

/** Dedupes local + remote conflicts by (code, path); local wins on ties. */
export function mergeComposerConflicts(
  local: readonly GenerationCapabilityConflict[],
  remote: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  const seen = new Set<string>();
  const merged: GenerationCapabilityConflict[] = [];
  for (const conflict of [...local, ...remote]) {
    const key = `${conflict.code}:${conflict.path.join("|")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(conflict);
  }
  return merged;
}

/**
 * D-009 L-006 audio semantics. `none` hides the control entirely (the recipe
 * keeps whatever the user chose — the conflict panel explains the problem);
 * `always` locks native output with the "原生音画" note; `optional` offers
 * the silent/native choice. The recipe is only ever changed by user action.
 */
export type AudioControlState =
  | { kind: "hidden"; intent: "silent" }
  | { kind: "choice"; intent: "silent" | "native" }
  | { kind: "locked-native"; intent: "native" };

export function audioControlState(
  policy: GenerationAudioOutputPolicy,
  current: "silent" | "native",
): AudioControlState {
  if (policy === "none") return { kind: "hidden", intent: "silent" };
  if (policy === "always") return { kind: "locked-native", intent: "native" };
  return { kind: "choice", intent: current === "native" ? "native" : "silent" };
}

/** Stable identity of a reference: same version under the same role is one input. */
export function referenceInputKey(
  input: Pick<GenerationRecipeInput, "mediaVersionId" | "role">,
): string {
  return `${input.mediaVersionId}:${input.role}`;
}

/** Reindexes ordinals to 0..n-1 preserving the given (display) order. */
export function renumberReferenceInputs(
  inputs: readonly GenerationRecipeInput[],
): GenerationRecipeInput[] {
  return inputs.map((input, index) =>
    input.ordinal === index ? input : { ...input, ordinal: index },
  );
}

/**
 * D-014/D-002 #2: moves the reference at `ordinal` one slot up (-1) or down
 * (+1) among ordinal-sorted peers. Edge moves return the renormalized list
 * unchanged so the tray can always round-trip through onRecipeChange.
 */
export function moveReferenceInput(
  inputs: readonly GenerationRecipeInput[],
  ordinal: number,
  delta: -1 | 1,
): GenerationRecipeInput[] {
  const ordered = [...inputs].sort((a, b) => a.ordinal - b.ordinal);
  const index = ordered.findIndex((input) => input.ordinal === ordinal);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= ordered.length) return renumberReferenceInputs(ordered);
  const current = ordered[index];
  const neighbor = ordered[target];
  if (!current || !neighbor) return renumberReferenceInputs(ordered);
  const moved = [...ordered];
  moved[index] = neighbor;
  moved[target] = current;
  return renumberReferenceInputs(moved);
}

/** Removes references by identity key and renumbers the survivors. */
export function removeReferenceInputs(
  inputs: readonly GenerationRecipeInput[],
  keys: readonly string[] | ReadonlySet<string>,
): GenerationRecipeInput[] {
  const doomed = keys instanceof Set ? keys : new Set(keys);
  const kept = inputs
    .filter((input) => !doomed.has(referenceInputKey(input)))
    .sort((a, b) => a.ordinal - b.ordinal);
  return renumberReferenceInputs(kept);
}

/**
 * D-009: references whose *role* is not allowed by the resolved mode are the
 * ones a confirmed removal may drop (paths look like ["inputs", ordinal,
 * "role"]). Quantity/duration conflicts stay visible without proposing
 * removals — the user decides which reference to drop by hand.
 */
export function conflictedReferenceKeys(
  recipe: GenerationRecipe,
  conflicts: readonly GenerationCapabilityConflict[],
): string[] {
  const ordinals = new Set<number>();
  for (const conflict of conflicts) {
    if (conflict.code !== "input_role_unsupported") continue;
    const ordinal = conflict.path[1];
    if (typeof ordinal === "number") ordinals.add(ordinal);
  }
  if (ordinals.size === 0) return [];
  const keys: string[] = [];
  for (const input of recipe.inputs) {
    if (ordinals.has(input.ordinal)) keys.push(referenceInputKey(input));
  }
  return keys;
}

/**
 * D-009 suggested fix: conforms output controls (aspect/resolution/duration/
 * frame rate/audio intent/economy) to the first allowed values — and switches
 * to the first supported mode when the current mode is gone. Returns the
 * candidate unchanged (changed=false) when nothing needs repair; applying it
 * is always an explicit user action.
 */
export interface SuggestedRecipeFix {
  recipe: GenerationRecipe;
  changed: boolean;
}

export function suggestedRecipeFix(
  recipe: GenerationRecipe,
  projection: UiCapabilityProjection,
): SuggestedRecipeFix {
  const modeCapability = projection.modes.find((mode) => mode.mode === recipe.mode) ?? null;
  if (!modeCapability) {
    const fallbackMode = projection.modes[0];
    if (!fallbackMode) return { recipe, changed: false };
    return conformToModeCapability({ ...recipe, mode: fallbackMode.mode }, fallbackMode, true);
  }
  return conformToModeCapability(recipe, modeCapability, false);
}

export function conformToModeCapability(
  recipe: GenerationRecipe,
  modeCapability: UiModeCapability,
  modeChanged: boolean,
): SuggestedRecipeFix {
  if (recipe.modality === "image") {
    const img = recipe.output.image;
    const aspects = aspectOptionsFor(modeCapability);
    const aspect = aspects.includes(img.aspect) ? img.aspect : (aspects[0] ?? img.aspect);
    const resolutions = resolutionOptionsFor(modeCapability);
    const resolution = resolutions.includes(img.resolution)
      ? img.resolution
      : (resolutions[0] ?? img.resolution);
    const candidate: GenerationRecipe = {
      ...recipe,
      output: {
        image: {
          ...img,
          aspect,
          resolution,
        },
      },
    };
    const changed = modeChanged || aspect !== img.aspect || resolution !== img.resolution;
    return changed ? { recipe: candidate, changed } : { recipe, changed: false };
  }
  const video = recipe.output.video;
  const aspects = aspectOptionsFor(modeCapability);
  const aspect = aspects.includes(video.aspect) ? video.aspect : (aspects[0] ?? video.aspect);
  const resolutionEntry =
    modeCapability.resolutionDurations.find((entry) => entry.resolution === video.resolution) ??
    modeCapability.resolutionDurations[0];
  const resolution = resolutionEntry?.resolution ?? video.resolution;
  const durations = resolutionEntry?.durationsSec ?? [];
  const durationSec = durations.includes(video.durationSec)
    ? video.durationSec
    : (durations[0] ?? video.durationSec);
  const frameRatePolicy = modeCapability.frameRatePolicies.includes(video.frameRatePolicy)
    ? video.frameRatePolicy
    : (modeCapability.frameRatePolicies[0] ?? video.frameRatePolicy);
  const audio = audioControlState(modeCapability.audioOutput, video.audioIntent);
  const economyMode =
    recipe.controls.economyMode && !modeCapability.economyMode
      ? false
      : recipe.controls.economyMode;
  const candidate: GenerationRecipe = {
    ...recipe,
    output: {
      video: {
        ...video,
        aspect,
        resolution,
        durationSec,
        frameRatePolicy,
        audioIntent: audio.intent,
      },
    },
    controls: { ...recipe.controls, economyMode },
  };
  const changed =
    modeChanged ||
    aspect !== video.aspect ||
    resolution !== video.resolution ||
    durationSec !== video.durationSec ||
    frameRatePolicy !== video.frameRatePolicy ||
    audio.intent !== video.audioIntent ||
    economyMode !== recipe.controls.economyMode;
  // Nothing to repair: hand back the untouched original object.
  return changed ? { recipe: candidate, changed } : { recipe, changed: false };
}

/**
 * Select options for the aspect control per the mode's aspect policy. Fixed
 * values (and the fixed side of `adaptive_or_fixed`) are ordered by the
 * §7.1 catalog (`sortAspects`); `adaptive`, when present, always sorts first.
 */
export function aspectOptionsFor(modeCapability: UiModeCapability): string[] {
  switch (modeCapability.aspect.kind) {
    case "fixed":
      return sortAspects(modeCapability.aspect.values);
    case "adaptive":
    case "input_derived":
      return ["adaptive"];
    case "adaptive_or_fixed":
      return sortAspects(["adaptive", ...modeCapability.aspect.values]);
  }
}

/**
 * 20260912 重设计：spec chips inline-hint helpers (D-009 presentation layer).
 * Pure mappings so the composer stays a props-driven renderer: which draft
 * problems are visible where, and which spec chip a conflict points at.
 */

/**
 * The untouched "nothing entered yet" draft: empty prompt and no references.
 * The pristine state is the resting state of the card — its implied
 * "prompt required" complaint is carried by the placeholder, never rendered
 * as an error box (空草稿无报错).
 */
export function isPristineDraft(recipe: GenerationRecipe): boolean {
  return recipe.prompt.text.trim() === "" && recipe.inputs.length === 0;
}

/**
 * Structural draft problems that render in the inline hint. Identical to
 * `draftIssues` except that the pristine empty draft hides the
 * `generation_prompt_or_input_required` complaint; every other structural
 * problem (e.g. a stale mode) stays visible in any state.
 */
export function visibleDraftIssues(recipe: GenerationRecipe): ComposerDraftIssue[] {
  const issues = draftIssues(recipe);
  if (!isPristineDraft(recipe)) return issues;
  return issues.filter((issue) => issue.messageKey !== "generation_prompt_or_input_required");
}

/** Field keys a conflict can highlight on the spec chip row. */
export type ComposerConflictField =
  | "mode"
  | "selection"
  | "aspect"
  | "resolution"
  | "duration"
  | "audio"
  | "count"
  | "prompt"
  | "inputs";

/**
 * Capability conflicts that render in the inline hint. `recipe_incomplete` is
 * the validate API's statement about the EMPTY draft only (wire contract in
 * app/api/generations/validate); it is implied by the placeholder and is never
 * user-actionable, so it never renders — in any state (空草稿无报错).
 *
 * 20260912 fix: the complaint used to be filtered only while the draft was
 * still pristine. Because the parent keeps the last validate answer until a
 * new one lands, the empty draft's `recipe_incomplete` was still in
 * `props.remoteConflicts` when the user typed the first character; the draft
 * then stopped being pristine and the stale complaint popped up as an error
 * box mid-typing. Dropping it unconditionally closes that window.
 *
 * Every other conflict (local or remote) stays visible in any state.
 */
export function visibleComposerConflicts(
  recipe: GenerationRecipe,
  conflicts: readonly GenerationCapabilityConflict[],
): GenerationCapabilityConflict[] {
  void recipe;
  // `recipe_incomplete` is not part of the shared capability-code union, so
  // compare on the wire string.
  return conflicts.filter((conflict) => (conflict.code as string) !== "recipe_incomplete");
}

/**
 * Maps a conflict's zod-style path onto the spec chip it invalidates, so the
 * row can outline the exact chip instead of boxing the whole card. Unknown
 * paths map to nothing (never a wrong chip).
 */
export function conflictFieldKeys(
  conflicts: readonly GenerationCapabilityConflict[],
): Set<ComposerConflictField> {
  const fields = new Set<ComposerConflictField>();
  for (const conflict of conflicts) {
    const parts = conflict.path.map((segment) => String(segment));
    let field: ComposerConflictField | null = null;
    if (parts.includes("mode")) field = "mode";
    else if (parts[0] === "selection") field = "selection";
    else if (parts.includes("aspect")) field = "aspect";
    else if (parts.includes("resolution")) field = "resolution";
    else if (parts.includes("durationSec")) field = "duration";
    else if (parts.includes("audioIntent")) field = "audio";
    else if (parts.includes("count")) field = "count";
    else if (parts.includes("prompt")) field = "prompt";
    else if (parts[0] === "inputs") field = "inputs";
    if (field) fields.add(field);
  }
  return fields;
}

/**
 * D-009 "非法控件不隐藏问题": the currently selected value always stays
 * selectable in a `<select>` (appended when disallowed) so the invalid choice
 * remains visible next to its field-level conflict.
 */
export function optionsWithCurrent(options: readonly string[], current: string): string[] {
  return options.includes(current) ? [...options] : [...options, current];
}

/** §7.1 resolution tier order (`sortResolutions`); unknown tiers keep their relative order after. */
export function resolutionOptionsFor(modeCapability: UiModeCapability): string[] {
  return sortResolutions(modeCapability.resolutionDurations.map((entry) => entry.resolution));
}

/**
 * Allowed durations for a resolution ordered per §7.1 (`sortDurations`);
 * falls back to the first listed resolution.
 */
export function durationOptionsFor(modeCapability: UiModeCapability, resolution: string): number[] {
  const entry =
    modeCapability.resolutionDurations.find((candidate) => candidate.resolution === resolution) ??
    modeCapability.resolutionDurations[0];
  return entry ? sortDurations(entry.durationsSec) : [];
}

export interface GenerationSummary {
  modality: GenerationModality;
  mode: string;
  selectionPolicy: "auto" | "pinned";
  pinnedModel: string | null;
  outputSpec: string;
  audioIntent: "silent" | "native" | null;
  referenceCount: number;
}

/** D-002 #5: the pre-submit "expected result" summary, derived from the recipe. */
export function buildGenerationSummary(recipe: GenerationRecipe): GenerationSummary {
  const outputSpec =
    recipe.modality === "image"
      ? `${recipe.output.image.count} × ${recipe.output.image.aspect} · ${recipe.output.image.resolution}`
      : `${recipe.output.video.durationSec}s · ${recipe.output.video.aspect} · ${recipe.output.video.resolution}`;
  return {
    modality: recipe.modality,
    mode: recipe.mode,
    selectionPolicy: recipe.selection.policy,
    pinnedModel:
      recipe.selection.policy === "pinned"
        ? `${recipe.selection.providerId}:${recipe.selection.modelName}`
        : null,
    outputSpec,
    audioIntent: recipe.modality === "video" ? recipe.output.video.audioIntent : null,
    referenceCount: recipe.inputs.length,
  };
}

/**
 * Client request id for `POST /api/generations` (C-005 idempotency key).
 * Injectable for deterministic tests; production uses `crypto.randomUUID()`.
 */
export function newGenerationRequestId(random: () => string = () => crypto.randomUUID()): string {
  return random();
}

/*
 * Generic, provider-agnostic fallbacks used only when no capability projection
 * exists yet (e.g. the very first draft before the first validate round-trip).
 * They describe formats, not provider capabilities — every real constraint
 * comes from props.capability (D-017, "不复制 capability 常量").
 */
const FALLBACK_IMAGE_ASPECT = "1:1";
// 20260926 图片规格对齐即梦: named K tier (matches the server's legacy
// 1024x1024 snap target) instead of a verbatim pixel string, so a first-paint
// draft before the first validate round-trip already speaks the 1.5K/2K/4K
// ladder.
const FALLBACK_IMAGE_RESOLUTION = "1.5K";
const FALLBACK_VIDEO_ASPECT = "16:9";
const FALLBACK_VIDEO_RESOLUTION = "768P";
const FALLBACK_VIDEO_DURATION_SEC = 5;

function projectionForModality(
  projection: UiCapabilityProjection | null,
  modality: GenerationModality,
): UiCapabilityProjection | null {
  return projection && projection.modality === modality ? projection : null;
}

function defaultModeFor(projection: UiCapabilityProjection | null, preferred: string): string {
  if (projection?.modes.some((mode) => mode.mode === preferred)) return preferred;
  return projection?.modes[0]?.mode ?? "text";
}

/** Builds the output block for a modality from the capability (or fallbacks). */
export function outputForModality(
  modality: "image",
  projection: UiCapabilityProjection | null,
): ImageGenerationRecipe["output"];
export function outputForModality(
  modality: "video",
  projection: UiCapabilityProjection | null,
): VideoGenerationRecipe["output"];
export function outputForModality(
  modality: GenerationModality,
  projection: UiCapabilityProjection | null,
): GenerationRecipe["output"] {
  const scoped = projectionForModality(projection, modality);
  const modeCapability = scoped?.modes[0] ?? null;
  if (modality === "image") {
    const aspects = modeCapability ? aspectOptionsFor(modeCapability) : [FALLBACK_IMAGE_ASPECT];
    const aspect = aspects.includes(FALLBACK_IMAGE_ASPECT)
      ? FALLBACK_IMAGE_ASPECT
      : (aspects[0] ?? FALLBACK_IMAGE_ASPECT);
    const resolutions = modeCapability
      ? resolutionOptionsFor(modeCapability)
      : [FALLBACK_IMAGE_RESOLUTION];
    const resolution = resolutions.includes(FALLBACK_IMAGE_RESOLUTION)
      ? FALLBACK_IMAGE_RESOLUTION
      : (resolutions[0] ?? FALLBACK_IMAGE_RESOLUTION);
    return {
      image: {
        count: 1,
        aspect,
        resolution,
        format: "png",
      },
    };
  }
  const audio = audioControlState(modeCapability?.audioOutput ?? "always", "native");
  const aspects = modeCapability ? aspectOptionsFor(modeCapability) : [FALLBACK_VIDEO_ASPECT];
  const aspect = aspects.includes(FALLBACK_VIDEO_ASPECT)
    ? FALLBACK_VIDEO_ASPECT
    : (aspects[0] ?? FALLBACK_VIDEO_ASPECT);
  const resolutions = modeCapability
    ? resolutionOptionsFor(modeCapability)
    : [FALLBACK_VIDEO_RESOLUTION];
  const resolution = resolutions.includes(FALLBACK_VIDEO_RESOLUTION)
    ? FALLBACK_VIDEO_RESOLUTION
    : (resolutions[0] ?? FALLBACK_VIDEO_RESOLUTION);
  const resolutionEntry =
    modeCapability?.resolutionDurations.find((entry) => entry.resolution === resolution) ??
    modeCapability?.resolutionDurations[0];
  const durations = resolutionEntry?.durationsSec ?? [FALLBACK_VIDEO_DURATION_SEC];
  const durationSec = durations.includes(FALLBACK_VIDEO_DURATION_SEC)
    ? FALLBACK_VIDEO_DURATION_SEC
    : (durations[0] ?? FALLBACK_VIDEO_DURATION_SEC);
  return {
    video: {
      durationSec,
      aspect,
      resolution,
      frameRatePolicy: modeCapability?.frameRatePolicies[0] ?? "provider_native",
      audioIntent: audio.intent,
      format: "mp4",
    },
  };
}

/** D-002 #1: the empty-state draft defaults to video/text with MiniMax-matching defaults. */
export function initialGenerationRecipe(
  modality: GenerationModality = "video",
  projection: UiCapabilityProjection | null = null,
): GenerationRecipe {
  const scoped = projectionForModality(projection, modality);
  const mode = defaultModeFor(scoped, "text") as CreationGenerationMode;
  if (modality === "image") {
    return {
      modality: "image",
      mode,
      prompt: { text: "" },
      inputs: [],
      controls: { promptEnhancement: false },
      selection: { policy: "auto" },
      output: outputForModality("image", projection),
    };
  }
  return {
    modality: "video",
    mode,
    prompt: { text: "" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: outputForModality("video", projection),
  };
}

/**
 * Modality tab switch: prompt, controls, selection and references carry over;
 * the output block is rebuilt for the new modality and the mode falls back to
 * the first supported one. References that the new modality forbids surface
 * as conflicts (with a confirmed-removal flow) — they are never dropped here.
 */
export function retargetRecipeModality(
  recipe: GenerationRecipe,
  modality: GenerationModality,
  projection: UiCapabilityProjection | null,
): GenerationRecipe {
  if (recipe.modality === modality) return recipe;
  const scoped = projectionForModality(projection, modality);
  const mode = defaultModeFor(scoped, recipe.mode) as CreationGenerationMode;
  if (modality === "image") {
    return {
      modality: "image",
      mode,
      prompt: recipe.prompt,
      inputs: recipe.inputs,
      controls: recipe.controls,
      selection: recipe.selection,
      output: outputForModality("image", projection),
    };
  }
  return {
    modality: "video",
    mode,
    prompt: recipe.prompt,
    inputs: recipe.inputs,
    controls: recipe.controls,
    selection: recipe.selection,
    output: outputForModality("video", projection),
  };
}

/* --- Controlled-update helpers ------------------------------------------- */

/**
 * The shared `GenerationRecipe` is a discriminated union; spreading it raw in
 * the component would collapse the union into a non-discriminatable object.
 * These helpers narrow on the modality so every controlled update returns a
 * proper `GenerationRecipe`.
 */

/** Replaces the reference list (already renumbered by the tray helpers). */
export function withRecipeInputs(
  recipe: GenerationRecipe,
  inputs: GenerationRecipeInput[],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, inputs };
  return { ...recipe, inputs };
}

/** Replaces the prompt text, preserving the (optional) negative prompt. */
export function withPromptText(recipe: GenerationRecipe, text: string): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, prompt: { ...recipe.prompt, text } };
  return { ...recipe, prompt: { ...recipe.prompt, text } };
}

export function withRecipeMode(
  recipe: GenerationRecipe,
  mode: CreationGenerationMode,
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, mode };
  return { ...recipe, mode };
}

export function withRecipeControls(
  recipe: GenerationRecipe,
  controls: GenerationRecipe["controls"],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, controls };
  return { ...recipe, controls };
}

export function withRecipeSelection(
  recipe: GenerationRecipe,
  selection: GenerationRecipe["selection"],
): GenerationRecipe {
  if (recipe.modality === "image") return { ...recipe, selection };
  return { ...recipe, selection };
}

/** Patches the video output block; image recipes pass through untouched. */
export function withVideoOutput(
  recipe: GenerationRecipe,
  patch: Partial<VideoGenerationRecipe["output"]["video"]>,
): GenerationRecipe {
  if (recipe.modality !== "video") return recipe;
  return { ...recipe, output: { video: { ...recipe.output.video, ...patch } } };
}

/** Patches the image output block; video recipes pass through untouched. */
export function withImageOutput(
  recipe: GenerationRecipe,
  patch: Partial<ImageGenerationRecipe["output"]["image"]>,
): GenerationRecipe {
  if (recipe.modality !== "image") return recipe;
  return { ...recipe, output: { image: { ...recipe.output.image, ...patch } } };
}

/* --- 20260925 输入卡重设计：@ 提及（引用已上传资产） ---------------------- */

/**
 * Resolves the @-mention trigger from the prompt text and the caret position.
 * A trailing "@" (at the caret, or at the end of the value when the caret is
 * unavailable — jsdom/tests) opens the mention menu; anything else closes it.
 * Returns the "@" index and the insertion caret, or null when closed.
 */
export function resolveMentionCaret(
  value: string,
  selectionStart: number | null | undefined,
): { trigger: number; caret: number } | null {
  const caret =
    typeof selectionStart === "number" && selectionStart > 0 ? selectionStart : value.length;
  if (caret > 0 && value[caret - 1] === "@") return { trigger: caret - 1, caret };
  if (value.endsWith("@")) return { trigger: value.length - 1, caret: value.length };
  return null;
}

/**
 * Replaces the triggering "@" with an `@{label} ` mention token. The mention
 * stays plain prompt text — the referenced media itself rides separately as a
 * recipe input, mirroring the reference screenshot's "@图片1 模仿 @视频1" copy.
 */
export function insertMentionText(
  value: string,
  mention: { trigger: number; caret: number },
  label: string,
): string {
  return `${value.slice(0, mention.trigger)}@${label} ${value.slice(mention.caret)}`;
}

/* --- 20260925 工具栏重设计：模型目录与 @ 资产选项 --------------------------- */

/**
 * One entry of the parent-owned `GET /api/me/catalog` model catalog (D-012:
 * the composer never fetches). `tier: "user"` rows are the connections the
 * user configured themselves; `tier: "system"` rows are the official presets
 * (none shipped yet — the menu shows 暂无模型 until something is listed).
 */
export interface ComposerModelOption {
  providerId: string;
  providerName: string;
  modelName: string;
  name: string;
  kind: string;
  tier: string;
}

/**
 * One library asset the toolbar's @ menu can add as a draft reference. The
 * minimal projection of the parent-owned `GET /api/creation/assets` page —
 * the composer renders the row and reports the pick; role inference and the
 * recipe append stay with the shell (D-012).
 */
export interface ComposerReferenceOption {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
  /** Original upload file name; null for generated outputs. */
  displayName: string | null;
}

/** Catalog entries that serve the draft's modality, provider order preserved. */
export function modelOptionsForModality(
  options: readonly ComposerModelOption[],
  modality: GenerationModality,
): ComposerModelOption[] {
  return options.filter((option) => option.kind === modality);
}

/** Groups modality-scoped catalog options by provider (order-stable). */
export function modelOptionsByProvider(
  options: readonly ComposerModelOption[],
): Array<{ providerId: string; providerName: string; models: ComposerModelOption[] }> {
  const groups: Array<{ providerId: string; providerName: string; models: ComposerModelOption[] }> =
    [];
  const byId = new Map<
    string,
    { providerId: string; providerName: string; models: ComposerModelOption[] }
  >();
  for (const option of options) {
    const existing = byId.get(option.providerId);
    if (existing) {
      existing.models.push(option);
      continue;
    }
    const group = {
      providerId: option.providerId,
      providerName: option.providerName,
      models: [option],
    };
    groups.push(group);
    byId.set(option.providerId, group);
  }
  return groups;
}

/**
 * The catalog entry the draft's pinned selection points at, or null when the
 * selection is auto (or the pinned row vanished from the catalog — the stale
 * pin stays visible through the recipe; the capability conflicts explain it).
 */
export function selectedModelOption(
  recipe: GenerationRecipe,
  options: readonly ComposerModelOption[],
): ComposerModelOption | null {
  const selection = recipe.selection;
  if (selection.policy !== "pinned") return null;
  const { providerId, modelName } = selection;
  return (
    options.find((option) => option.providerId === providerId && option.modelName === modelName) ??
    null
  );
}

/* --- 20260926 模型选择器重设计：家族级选项 ---------------------------------- */

/**
 * One row of the composer's model dropdown: a whole model *family*
 * ("MiniMax H3" / "ComfyUI 图像" / "Seedance 2.5"), never a single
 * capability profile. The recipe still pins a concrete (providerId, modelName)
 * — a family is resolved to the profile serving the draft's mode by
 * `applyFamily` in creationCatalogModel — so the trigger never again shows a
 * raw `comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…` string (20260926
 * 反馈: 模型一栏只显示一个模型总称).
 */
export interface ComposerModelFamilyOption {
  /** Family id — opaque, also what `applyFamily` takes. */
  id: string;
  /** Localized family name (the catalog row's `familyLabel`). */
  label: string;
  /** Locale-neutral fallback used when `label` is empty. */
  fallbackLabel: string;
  /** Every profile of the family for the draft's modality. */
  options: ComposerModelOption[];
}

/**
 * Locale-independent fallback label for a family whose catalog row carries no
 * `familyLabel`: named families read as their slug (`minimax-h3-local` →
 * "minimax h3 local") and a self-registered profile (`providerId:modelName`)
 * as its provider plus the profile's last slug segment. Never a fake brand.
 */
export function composerModelFamilyFallbackLabel(id: string): string {
  const cleaned = id
    .replace(/:/g, " ")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .join(" ");
  return cleaned || id;
}

/** Applies a family option: the localized label when present, else the fallback. */
export function composerModelFamilyLabel(family: ComposerModelFamilyOption): string {
  return family.label.trim() || family.fallbackLabel;
}

/**
 * The dropdown's rows: one per family serving the draft's modality, order
 * preserved from the catalog. Everything a row needs is already resolved by
 * the caller (the api catalog carries `familyId`/`familyProviderName`, and
 * `familyLabel` is the localized family name), so this stays a pure
 * projection the unit tests can drive directly.
 */
export function draftFamilyOptions(
  recipe: GenerationRecipe,
  catalog: readonly CreationModelCatalogEntry[],
): ComposerModelFamilyOption[] {
  const out: ComposerModelFamilyOption[] = [];
  const byId = new Map<string, ComposerModelFamilyOption>();
  for (const entry of catalog) {
    if (entry.capability.modality !== recipe.modality) continue;
    const option: ComposerModelOption = {
      providerId: entry.capability.providerId,
      providerName: entry.familyProviderName,
      modelName: entry.capability.modelName,
      name: entry.familyLabel,
      kind: entry.capability.modality,
      tier: "user",
    };
    const existing = byId.get(entry.familyId);
    if (existing) {
      existing.options.push(option);
      continue;
    }
    const family: ComposerModelFamilyOption = {
      id: entry.familyId,
      label: entry.familyLabel,
      fallbackLabel: composerModelFamilyFallbackLabel(entry.familyId),
      options: [option],
    };
    out.push(family);
    byId.set(entry.familyId, family);
  }
  return out;
}

/**
 * The family the draft's selection or mode resolves to (the dropdown's checked
 * row and its trigger label):
 *   1. the family owning the pinned profile, when it is still offered;
 *   2. otherwise the first family that can serve the draft's mode;
 *   3. otherwise the first family of the modality.
 * Mirrors `familyForRecipe` so the trigger and the menu never disagree.
 */
export function selectedDraftFamily(
  recipe: GenerationRecipe,
  catalog: readonly CreationModelCatalogEntry[],
  families: readonly ComposerModelFamilyOption[],
): ComposerModelFamilyOption | null {
  const selection = recipe.selection;
  if (selection.policy === "pinned") {
    const pinned = families.find((family) =>
      family.options.some(
        (option) =>
          option.providerId === selection.providerId && option.modelName === selection.modelName,
      ),
    );
    if (pinned) return pinned;
  }
  const modesOf = (family: ComposerModelFamilyOption): string[] => [
    ...new Set(
      catalog
        .filter((entry) => entry.familyId === family.id)
        .flatMap((entry) => entry.capability.modes.map((mode) => mode.mode)),
    ),
  ];
  return families.find((family) => modesOf(family).includes(recipe.mode)) ?? families[0] ?? null;
}

/**
 * Toolbar spec trigger text: `16:9 · 1024x1024 · ×2` (image) or
 * `16:9 · 768P · 6s` (video) — the one-line summary image 3's trigger shows.
 */
export function composerSpecTriggerLabel(recipe: GenerationRecipe, adaptiveLabel: string): string {
  if (recipe.modality === "image") {
    const image = recipe.output.image;
    const aspect = image.aspect === "adaptive" ? adaptiveLabel : image.aspect;
    return `${aspect} · ${image.resolution} · ×${image.count}`;
  }
  const video = recipe.output.video;
  const aspect = video.aspect === "adaptive" ? adaptiveLabel : video.aspect;
  return `${aspect} · ${video.resolution} · ${video.durationSec}s`;
}

/** Image count buttons (1–4 per the spec popover); out-of-range counts stay listed. */
export function countChoicesFor(current: number): number[] {
  const base = [1, 2, 3, 4];
  return base.includes(current) ? base : [...base, current].sort((a, b) => a - b);
}

/**
 * 20260926 图片规格对齐即梦: quality prefix of the K ladder tiers —
 * `标清 1.5K` / `高清 2K` / `超清 4K` in the reference panel. Tiers outside
 * the ladder (768P, 1080p, 1024x1024, …) render verbatim with no prefix.
 */
export type ResolutionTierQuality = "standard" | "hd" | "uhd";

export function resolutionTierQuality(resolution: string): ResolutionTierQuality | null {
  switch (resolution.trim().toLowerCase()) {
    case "1.5k":
      return "standard";
    case "2k":
      return "hd";
    case "4k":
      return "uhd";
    default:
      return null;
  }
}

/** `1024x1024 → {width: 1024, height: 1024}`; named sizes (768P, auto, 2K) return null. */
export function parseResolutionSize(resolution: string): { width: number; height: number } | null {
  const match = /^(\d{2,5})x(\d{2,5})$/.exec(resolution.trim());
  if (!match) return null;
  const width = Number.parseInt(match[1] ?? "", 10);
  const height = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { width, height };
}
