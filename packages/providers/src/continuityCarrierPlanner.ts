import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GenerationMode,
  type MaterialManifest,
  MaterialManifestSchema,
  type MaterialModality,
  type MaterialRef,
  type MaterialSemanticRole,
  type ProductionErrorCode,
  checkModeMaterialCompatibility,
  validateCapabilityProfile,
  validateMaterialManifest,
} from "@markartland/shared";
import { z } from "zod";

/**
 * B-05 — the pure CarrierPlan decision (design D-009).
 *
 * Carrier planning separates the logical reference closure (`MaterialManifest`)
 * from the provider carrier that transports it: one request either rides
 * reference materials, a validated keyframe, or text. Planning is a pure
 * function of the manifest, the `CapabilityProfile` and at most one validated
 * keyframe — no DB, no filesystem, no network, no vendor-name branching, no
 * clock, no randomness.
 *
 * Decision order (D-009):
 * 1. a declared reference mode carries the semantic materials directly when the
 *    whole required closure fits the profile capacity (style/scene/character/
 *    prop all ride as reference images);
 * 2. otherwise a keyframe that passed the storyboard quality gate and whose
 *    subjectIds cover every required subject carries the closure as `first`, or
 *    as `first_last` when a last frame is required as well;
 * 3. otherwise a shot with no required media rides `text`;
 * 4. otherwise planning fails with a stable code. A shot with required visual
 *    subjects is never downgraded to text.
 *
 * `accountEnabled`/`health` admission belongs to profileResolver
 * (`account_not_configured`, `health_unknown`, …): planner input is an already
 * admitted profile, and only declared modes, `exclusiveModePairs` and capacity
 * are enforced here.
 *
 * `exclusiveModePairs` can never be violated, by construction: a plan rides
 * exactly one mode, and the two shapes that would mix carriers (generic
 * reference material next to a first/last frame) are rejected both by
 * `checkModeMaterialCompatibility` and by the frame discharge rule, so the
 * planner emits a reference carrier or a frame carrier, never both. The final
 * legality check is the fail-closed backstop of that rule.
 *
 * `edit`/`extend` intents stay outside this planner: a motion reference is a
 * generic media reference for mode-selection purposes and therefore rides a
 * reference mode here, while the edit/extend decision itself belongs to the
 * generation group (D-012).
 */

// ---------------------------------------------------------------------------
// Failure codes — D-009 / D-017 share these across page, Agent and batch
// ---------------------------------------------------------------------------

/**
 * Stable planner failure codes (design 失败语义 table):
 * - `reference_unavailable`: a required material has no readable media/hash.
 * - `reference_capacity_insufficient`: the required closure does not fit the
 *   profile capacity and no qualified keyframe carrier exists (a profile with
 *   no reference mode has zero reference capacity).
 * - `invalid_input`: structurally impossible input (schema violations, a
 *   gate-passed carrier with no body, a required first frame that contradicts
 *   the validated keyframe, or a manifest no declared mode can express).
 */
export const CARRIER_PLAN_FAILURE_CODES = [
  "invalid_input",
  "reference_unavailable",
  "reference_capacity_insufficient",
] as const;
export type CarrierPlanFailureCode = (typeof CARRIER_PLAN_FAILURE_CODES)[number];

/**
 * Bridge into the closed shared `ProductionErrorCode` space: `ProductionResult`
 * cannot express continuity admission codes, so a consumer that must return one
 * (the production compiler) maps through this. Required-material overflow was
 * already reported as `reference_unavailable` before D-009, so that mapping is
 * the stable one.
 */
const PRODUCTION_CODE_BY_FAILURE: Record<CarrierPlanFailureCode, ProductionErrorCode> = {
  invalid_input: "invalid_input",
  reference_unavailable: "reference_unavailable",
  reference_capacity_insufficient: "reference_unavailable",
};

// ---------------------------------------------------------------------------
// Carrier contract
// ---------------------------------------------------------------------------

/**
 * A storyboard keyframe offered as a first-frame carrier. `gatePassed` is the
 * storyboard quality gate verdict — a keyframe that did not pass never carries
 * anything. At least one of `contentHash`/`imagePath` must identify the body: a
 * gate-passed carrier without either could not be frozen into a snapshot
 * (D-013), so it is rejected as `invalid_input` instead of being planned.
 */
