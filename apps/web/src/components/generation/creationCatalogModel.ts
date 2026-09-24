/**
 * Catalog-driven composer logic (首页生成卡重设计 2026-09-24).
 *
 * Pure functions over the model catalog (`GET /api/generations/catalog`) and
 * the standard recipe. They fix the three usability gaps of the previous
 * composer:
 *
 *   1. defaults — the draft boots from the chosen model family's recommended,
 *      *legal* values (not format fallbacks waiting for a validate pass);
 *   2. model — the user picks a model family ("MiniMax H3 · 本地"); the recipe
 *      pins the family's concrete profile that serves the current mode, so a
 *      family spanning two workflows (local H3 I2V + Ref2VA) behaves as one
 *      model and every mode of the union is reachable;
 *   3. references — adding a reference assigns the role the mode needs and
 *      advances the mode (text → first frame → first+last → multi-reference)
 *      instead of always appending `reference_image` and raising a conflict.
 *
 * D-009 still holds: nothing is silently dropped — a remap never deletes an
 * input; surplus references surface through the confirmed-removal flow.
 */

import type {
  CreationModelCatalogEntry,
  CreationModelRecommendation,
} from "@/lib/creationModelCatalog";
import type {
  CreationGenerationMode,
  GenerationInputRole,
  GenerationModality,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import {
  type UiCapabilityProjection,
  type UiModeCapability,
  aspectOptionsFor,
  audioControlState,
  initialGenerationRecipe,
  renumberReferenceInputs,
  resolutionOptionsFor,
} from "./creationComposerModel";

/** Presentation order of creation routes. */
export const MODE_ORDER: readonly CreationGenerationMode[] = [
  "text",
  "first",
  "first_last",
  "last",
  "reference",
  "edit",
  "extend",
];

/** Roles the shared recipe schema forbids per modality (generationRecipe.ts). */
const FORBIDDEN_ROLES: Record<GenerationModality, readonly GenerationInputRole[]> = {
  image: ["first_frame", "last_frame", "reference_video", "reference_audio"],
  video: [],
};

/** Role(s) the schema *requires* for a mode — a mode whose requirement is forbidden is unusable. */
const REQUIRED_ROLES: Partial<Record<CreationGenerationMode, readonly GenerationInputRole[]>> = {
  first: ["first_frame"],
  last: ["last_frame"],
  first_last: ["first_frame", "last_frame"],
  edit: ["edit_target"],
};

export interface ModelFamily {
  id: string;
  modality: GenerationModality;
  deployment: CreationModelCatalogEntry["deployment"];
  availability: CreationModelCatalogEntry["availability"];
  recommended: CreationModelRecommendation;
  tierNotes: CreationModelCatalogEntry["tierNotes"];
  entries: CreationModelCatalogEntry[];
  /** Union of usable modes across the family's profiles, in MODE_ORDER. */
  modes: CreationGenerationMode[];
}

export type ReferenceKind = "image" | "video" | "audio";

export interface IncomingReference {
  id: string;
  /** MIME type (`image/png`) or bare media kind (`image`). */
  mediaType: string;
}

function usableMode(modality: GenerationModality, mode: UiModeCapability): boolean {
  if (!MODE_ORDER.includes(mode.mode)) return false;
  const forbidden = FORBIDDEN_ROLES[modality];
  const required = REQUIRED_ROLES[mode.mode] ?? [];
  if (required.some((role) => forbidden.includes(role))) return false;
  if (mode.mode === "reference") {
    return mode.inputRoles.some(
      (entry) => entry.role.startsWith("reference_") && !forbidden.includes(entry.role),
    );
  }
  return true;
}

/** Modes of one profile the composer can actually offer. */
export function usableModesOf(capability: UiCapabilityProjection): UiModeCapability[] {
  return capability.modes.filter((mode) => usableMode(capability.modality, mode));
}

const AVAILABILITY_ORDER = { connected: 0, degraded: 1, unavailable: 2 } as const;

/** Model families for a modality, in catalog order (connected + best rank first). */
export function modelFamilies(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): ModelFamily[] {
  const families = new Map<string, ModelFamily>();
  for (const entry of catalog) {
    if (entry.capability.modality !== modality) continue;
    const existing = families.get(entry.familyId);
    if (existing) {
      existing.entries.push(entry);
      if (AVAILABILITY_ORDER[entry.availability] < AVAILABILITY_ORDER[existing.availability]) {
        existing.availability = entry.availability;
      }
    } else {
      families.set(entry.familyId, {
        id: entry.familyId,
        modality,
        deployment: entry.deployment,
        availability: entry.availability,
        recommended: entry.recommended,
        tierNotes: entry.tierNotes,
        entries: [entry],
        modes: [],
      });
    }
  }
  for (const family of families.values()) {
    const modes = new Set(
      family.entries.flatMap((entry) => usableModesOf(entry.capability).map((mode) => mode.mode)),
    );
    family.modes = MODE_ORDER.filter((mode) => modes.has(mode));
  }
  return [...families.values()];
}

/** Union of usable modes across every family of the modality. */
export function modesForModality(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): CreationGenerationMode[] {
  const modes = new Set(modelFamilies(catalog, modality).flatMap((family) => family.modes));
  return MODE_ORDER.filter((mode) => modes.has(mode));
}

/** The family's profile that serves `mode` (null when the family lacks it). */
export function entryForMode(
  family: ModelFamily,
  mode: CreationGenerationMode,
): CreationModelCatalogEntry | null {
  return (
    family.entries.find((entry) =>
      usableModesOf(entry.capability).some((candidate) => candidate.mode === mode),
    ) ?? null
  );
}

/** Family the recipe is aimed at: the pinned profile's family, else the best one serving the mode. */
export function familyForRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): ModelFamily | null {
  const families = modelFamilies(catalog, recipe.modality);
  const selection = recipe.selection;
  if (selection.policy === "pinned") {
    const pinned = families.find((family) =>
      family.entries.some(
        (entry) =>
          entry.capability.providerId === selection.providerId &&
          entry.capability.modelName === selection.modelName,
      ),
    );
    if (pinned) return pinned;
  }
  return families.find((family) => family.modes.includes(recipe.mode)) ?? families[0] ?? null;
}