export const ContinuityKeyframeCandidateSchema = z
  .object({
    storyboardId: z.string().min(1).max(128),
    contentHash: z.string().min(1).max(256).optional(),
    imagePath: z.string().min(1).max(2000).optional(),
    subjectIds: z.array(z.string().min(1).max(128)).max(50).default([]),
    gatePassed: z.boolean(),
  })
  .strict();
export type ContinuityKeyframeCandidate = z.infer<typeof ContinuityKeyframeCandidateSchema>;

/** Planner input. The wrapper stays open so adapters may pass extra context. */
export const ContinuityCarrierPlannerInputSchema = z.object({
  manifest: MaterialManifestSchema,
  profile: CapabilityProfileSchema,
  keyframe: ContinuityKeyframeCandidateSchema.optional(),
});
export type ContinuityCarrierPlannerInput = z.input<typeof ContinuityCarrierPlannerInputSchema>;

/** How one required subject is carried by the planned request. */
export type CarrierCoverage =
  | { subjectId: string; kind: "material"; materialId: string }
  | {
      subjectId: string;
      kind: "keyframe";
      /** Storyboard the validated keyframe belongs to. */
      keyframeId: string;
      /** Manifest material bound to that keyframe body, when the manifest carries it. */
      materialId?: string;
    };

export const CARRIER_REDUCTION_REASONS = [
  "missing_content_hash",
  "over_capacity",
  "not_carried_by_reference_mode",
  "not_carried_by_frame_mode",
  "text_mode_carries_no_media",
] as const;
export type CarrierReductionReason = (typeof CARRIER_REDUCTION_REASONS)[number];

/** One dropped optional material. Required material is never reduced (D-009). */
export interface CarrierPlanReduction {
  materialId: string;
  reason: CarrierReductionReason;
  message: string;
}

/** Why the frame carrier was not usable — reported in failure details. */
export const FRAME_CARRIER_REJECTION_REASONS = [
  "frame_mode_not_declared",
  "no_gate_passed_keyframe",
  "keyframe_does_not_cover_required_subjects",
  "required_material_has_no_subject_to_cover",
  "frame_carrier_cannot_cover_audio_material",
  "frame_mode_capacity_insufficient",
  "frame_mode_shape_illegal",
  "required_first_frame_conflicts_with_keyframe",
] as const;
export type FrameCarrierRejectionReason = (typeof FRAME_CARRIER_REJECTION_REASONS)[number];

/** Why the reference carrier was not usable — reported in failure details. */
export const REFERENCE_CARRIER_REJECTION_REASONS = [
  "reference_mode_not_declared",
  "no_media_material",
  "required_frame_material_not_reference_carried",
  "required_reference_exceeds_capacity",
  "reference_shape_illegal",
] as const;
export type ReferenceCarrierRejectionReason = (typeof REFERENCE_CARRIER_REJECTION_REASONS)[number];

/** The validated keyframe that rides the first-frame slot. */
export interface ContinuityKeyframeCarrier {
  storyboardId: string;
  /** A planned keyframe is always the FIRST frame; a previous last frame rides as a material. */
  role: "first_frame";
  contentHash?: string;
  imagePath?: string;
  subjectIds: string[];
  /** Manifest material with the same body, when the manifest already carries it. */
  materialId?: string;
}

export interface ContinuityCarrierPlan {
  /** One of `profile.modes` — never a mode the profile did not declare. */
  mode: GenerationMode;
  keyframeCarrierUsed: boolean;
  /** Present exactly when `keyframeCarrierUsed`. */
  keyframeCarrier: ContinuityKeyframeCarrier | null;
  /** Ordered manifest material ids this request keeps (`order`, then materialId). */
  selectedMaterialIds: string[];
  /** Required subjectId → the carrier that covers it. */
  coverage: Record<string, CarrierCoverage>;
  /** Optional material dropped for a stated reason; must reach snapshot and UI. */
  optionalReductions: CarrierPlanReduction[];
  /** Required materials carried by the keyframe instead of a reference of their own. */
  dischargedByKeyframe: string[];
  preservedConstraints: string[];
}

export interface ContinuityCarrierPlanFailure {
  ok: false;
  code: CarrierPlanFailureCode;
  /** Same failure expressed in the shared closed error-code space. */
  productionCode: ProductionErrorCode;
  message: string;
  /** D-009 failure table: none of these is bypassable by confirmation. */
  recoverable: false;
  details: Record<string, unknown>;
}