/** Capability projection the composer renders for the recipe. */
export function capabilityForRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): UiCapabilityProjection | null {
  const family = familyForRecipe(catalog, recipe);
  if (!family) return null;
  return (entryForMode(family, recipe.mode) ?? family.entries[0])?.capability ?? null;
}

function pick<T>(options: readonly T[], ...candidates: (T | undefined)[]): T | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && options.includes(candidate)) return candidate;
  }
  return options[0];
}

function nearest(options: readonly number[], wanted: number): number | undefined {
  return [...options].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0];
}

/**
 * Conforms the output block to a mode capability. Keeps every legal current
 * value; an illegal value moves to the family's recommendation, then to the
 * first legal value (durations snap to the nearest legal one).
 */
export function conformOutput(
  recipe: GenerationRecipe,
  mode: UiModeCapability,
  recommended: CreationModelRecommendation,
): GenerationRecipe {
  const aspects = aspectOptionsFor(mode);
  const resolutions = resolutionOptionsFor(mode);
  if (recipe.modality === "image") {
    const image = recipe.output.image;
    return {
      ...recipe,
      output: {
        image: {
          ...image,
          aspect: pick(aspects, image.aspect, recommended.aspect) ?? image.aspect,
          resolution:
            pick(resolutions, image.resolution, recommended.resolution) ?? image.resolution,
        },
      },
    };
  }
  const video = recipe.output.video;
  const aspect = pick(aspects, video.aspect, recommended.aspect) ?? video.aspect;
  const resolution =
    pick(resolutions, video.resolution, recommended.resolution) ?? video.resolution;
  const durations =
    mode.resolutionDurations.find((entry) => entry.resolution === resolution)?.durationsSec ?? [];
  const durationSec = durations.includes(video.durationSec)
    ? video.durationSec
    : recommended.durationSec !== undefined && durations.includes(recommended.durationSec)
      ? recommended.durationSec
      : (nearest(durations, video.durationSec) ?? video.durationSec);
  return {
    ...recipe,
    controls: {
      ...recipe.controls,
      economyMode: recipe.controls.economyMode && mode.economyMode ? true : undefined,
    },
    output: {
      video: {
        ...video,
        aspect,
        resolution,
        durationSec,
        frameRatePolicy:
          pick(mode.frameRatePolicies, video.frameRatePolicy) ?? video.frameRatePolicy,
        audioIntent: audioControlState(mode.audioOutput, video.audioIntent).intent,
      },
    },
  };
}