export type ContinuityCarrierPlanResult =
  | { ok: true; value: ContinuityCarrierPlan }
  | ContinuityCarrierPlanFailure;

// ---------------------------------------------------------------------------
// Mode capability groups
// ---------------------------------------------------------------------------

/**
 * H3-style deployments publish the same carrier capabilities as the
 * frame/reference deployment bindings `fl2va`/`ref2va` instead of
 * `first`/`first_last`/`reference`. Both spellings admit the carrier; the
 * planner returns the id the profile itself declares, so the result is always
 * one of `profile.modes`.
 */
const REFERENCE_MODE_PREFERENCE: readonly GenerationMode[] = ["reference", "ref2va"];
const FIRST_FRAME_MODE_PREFERENCE: readonly GenerationMode[] = ["first", "fl2va"];
const FIRST_LAST_MODE_PREFERENCE: readonly GenerationMode[] = ["first_last", "fl2va"];
const TEXT_MODE_PREFERENCE: readonly GenerationMode[] = ["text"];

const FRAME_ROLES: ReadonlySet<MaterialSemanticRole> = new Set<MaterialSemanticRole>([
  "first_frame",
  "last_frame",
]);

function pickMode(
  profile: CapabilityProfile,
  preference: readonly GenerationMode[],
): GenerationMode | undefined {
  return preference.find((mode) => profile.modes.includes(mode));
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

type CapacityCounts = Record<MaterialModality, number>;

function emptyCounts(): CapacityCounts {
  return { image: 0, video: 0, audio: 0, text: 0 };
}

/** Text never consumes provider reference capacity. */
function capacityFor(profile: CapabilityProfile, modality: MaterialModality): number {
  if (modality === "image") return profile.constraints.maxImages;
  if (modality === "video") return profile.constraints.maxVideos;
  if (modality === "audio") return profile.constraints.maxAudios;
  return Number.POSITIVE_INFINITY;
}

function fitsCapacity(
  profile: CapabilityProfile,
  counts: CapacityCounts,
  modality: "image" | "video" | "audio",
): boolean {
  const total = counts.image + counts.video + counts.audio;
  return (
    counts[modality] < capacityFor(profile, modality) &&
    total < profile.constraints.maxTotalReferences
  );
}

function sortByOrder(materials: readonly MaterialRef[]): MaterialRef[] {
  return [...materials].sort(
    (a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId),
  );
}

function reduction(
  materialId: string,
  reason: CarrierReductionReason,
  message: string,
): CarrierPlanReduction {
  return { materialId, reason, message };
}

function failure(
  code: CarrierPlanFailureCode,
  message: string,
  details: Record<string, unknown>,
): ContinuityCarrierPlanFailure {
  return {
    ok: false,
    code,
    productionCode: PRODUCTION_CODE_BY_FAILURE[code],
    message,
    recoverable: false,
    details,
  };
}

/**
 * Check-only stand-in for a keyframe that is not (yet) a manifest material:
 * the shared compatibility check speaks `MaterialRef`, so the frame slot must be
 * present in the set it validates. It never leaves the planner — consumers get
 * `keyframeCarrier` instead.
 */
function checkOnlyFrameRef(keyframe: ContinuityKeyframeCandidate): MaterialRef {
  const ref: MaterialRef = {
    materialId: keyframe.storyboardId,
    modality: "image",
    semanticRole: "first_frame",
    subjectIds: [...keyframe.subjectIds],
    required: true,
    order: 0,
  };
  if (keyframe.contentHash !== undefined) ref.contentHash = keyframe.contentHash;
  return ref;
}

/**
 * Required subjectId → the carrier that covers it. Precedence is fixed:
 * a selected semantic material (identity/scene/prop/style…) wins, then the
 * validated keyframe, then a selected frame-role material. The map is inserted
 * in sorted subjectId order so two identical inputs always compare equal.
 */
function buildCoverage(input: {
  requiredSubjects: readonly string[];
  selected: readonly MaterialRef[];
  keyframeCarrier: ContinuityKeyframeCarrier | null;
}): Record<string, CarrierCoverage> {
  const coverage: Record<string, CarrierCoverage> = {};
  for (const subjectId of input.requiredSubjects) {
    const material = input.selected.find(
      (item) => !FRAME_ROLES.has(item.semanticRole) && item.subjectIds.includes(subjectId),
    );
    if (material) {
      coverage[subjectId] = { subjectId, kind: "material", materialId: material.materialId };
      continue;
    }
    const carrier = input.keyframeCarrier;
    if (carrier?.subjectIds.includes(subjectId)) {
      coverage[subjectId] = {
        subjectId,
        kind: "keyframe",
        keyframeId: carrier.storyboardId,
        ...(carrier.materialId !== undefined ? { materialId: carrier.materialId } : {}),
      };
      continue;
    }
    const frameMaterial = input.selected.find((item) => item.subjectIds.includes(subjectId));
    if (frameMaterial) {
      coverage[subjectId] = { subjectId, kind: "material", materialId: frameMaterial.materialId };
    }
  }
  return coverage;
}

function preservedConstraints(profile: CapabilityProfile, mode: GenerationMode): string[] {
  return [
    "required material is never reduced; only optional material may be reduced",
    "reference and first/last frame carriers are never mixed in one request",
    "a shot with required visual subjects is never downgraded to text",
    "optional reductions are reported here so they can enter the snapshot and the UI diagnostics",
    `carrier mode ${mode} is declared by profile ${profile.profileId}`,
  ];
}

// ---------------------------------------------------------------------------
// Carrier paths
// ---------------------------------------------------------------------------

interface CarrierPathInput {
  profile: CapabilityProfile;
  /** Manifest materials sorted by `order`, then materialId. */
  ordered: readonly MaterialRef[];
  /** Required materials that ride on a non-text modality. */
  requiredMedia: readonly MaterialRef[];
  textMaterials: readonly MaterialRef[];
  keyframe: ContinuityKeyframeCandidate | undefined;
}

type ReferencePathResult =
  | { ok: true; mode: GenerationMode; selected: MaterialRef[]; reductions: CarrierPlanReduction[] }
  | { ok: false; reason: ReferenceCarrierRejectionReason };

/**
 * Reference carrier: every required material rides as its own reference image/
 * video/audio and the entire required closure must fit capacity before an
 * optional material may take a slot — required material is admitted first even
 * when an optional item appears earlier in manifest order (the final selection
 * is sorted back to manifest order so provider numbering stays stable).
 */
function planReferenceCarrier(input: CarrierPathInput): ReferencePathResult {
  const { profile, ordered, requiredMedia, textMaterials } = input;
  const mode = pickMode(profile, REFERENCE_MODE_PREFERENCE);
  if (!mode) return { ok: false, reason: "reference_mode_not_declared" };
  if (!ordered.some((material) => material.modality !== "text")) {
    // Reference modes must carry at least one media reference; a text-only
    // manifest has nothing to put in the reference slots.
    return { ok: false, reason: "no_media_material" };
  }
  if (requiredMedia.some((material) => FRAME_ROLES.has(material.semanticRole))) {
    // Reference modes must not carry first/last frames (D-009), so a required
    // frame material can never be discharged here.
    return { ok: false, reason: "required_frame_material_not_reference_carried" };
  }

  const counts = emptyCounts();
  for (const material of requiredMedia) {
    if (material.modality === "text") continue;
    if (!fitsCapacity(profile, counts, material.modality)) {
      return { ok: false, reason: "required_reference_exceeds_capacity" };
    }
    counts[material.modality] += 1;
  }

  const reductions: CarrierPlanReduction[] = [];
  const admittedOptional: MaterialRef[] = [];
  // Deterministic optional-admission rule: optional media materials are offered
  // to the remaining capacity in (`order`, materialId) sequence, so an earlier
  // optional material always wins the last slot; every optional material that
  // does not fit is reduced with a stable reason instead of being dropped
  // silently.
  for (const material of ordered.filter((item) => !item.required)) {
    if (material.modality === "text") continue;
    if (material.contentHash === undefined) {
      reductions.push(
        reduction(
          material.materialId,
          "missing_content_hash",
          "optional material has no content hash and cannot be sent",
        ),
      );
      continue;
    }
    if (FRAME_ROLES.has(material.semanticRole)) {
      reductions.push(
        reduction(
          material.materialId,
          "not_carried_by_reference_mode",
          `${mode} mode must not mix first/last frames into reference materials`,
        ),
      );
      continue;
    }
    if (!fitsCapacity(profile, counts, material.modality)) {
      reductions.push(
        reduction(
          material.materialId,
          "over_capacity",
          `optional ${material.modality} reference exceeds profile capacity`,
        ),
      );
      continue;
    }
    counts[material.modality] += 1;
    admittedOptional.push(material);
  }

  const selected = sortByOrder([...requiredMedia, ...admittedOptional, ...textMaterials]);
  const legality = checkModeMaterialCompatibility(mode, selected);
  if (!legality.ok) return { ok: false, reason: "reference_shape_illegal" };
  return { ok: true, mode, selected, reductions };
}

type FramePathResult =
  | {
      ok: true;
      mode: GenerationMode;
      selected: MaterialRef[];
      discharged: string[];
      carrier: ContinuityKeyframeCarrier;
    }
  | { ok: false; reason: FrameCarrierRejectionReason };

/**
 * Frame carrier: only a gate-passed keyframe whose subjectIds cover every
 * required subject may carry the closure, and it may only do so when nothing
 * the keyframe cannot prove has to ride. Required reference materials whose
 * subjects the keyframe covers are discharged (reported, never silently
 * dropped); a required material with no subject, or an audio reference, cannot
 * be proven covered and therefore rejects the frame path.
 */
function planFrameCarrier(
  input: CarrierPathInput & { requiredSubjects: readonly string[] },
): FramePathResult {
  const { profile, keyframe, requiredMedia, textMaterials, requiredSubjects } = input;
  if (!keyframe || !keyframe.gatePassed) {
    return { ok: false, reason: "no_gate_passed_keyframe" };
  }
  const requiredLastFrames = requiredMedia.filter(
    (material) => material.semanticRole === "last_frame",
  );
  const requiredFirstFrames = requiredMedia.filter(
    (material) => material.semanticRole === "first_frame",
  );
  const mode =
    requiredLastFrames.length > 0
      ? pickMode(profile, FIRST_LAST_MODE_PREFERENCE)
      : pickMode(profile, FIRST_FRAME_MODE_PREFERENCE);
  if (!mode) return { ok: false, reason: "frame_mode_not_declared" };

  // A required first frame must BE the validated keyframe: the frame slot holds
  // exactly one body, so a different hash is a caller contradiction, not a
  // capacity problem.
  const boundFrame = requiredFirstFrames.find(
    (material) =>
      material.contentHash !== undefined && material.contentHash === keyframe.contentHash,
  );
  if (requiredFirstFrames.length > 0 && !boundFrame) {
    return { ok: false, reason: "required_first_frame_conflicts_with_keyframe" };
  }

  const frameMaterials: MaterialRef[] = [];
  const discharged: string[] = [];
  for (const material of requiredMedia) {
    if (FRAME_ROLES.has(material.semanticRole)) {
      // Frame-role materials ride the frame slots themselves; they are not
      // discharged by subject coverage.
      frameMaterials.push(material);
      continue;
    }
    if (material.modality === "audio") {
      return { ok: false, reason: "frame_carrier_cannot_cover_audio_material" };
    }
    if (material.subjectIds.length === 0) {
      return { ok: false, reason: "required_material_has_no_subject_to_cover" };
    }
    if (!material.subjectIds.every((subjectId) => keyframe.subjectIds.includes(subjectId))) {
      return { ok: false, reason: "keyframe_does_not_cover_required_subjects" };
    }
    discharged.push(material.materialId);
  }
  if (!requiredSubjects.every((subjectId) => keyframe.subjectIds.includes(subjectId))) {
    return { ok: false, reason: "keyframe_does_not_cover_required_subjects" };
  }

  const selected = sortByOrder([...frameMaterials, ...textMaterials]);
  // The keyframe occupies the first-frame slot; when the manifest already
  // carries that body it is the selected material, so it must not be counted
  // twice against maxImages/maxTotalReferences.
  const extraKeyframeSlot = boundFrame ? 0 : 1;
  const mediaCount =
    selected.filter((material) => material.modality !== "text").length + extraKeyframeSlot;
  const imageCount =
    selected.filter((material) => material.modality === "image").length + extraKeyframeSlot;
  if (
    mediaCount > profile.constraints.maxTotalReferences ||
    imageCount > profile.constraints.maxImages
  ) {
    return { ok: false, reason: "frame_mode_capacity_insufficient" };
  }
  const checkedMaterials = boundFrame ? [...selected] : [checkOnlyFrameRef(keyframe), ...selected];
  const legality = checkModeMaterialCompatibility(mode, checkedMaterials);
  if (!legality.ok) return { ok: false, reason: "frame_mode_shape_illegal" };

  const carrier: ContinuityKeyframeCarrier = {
    storyboardId: keyframe.storyboardId,
    role: "first_frame",
    subjectIds: [...keyframe.subjectIds].sort(),
    ...(keyframe.contentHash !== undefined ? { contentHash: keyframe.contentHash } : {}),
    ...(keyframe.imagePath !== undefined ? { imagePath: keyframe.imagePath } : {}),
    ...(boundFrame ? { materialId: boundFrame.materialId } : {}),
  };
  return { ok: true, mode, selected, discharged, carrier };
}

type TextPathResult = {
  mode: GenerationMode;
  selected: MaterialRef[];
  reductions: CarrierPlanReduction[];
};

/**
 * Text carrier: allowed only for a shot with no required media at all. Optional
 * media is reduced (reported), and a shot that requires any visual/motion
 * material never reaches this path.
 */
function planTextCarrier(input: CarrierPathInput): TextPathResult | undefined {
  const { profile, ordered, requiredMedia, textMaterials } = input;
  if (requiredMedia.length > 0) return undefined;
  const mode = pickMode(profile, TEXT_MODE_PREFERENCE);
  if (!mode) return undefined;
  const reductions = ordered
    .filter((material) => material.modality !== "text")
    .map((material) =>
      reduction(
        material.materialId,
        "text_mode_carries_no_media",
        `${mode} mode carries no media references`,
      ),
    );
  return { mode, selected: sortByOrder(textMaterials), reductions };
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

function planInput(input: ContinuityCarrierPlannerInput): ContinuityCarrierPlanResult {
  const parsed = ContinuityCarrierPlannerInputSchema.safeParse(input);
  if (!parsed.success) {
    return failure("invalid_input", "carrier planner input failed contract validation", {
      issues: parsed.error.issues.slice(0, 20).map((issue) => issue.message),
    });
  }
  // The planner owns this admission instead of delegating it to
  // validateMaterialManifest: D-011 requires every required material to have a
  // readable content hash before anything is compiled, and the code plus its
  // details must not depend on the shared validator's build.
  const missingRequiredHashes = parsed.data.manifest.materials
    .filter((material) => material.required === true && material.contentHash === undefined)
    .map((material) => material.materialId);
  if (missingRequiredHashes.length > 0) {
    return failure("reference_unavailable", "required material has no content hash", {
      materialIds: missingRequiredHashes,
    });
  }
  const manifestResult = validateMaterialManifest(parsed.data.manifest);
  if (!manifestResult.ok) {
    // Structural manifest failures (duplicate ids/orders, role-modality
    // mismatch) are `invalid_input`; a `reference_unavailable` answer from the
    // shared validator is preserved as-is.
    return failure(
      manifestResult.code === "reference_unavailable" ? "reference_unavailable" : "invalid_input",
      manifestResult.message,
      { ...manifestResult.details, manifestCode: manifestResult.code },
    );
  }
  const profileResult = validateCapabilityProfile(parsed.data.profile);
  if (!profileResult.ok) {
    return failure("invalid_input", profileResult.message, profileResult.details);
  }
  const manifest: MaterialManifest = manifestResult.value;
  const profile = profileResult.value;
  const keyframe = parsed.data.keyframe;

  if (
    keyframe?.gatePassed === true &&
    keyframe.contentHash === undefined &&
    keyframe.imagePath === undefined
  ) {
    return failure(
      "invalid_input",
      "a gate-passed keyframe carrier must carry a content hash or an image path",
      { storyboardId: keyframe.storyboardId },
    );
  }

  const ordered = sortByOrder(manifest.materials);
  const requiredMedia = ordered.filter(
    (material) => material.required && material.modality !== "text",
  );
  const textMaterials = ordered.filter((material) => material.modality === "text");
  const requiredFirstFrames = requiredMedia.filter(
    (material) => material.semanticRole === "first_frame",
  );
  const requiredLastFrames = requiredMedia.filter(
    (material) => material.semanticRole === "last_frame",
  );
  if (requiredFirstFrames.length > 1 || requiredLastFrames.length > 1) {
    return failure(
      "invalid_input",
      "a request cannot carry more than one required first frame and one required last frame",
      {
        firstFrames: requiredFirstFrames.map((material) => material.materialId),
        lastFrames: requiredLastFrames.map((material) => material.materialId),
      },
    );
  }
  const requiredSubjects = [...new Set(requiredMedia.flatMap((m) => m.subjectIds))].sort();

  const pathInput: CarrierPathInput = { profile, ordered, requiredMedia, textMaterials, keyframe };
  const reference = planReferenceCarrier(pathInput);
  if (reference.ok) {
    const plan: ContinuityCarrierPlan = {
      mode: reference.mode,
      keyframeCarrierUsed: false,
      keyframeCarrier: null,
      selectedMaterialIds: reference.selected.map((material) => material.materialId),
      coverage: buildCoverage({
        requiredSubjects,
        selected: reference.selected,
        keyframeCarrier: null,
      }),
      optionalReductions: reference.reductions,
      dischargedByKeyframe: [],
      preservedConstraints: preservedConstraints(profile, reference.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const frame = planFrameCarrier({ ...pathInput, requiredSubjects });
  if (frame.ok) {
    const plan: ContinuityCarrierPlan = {
      mode: frame.mode,
      keyframeCarrierUsed: true,
      keyframeCarrier: frame.carrier,
      selectedMaterialIds: frame.selected.map((material) => material.materialId),
      coverage: buildCoverage({
        requiredSubjects,
        selected: frame.selected,
        keyframeCarrier: frame.carrier,
      }),
      optionalReductions: ordered
        .filter((material) => !material.required && material.modality !== "text")
        .map((material) =>
          reduction(
            material.materialId,
            "not_carried_by_frame_mode",
            `${frame.mode} mode carries only the frame carrier; the validated keyframe covers the required subjects`,
          ),
        ),
      dischargedByKeyframe: frame.discharged,
      preservedConstraints: preservedConstraints(profile, frame.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const text = planTextCarrier(pathInput);
  if (text) {
    const plan: ContinuityCarrierPlan = {
      mode: text.mode,
      keyframeCarrierUsed: false,
      keyframeCarrier: null,
      selectedMaterialIds: text.selected.map((material) => material.materialId),
      coverage: buildCoverage({ requiredSubjects, selected: text.selected, keyframeCarrier: null }),
      optionalReductions: text.reductions,
      dischargedByKeyframe: [],
      preservedConstraints: preservedConstraints(profile, text.mode),
    };
    return planSuccess(plan, requiredSubjects, profile);
  }

  const details: Record<string, unknown> = {
    profileId: profile.profileId,
    declaredModes: [...profile.modes],
    referenceRejection: reference.reason,
    frameRejection: frame.reason,
    requiredMaterialIds: requiredMedia.map((material) => material.materialId),
    requiredSubjects,
    /** True when a gate-passed keyframe was offered, whether or not it was usable. */
    gatePassedKeyframeOffered: keyframe?.gatePassed ?? false,
  };
  if (frame.reason === "required_first_frame_conflicts_with_keyframe") {
    return failure(
      "invalid_input",
      "the validated keyframe is not the required first_frame material of the manifest",
      details,
    );
  }
  if (requiredMedia.length > 0) {
    return failure(
      "reference_capacity_insufficient",
      "the required reference closure cannot be carried by this profile and no qualified keyframe carrier exists",
      details,
    );
  }
  return failure(
    "invalid_input",
    `profile ${profile.profileId} declares no mode able to carry this manifest`,
    details,
  );
}

/** Shared success tail: a required subject may never end up with no carrier. */
function planSuccess(
  plan: ContinuityCarrierPlan,
  requiredSubjects: readonly string[],
  profile: CapabilityProfile,
): ContinuityCarrierPlanResult {
  const uncovered = requiredSubjects.filter((subjectId) => plan.coverage[subjectId] === undefined);
  if (uncovered.length > 0) {
    return failure(
      "reference_capacity_insufficient",
      "required subjects would reach the provider with no carrier",
      { profileId: profile.profileId, mode: plan.mode, uncoveredSubjects: uncovered },
    );
  }
  return { ok: true, value: plan };
}

/**
 * Plan the carrier of one generation request. Pure and deterministic: the same
 * manifest, profile and keyframe always produce the same plan, and material
 * array order in the manifest never changes the result.
 */
export function planContinuityCarriers(
  input: ContinuityCarrierPlannerInput,
): ContinuityCarrierPlanResult {
  return planInput(input);
}