/** Pins the family's profile for the recipe's mode and conforms the output to it. */
function settle(recipe: GenerationRecipe, family: ModelFamily): GenerationRecipe {
  const entry = entryForMode(family, recipe.mode);
  if (!entry) return recipe;
  const modeCapability = entry.capability.modes.find((mode) => mode.mode === recipe.mode);
  if (!modeCapability) return recipe;
  const pinned: GenerationRecipe = {
    ...recipe,
    selection: {
      policy: "pinned",
      providerId: entry.capability.providerId,
      modelName: entry.capability.modelName,
    },
  } as GenerationRecipe;
  const conformed = conformOutput(pinned, modeCapability, family.recommended);
  if (conformed.controls.economyMode === undefined) {
    const { economyMode: _drop, ...controls } = conformed.controls;
    return { ...conformed, controls } as GenerationRecipe;
  }
  return conformed;
}

/** Media kind of an input: its role says it, except `edit_target` (a video). */
export function referenceKindOf(
  input: Pick<GenerationRecipeInput, "role" | "label">,
): ReferenceKind {
  const label = input.label ?? "";
  if (label.startsWith("video")) return "video";
  if (label.startsWith("audio")) return "audio";
  if (label.startsWith("image")) return "image";
  switch (input.role) {
    case "reference_video":
    case "edit_target":
      return "video";
    case "reference_audio":
      return "audio";
    default:
      return "image";
  }
}

export function referenceKindOfMedia(mediaType: string): ReferenceKind {
  if (mediaType.startsWith("video")) return "video";
  if (mediaType.startsWith("audio")) return "audio";
  return "image";
}

function referenceRoleFor(kind: ReferenceKind): GenerationInputRole {
  return kind === "video"
    ? "reference_video"
    : kind === "audio"
      ? "reference_audio"
      : "reference_image";
}

/**
 * Re-assigns roles for a new mode, preserving order. Never deletes: inputs
 * the mode cannot take keep a role that surfaces through the conflict +
 * confirmed-removal flow (D-009).
 */
export function remapInputsForMode(
  inputs: readonly GenerationRecipeInput[],
  mode: CreationGenerationMode,
): GenerationRecipeInput[] {
  const ordered = [...inputs].sort((a, b) => a.ordinal - b.ordinal);
  if (mode === "text") return renumberReferenceInputs(ordered);
  const frameSlots: GenerationInputRole[] =
    mode === "first"
      ? ["first_frame"]
      : mode === "last"
        ? ["last_frame"]
        : mode === "first_last"
          ? ["first_frame", "last_frame"]
          : [];
  let editTaken = false;
  const remapped = ordered.map((input) => {
    const kind = referenceKindOf(input);
    let role: GenerationInputRole = referenceRoleFor(kind);
    if (kind === "image" && frameSlots.length > 0) {
      role = frameSlots.shift() ?? role;
    } else if ((mode === "edit" || mode === "extend") && kind === "video" && !editTaken) {
      role = "edit_target";
      editTaken = true;
    }
    return role === input.role ? input : { ...input, role };
  });
  // Two inputs of the same version may now collide on (version, role); keep the first.
  const seen = new Set<string>();
  return renumberReferenceInputs(
    remapped.filter((input) => {
      const key = `${input.mediaVersionId}:${input.role}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}

/** The recommended starting draft for a modality (keeps prompt/controls of `base`). */
export function recommendedRecipe(
  catalog: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
  base?: GenerationRecipe,
): GenerationRecipe {
  const fresh = initialGenerationRecipe(modality);
  const family = modelFamilies(catalog, modality)[0];
  const seeded: GenerationRecipe = base
    ? ({ ...fresh, prompt: base.prompt, controls: base.controls } as GenerationRecipe)
    : fresh;
  if (!family) return seeded;
  const mode = family.modes.includes("text") ? "text" : (family.modes[0] ?? seeded.mode);
  const recommended =
    seeded.modality === "video"
      ? ({
          ...seeded,
          mode,
          output: {
            video: {
              ...seeded.output.video,
              aspect: family.recommended.aspect,
              resolution: family.recommended.resolution,
              durationSec: family.recommended.durationSec ?? seeded.output.video.durationSec,
            },
          },
        } as GenerationRecipe)
      : ({
          ...seeded,
          mode,
          output: {
            image: {
              ...seeded.output.image,
              aspect: family.recommended.aspect,
              resolution: family.recommended.resolution,
            },
          },
        } as GenerationRecipe);
  return settle(recommended, family);
}

/** Modality switch: references carry over and are remapped; defaults follow the new family. */
export function switchModality(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  modality: GenerationModality,
): GenerationRecipe {
  if (recipe.modality === modality) return recipe;
  const next = recommendedRecipe(catalog, modality, recipe);
  if (recipe.inputs.length === 0) return next;
  return applyMode(
    catalog,
    { ...next, inputs: recipe.inputs } as GenerationRecipe,
    inferModeForInputs(catalog, next, recipe.inputs),
  );
}

/** Model family pick: pins the family's profile for the (still-supported) mode. */
export function applyFamily(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  familyId: string,
): GenerationRecipe {
  const family = modelFamilies(catalog, recipe.modality).find((entry) => entry.id === familyId);
  if (!family) return recipe;
  const mode = family.modes.includes(recipe.mode) ? recipe.mode : (family.modes[0] ?? recipe.mode);
  const inputs = mode === recipe.mode ? recipe.inputs : remapInputsForMode(recipe.inputs, mode);
  return settle({ ...recipe, mode, inputs } as GenerationRecipe, family);
}

/**
 * Creation-route pick. Stays on the current family when it serves the mode,
 * otherwise moves to the best family that does; references are remapped.
 */
export function applyMode(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  mode: CreationGenerationMode,
): GenerationRecipe {
  const current = familyForRecipe(catalog, recipe);
  const family = current?.modes.includes(mode)
    ? current
    : modelFamilies(catalog, recipe.modality).find((candidate) => candidate.modes.includes(mode));
  const remapped = {
    ...recipe,
    mode,
    inputs: remapInputsForMode(recipe.inputs, mode),
  } as GenerationRecipe;
  return family ? settle(remapped, family) : remapped;
}

/** Best mode for a set of references under the recipe's family (or any family). */
function inferModeForInputs(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  inputs: readonly GenerationRecipeInput[],
): CreationGenerationMode {
  const family = familyForRecipe(catalog, recipe);
  const available = family?.modes ?? modesForModality(catalog, recipe.modality);
  const kinds = inputs.map((input) => referenceKindOf(input));
  const images = kinds.filter((kind) => kind === "image").length;
  const others = kinds.length - images;
  if (kinds.length === 0) return available.includes("text") ? "text" : recipe.mode;
  const wanted: CreationGenerationMode[] =
    others > 0
      ? ["reference", "edit", "extend"]
      : images === 1
        ? ["first", "reference"]
        : images === 2
          ? ["first_last", "reference"]
          : ["reference"];
  return wanted.find((mode) => available.includes(mode)) ?? recipe.mode;
}

/**
 * Adds references. With an explicit `slotRole` (a frame slot the user
 * clicked) the input takes that role, replacing a single-slot occupant;
 * otherwise the draft advances to the mode that fits the new reference set
 * (text → first frame → first+last → multi-reference) and roles follow it.
 */
export function addReferences(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
  items: readonly IncomingReference[],
  slotRole?: GenerationInputRole,
): GenerationRecipe {
  if (items.length === 0) return recipe;
  const ordered = [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal);
  const incoming: GenerationRecipeInput[] = items.map((item, index) => ({
    mediaVersionId: item.id,
    role: slotRole ?? referenceRoleFor(referenceKindOfMedia(item.mediaType)),
    ordinal: ordered.length + index,
    label: item.mediaType,
    frozenHash: `client-pending:${item.id}`,
  }));
  const singleSlot = slotRole && ["first_frame", "last_frame", "edit_target"].includes(slotRole);
  const kept = singleSlot ? ordered.filter((input) => input.role !== slotRole) : ordered;
  const identities = new Set(kept.map((input) => `${input.mediaVersionId}:${input.role}`));
  const merged = renumberReferenceInputs([
    ...kept,
    ...incoming.filter((input) => !identities.has(`${input.mediaVersionId}:${input.role}`)),
  ]);
  if (catalog.length === 0) return { ...recipe, inputs: merged } as GenerationRecipe;
  if (slotRole) {
    const family = familyForRecipe(catalog, recipe);
    const withInputs = { ...recipe, inputs: merged } as GenerationRecipe;
    return family ? settle(withInputs, family) : withInputs;
  }
  // Frame modes keep filling their empty frame slots before advancing.
  const frameMode =
    recipe.mode === "first_last" || recipe.mode === "first" || recipe.mode === "last";
  const imageOnly = items.every((item) => referenceKindOfMedia(item.mediaType) === "image");
  if (frameMode && imageOnly) {
    const family = familyForRecipe(catalog, recipe);
    const nextMode =
      merged.filter((input) => referenceKindOf(input) === "image").length >= 2 &&
      recipe.mode !== "first_last" &&
      family?.modes.includes("first_last")
        ? "first_last"
        : recipe.mode;
    const probe = applyMode(catalog, { ...recipe, inputs: merged } as GenerationRecipe, nextMode);
    const capability = capabilityForRecipe(catalog, probe);
    const modeCapability = capability?.modes.find((mode) => mode.mode === probe.mode);
    const fits =
      modeCapability !== undefined && probe.inputs.length <= modeCapability.maxMixedInputs;
    if (fits) return probe;
  }
  const mode = inferModeForInputs(catalog, recipe, merged);
  return applyMode(catalog, { ...recipe, inputs: merged } as GenerationRecipe, mode);
}

/** After a removal: an emptied frame/reference route falls back to the text route. */
export function reconcileAfterRemoval(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): GenerationRecipe {
  if (recipe.inputs.length > 0 || recipe.mode === "text") return recipe;
  const family = familyForRecipe(catalog, recipe);
  if (!family?.modes.includes("text")) return recipe;
  return applyMode(catalog, recipe, "text");
}

/** Reference slot plan the composer renders for the current mode. */
export interface ReferenceSlotPlan {
  /** Fixed single slots (frames / edit target), in display order. */
  frames: GenerationInputRole[];
  /** Free-form reference pool: accepted kinds + total capacity (0 = none). */
  pool: { kinds: ReferenceKind[]; max: number };
}

export function referenceSlotPlan(mode: UiModeCapability | null): ReferenceSlotPlan {
  if (!mode) return { frames: [], pool: { kinds: [], max: 0 } };
  const frames = (["first_frame", "last_frame", "edit_target"] as const).filter((role) =>
    mode.inputRoles.some((entry) => entry.role === role && entry.max > 0),
  );
  const poolRoles = mode.inputRoles.filter((entry) => entry.role.startsWith("reference_"));
  const kinds = poolRoles.map((entry) =>
    entry.role === "reference_video"
      ? "video"
      : entry.role === "reference_audio"
        ? "audio"
        : "image",
  ) as ReferenceKind[];
  const max = Math.min(
    mode.maxMixedInputs,
    poolRoles.reduce((sum, entry) => sum + entry.max, 0),
  );
  return { frames: [...frames], pool: { kinds, max } };
}

/** `accept` attribute for an upload that feeds the given kinds. */
export function acceptForKinds(kinds: readonly ReferenceKind[]): string {
  return (kinds.length > 0 ? kinds : (["image"] as ReferenceKind[]))
    .map((kind) => `${kind}/*`)
    .join(",");
}

/**
 * A draft restored from storage may pin a profile the catalog no longer
 * offers, or predate a profile change. Keep everything the user wrote and
 * attached; re-pin and conform onto the current matrix (or the family's
 * recommendation when its model is gone).
 */
export function reconcileWithCatalog(
  catalog: readonly CreationModelCatalogEntry[],
  recipe: GenerationRecipe,
): GenerationRecipe {
  if (catalog.length === 0) return recipe;
  const selection = recipe.selection;
  const pinnedKnown =
    selection.policy !== "pinned" ||
    catalog.some(
      (entry) =>
        entry.capability.providerId === selection.providerId &&
        entry.capability.modelName === selection.modelName,
    );
  const family = pinnedKnown ? familyForRecipe(catalog, recipe) : null;
  if (family?.modes.includes(recipe.mode)) return applyMode(catalog, recipe, recipe.mode);
  const base = recommendedRecipe(catalog, recipe.modality, recipe);
  if (recipe.inputs.length === 0) return base;
  return applyMode(
    catalog,
    { ...base, inputs: recipe.inputs } as GenerationRecipe,
    inferModeForInputs(catalog, base, recipe.inputs),
  );
}
