import {
  type CapabilityProfile,
  CapabilityProfileSchema,
  type GenerationMode,
  type GenerationSnapshot,
  type MaterialManifest,
  type MaterialRef,
  type PlanSlice,
  PlanSliceSchema,
  type ProductionResult,
  type PromptStage,
  type SnapshotContinuity,
  type SnapshotReference,
  checkModeMaterialCompatibility,
  computeSnapshotCanonicalHash,
  defaultStableHash,
  productionError,
  productionOk,
  validateMaterialManifest,
} from "@markartland/shared";
import {
  type CarrierCoverage,
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  type ContinuityKeyframeCarrier,
  planContinuityCarriers,
} from "./continuityCarrierPlanner.js";

/**
 * B-03 — the one pure compiler between a plan/material manifest and a
 * provider adapter. It builds an ordered semantic body plus the frozen
 * GenerationSnapshot. Material bodies stay outside the plan; only stable
 * ids, hashes, duties and order cross this boundary.
 *
 * D-009: mode and material selection are a DECISION handed in by the carrier
 * planner (`carrierPlan`) or produced here by running the planner
 * (`carrierPlanner`); the compiler validates that decision against the
 * manifest, the profile and the declared mode and never re-derives it. A
 * caller that supplies neither keeps the legacy behaviour (mode inferred from
 * "this manifest has media", capacity-first selection) so existing consumers
 * stay valid; the compiled result marks that provenance explicitly.
 */

export interface ManualPromptLock {
  text: string;
  locked: boolean;
}

/** Planner inputs for the compiler-run carrier planning path (D-009). */
export interface ContinuityCarrierPlannerOptions {
  /** Storyboard keyframe offered as a first-frame carrier; only a gate-passed one rides. */
  keyframe?: ContinuityKeyframeCandidate;
}

export interface ProductionPromptCompilerOptions {
  planRef?: { planId: string; revision: number };
  groupId?: string;
  mode?: GenerationMode;
  targetDurationMs?: number;
  aspectRatio?: string | null;
  resolution?: string | null;
  generateAudio?: boolean;
  seed?: string | null;
  skillRef?: string;
  negative?: string;
  manualPrompt?: ManualPromptLock;
  /**
   * D-009 carrier decision already made by `planContinuityCarriers`. When
   * present the compiler NEVER infers a mode or a selection from "this manifest
   * has media": it validates the plan against manifest/profile/`mode` and
   * compiles exactly that decision. Pass it through the port-shaped
   * `compileProductionRequest` entry as well.
   */
  carrierPlan?: ContinuityCarrierPlan;
  /**
   * Planner inputs instead of a decided plan: the compiler runs
   * `planContinuityCarriers` itself over this manifest, this profile and at
   * most one validated keyframe, then compiles the plan it returns. Mutually
   * exclusive with `carrierPlan`; a planner failure is returned as this
   * compiler's failure with the plan's `productionCode`.
   */
  carrierPlanner?: ContinuityCarrierPlannerOptions;
}

export interface OptionalReduction {
  materialId?: string;
  field?: string;
  reason: string;
  /** Explanation when the reduction came from the carrier planner (D-009). */
  message?: string;
  /** Who decided the reduction: the carrier planner or this compiler. */
  source?: "carrier_plan" | "compiler";
}

/**
 * Where the carrier decision came from:
 * - `carrier_plan`: a D-009 plan (`carrierPlan` input or `carrierPlanner` run
 *   here) decided mode, selection and coverage.
 * - `compiler_legacy`: no plan was supplied, so the compiler used its legacy
 *   path — mode inferred from the manifest's media and capacity-first
 *   selection. Coverage is then a projection of the materials actually
 *   selected, not a planner decision.
 */
export type CarrierDecisionSource = "carrier_plan" | "compiler_legacy";

/**
 * D-009 continuity facts of one compiled request. Present on every result so
 * T023/T025/T026 read one shape; `source` tells them whether a carrier planner
 * decided the request or the compiler fell back to its legacy capacity path.
 */
export interface CompiledContinuity {
  source: CarrierDecisionSource;
  /** Mode actually chosen — always one of `profile.modes`. */
  mode: GenerationMode;
  keyframeCarrierUsed: boolean;
  /** Required subjectId → the carrier that actually covers it. */
  coverage: Record<string, CarrierCoverage>;
  /** Sorted subject ids some required material declared. */
  requiredSubjects: string[];
  /** Required materials the validated keyframe carries instead of a reference of their own. */
  dischargedByKeyframe: string[];
  /**
   * The validated keyframe actually sent, in the role it rides. Its
   * `imagePath` is a transport location and never enters the snapshot
   * identity: the snapshot carries only the carrier's content hash.
   */
  keyframeCarrier: ContinuityKeyframeCarrier | null;
}

export interface CompiledRequest {
  /** Provider-shaped semantic body. Media locations are resolved by E/B. */
  body: Record<string, unknown>;
  prompt: string;
  negative?: string;
  /** Mode actually chosen for this request (never re-inferred when a plan was supplied). */
  mode: GenerationMode;
  /** Exact material order and vendor role used by this request. */
  references: SnapshotReference[];
  /** D-009 facts: decision source, required-subject coverage, keyframe discharge. */
  continuity: CompiledContinuity;
  preservedConstraints: string[];
  optionalReductions: OptionalReduction[];
  snapshot: GenerationSnapshot;
}

export interface ProductionPromptCompilerInput extends ProductionPromptCompilerOptions {
  planSlice: PlanSlice;
  manifest: MaterialManifest;
  profile: CapabilityProfile;
}

type MaterialWithIndex = { material: MaterialRef; index: number };

/**
 * Semantic roles that depict a reference subject. `prop` (D-008) is part of the
 * image semantic set exactly like identity/scene/style: its role is preserved
 * verbatim into the compiled references and never coerced to `identity`.
 */
const IMAGE_ROLES = new Set([
  "identity",
  "style",
  "scene",
  "prop",
  "product_reference",
  "gameplay_evidence",
  "first_frame",
  "last_frame",
]);

function contentType(material: MaterialRef): "image" | "video" | "audio" | "text" {
  return material.modality;
}

function providerRole(material: MaterialRef): string {
  if (material.semanticRole === "first_frame") return "first_frame";
  if (material.semanticRole === "last_frame") return "last_frame";
  if (material.modality === "audio") return "reference_audio";
  if (material.modality === "video") return "reference_video";
  return "reference_image";
}

function orderedMaterials(manifest: MaterialManifest): MaterialWithIndex[] {
  return manifest.materials
    .map((material, index) => ({ material, index }))
    .sort(
      (a, b) =>
        a.material.order - b.material.order ||
        a.material.materialId.localeCompare(b.material.materialId),
    );
}

function modeFromMaterials(materials: readonly MaterialRef[]): GenerationMode {
  const hasFirst = materials.some((material) => material.semanticRole === "first_frame");
  const hasLast = materials.some((material) => material.semanticRole === "last_frame");
  if (hasFirst && hasLast) return "first_last";
  if (hasFirst) return "first";
  if (hasLast) return "last";
  if (materials.some((material) => material.modality !== "text")) return "reference";
  return "text";
}

function maxForMaterial(profile: CapabilityProfile, material: MaterialRef): number {
  if (material.modality === "image") return profile.constraints.maxImages;
  if (material.modality === "video") return profile.constraints.maxVideos;
  if (material.modality === "audio") return profile.constraints.maxAudios;
  return Number.POSITIVE_INFINITY;
}

// ---------------------------------------------------------------------------
// Carrier decision (D-009) — mode and selection are an input, never a guess
// ---------------------------------------------------------------------------

/**
 * The decision the rest of the compile consumes. `keyframeReference` is the one
 * snapshot entry a validated keyframe carrier adds when no manifest material
 * binds its body; coverage is NEVER expanded into per-subject reference items.
 */
interface CarrierDecision {
  mode: GenerationMode;
  selected: MaterialRef[];
  reductions: OptionalReduction[];
  continuity: CompiledContinuity;
  keyframeReference: SnapshotReference | null;
  /** D-009 constraints the plan promised, appended to the compiled result verbatim. */
  planConstraints: string[];
}

/** Sorted subject ids some required media material declared. */
function requiredSubjectsOf(materials: readonly MaterialRef[]): string[] {
  const subjects = new Set<string>();
  for (const material of materials) {
    if (!material.required || material.modality === "text") continue;
    for (const subjectId of material.subjectIds) subjects.add(subjectId);
  }
  return [...subjects].sort();
}

/**
 * Legacy projection only: the compiler's own selection knows material carriers
 * and nothing else. A planned request gets its coverage from the planner.
 */
function coverageFromMaterials(selected: readonly MaterialRef[]): Record<string, CarrierCoverage> {
  const coverage: Record<string, CarrierCoverage> = {};
  for (const material of selected) {
    if (material.modality === "text") continue;
    for (const subjectId of material.subjectIds) {
      if (coverage[subjectId] !== undefined) continue;
      coverage[subjectId] = { subjectId, kind: "material", materialId: material.materialId };
    }
  }
  return coverage;
}

/**
 * Snapshot order of an unbound keyframe carrier. Frames keep the order the
 * manifest declared for a first frame when it declares one; otherwise the
 * carrier takes the first order no selected material uses, so it never
 * collides with — or renumbers — a sent material.
 */
function keyframeReferenceOrder(
  manifest: MaterialManifest,
  selected: readonly MaterialRef[],
): number {
  const declared = manifest.materials
    .filter((material) => material.semanticRole === "first_frame")
    .map((material) => material.order);
  if (declared.length > 0) return Math.min(...declared);
  const used = new Set(selected.map((material) => material.order));
  if (!used.has(0)) return 0;
  let highest = 0;
  for (const order of used) highest = Math.max(highest, order);
  return highest + 1;
}

/**
 * Required-subject coverage and carrier provenance as preserved constraints:
 * "the request carried subject S by material M / keyframe K" is a promise the
 * compiled result states in text, next to the machine-readable `continuity`.
 */
function carrierConstraints(decision: CarrierDecision): string[] {
  const { continuity } = decision;
  const lines = [
    continuity.source === "carrier_plan"
      ? `carrier mode ${continuity.mode} and material selection came from the D-009 carrier plan, never from scanning the manifest for media`
      : `carrier mode ${continuity.mode} was inferred by the compiler from manifest media (legacy path: pass carrierPlan or carrierPlanner for a D-009 decision)`,
  ];
  const subjects = [...continuity.requiredSubjects];
  if (subjects.length > 0) {
    lines.push(`required subjects preserve a carrier: ${subjects.join(", ")}`);
  }
  for (const subjectId of Object.keys(continuity.coverage).sort()) {
    const coverage = continuity.coverage[subjectId];
    if (coverage === undefined) continue;
    lines.push(
      coverage.kind === "keyframe"
        ? `required subject ${subjectId} is carried by validated keyframe ${coverage.keyframeId}`
        : `required subject ${subjectId} is carried by material ${coverage.materialId}`,
    );
  }
  if (continuity.dischargedByKeyframe.length > 0) {
    lines.push(
      `required materials discharged by the validated keyframe: ${continuity.dischargedByKeyframe.join(", ")}`,
    );
  }
  if (continuity.keyframeCarrierUsed && continuity.keyframeCarrier !== null) {
    lines.push(
      `validated keyframe ${continuity.keyframeCarrier.storyboardId} is one first_frame carrier; its coverage is not expanded into fabricated reference items`,
    );
  }
  if (decision.reductions.length > 0) {
    lines.push(
      `optional material reduced with a stated reason: ${decision.reductions
        .map(
          (reduction) =>
            `${reduction.materialId ?? reduction.field ?? "unnamed"} (${reduction.reason})`,
        )
        .join(", ")}`,
    );
  }
  return lines;
}

/**
 * Legacy carrier path (no plan supplied). Behaviour is byte-for-byte the
 * historical compile: infer the mode from the manifest's media, admit required
 * material to capacity first, reduce optional material with a stated reason and
 * fail when a required material cannot be represented.
 */
function legacyCarrierDecision(
  input: ProductionPromptCompilerInput,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  const materials = ordered.map(({ material }) => material);
  const mode = input.mode ?? modeFromMaterials(materials);
  if (!profile.modes.includes(mode)) {
    return productionError(
      "invalid_input",
      `profile ${profile.profileId} does not support mode ${mode}`,
      {
        details: { mode, profileId: profile.profileId },
      },
    );
  }
  const materialModeResult = checkModeMaterialCompatibility(mode, materials);
  if (!materialModeResult.ok) {
    return materialModeResult;
  }

  const reductions: OptionalReduction[] = [];
  const counts = { image: 0, video: 0, audio: 0 };
  const selected: MaterialRef[] = [];
  const missingRequired: string[] = [];
  // Required material gets capacity first even if an optional item appears
  // earlier in manifest order. The final selected list is sorted back to the
  // manifest order, so provider numbering remains stable and meaningful.
  const candidates = materials.filter(
    (material) => !(material.modality === "text" && material.semanticRole === "sfx"),
  );
  for (const material of [
    ...candidates.filter((item) => item.required),
    ...candidates.filter((item) => !item.required),
  ]) {
    if (material.required && !material.contentHash) {
      missingRequired.push(material.materialId);
      continue;
    }
    if (!material.required && material.modality !== "text" && !material.contentHash) {
      reductions.push({
        materialId: material.materialId,
        reason: "optional reference has no content hash",
        source: "compiler",
      });
      continue;
    }
    if (material.modality !== "text") {
      const cap = maxForMaterial(profile, material);
      const current = counts[material.modality];
      if (
        current >= cap ||
        counts.image + counts.video + counts.audio >= profile.constraints.maxTotalReferences
      ) {
        if (material.required) missingRequired.push(material.materialId);
        else
          reductions.push({
            materialId: material.materialId,
            reason: `optional ${material.modality} reference exceeds profile capacity`,
            source: "compiler",
          });
        continue;
      }
      counts[material.modality] += 1;
    }
    selected.push(material);
  }
  selected.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  if (missingRequired.length > 0) {
    return productionError(
      "reference_unavailable",
      "required material cannot be represented without loss",
      {
        details: { materialIds: missingRequired, reductions },
      },
    );
  }
  const selectedModeResult = checkModeMaterialCompatibility(mode, selected);
  if (!selectedModeResult.ok) {
    return selectedModeResult;
  }
  return productionOk({
    mode,
    selected,
    reductions,
    continuity: {
      source: "compiler_legacy",
      mode,
      keyframeCarrierUsed: false,
      coverage: coverageFromMaterials(selected),
      requiredSubjects: requiredSubjectsOf(materials),
      dischargedByKeyframe: [],
      keyframeCarrier: null,
    },
    keyframeReference: null,
    planConstraints: [],
  });
}

/**
 * Planned carrier path (D-009). The plan is validated fail-closed — declared
 * mode, known material ids, required closure fully carried, freezeable bodies —
 * and then compiled exactly as decided. A required material the plan does not
 * carry is a failure, never a silent drop.
 */
function plannedCarrierDecision(
  input: ProductionPromptCompilerInput,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  let plan: ContinuityCarrierPlan;
  if (input.carrierPlan !== undefined) {
    plan = input.carrierPlan;
  } else {
    const planned = planContinuityCarriers({
      manifest,
      profile,
      ...(input.carrierPlanner?.keyframe !== undefined
        ? { keyframe: input.carrierPlanner.keyframe }
        : {}),
    });
    if (!planned.ok) {
      return productionError(planned.productionCode, planned.message, {
        recoverable: planned.recoverable,
        details: { ...planned.details, carrierPlanCode: planned.code },
      });
    }
    plan = planned.value;
  }

  if (input.mode !== undefined && input.mode !== plan.mode) {
    return productionError("invalid_input", "declared mode contradicts the carrier plan decision", {
      recoverable: false,
      details: { declaredMode: input.mode, planMode: plan.mode, profileId: profile.profileId },
    });
  }
  if (!profile.modes.includes(plan.mode)) {
    return productionError(
      "invalid_input",
      `carrier plan mode ${plan.mode} is not declared by profile ${profile.profileId}`,
      { recoverable: false, details: { mode: plan.mode, declaredModes: [...profile.modes] } },
    );
  }
  if (plan.keyframeCarrierUsed !== (plan.keyframeCarrier !== null)) {
    return productionError("invalid_input", "carrier plan keyframe fields contradict each other", {
      recoverable: false,
      details: {
        keyframeCarrierUsed: plan.keyframeCarrierUsed,
        keyframeCarrier: plan.keyframeCarrier?.storyboardId ?? null,
      },
    });
  }

  const duplicateIds = plan.selectedMaterialIds.filter(
    (materialId, index) => plan.selectedMaterialIds.indexOf(materialId) !== index,
  );
  if (duplicateIds.length > 0) {
    return productionError("invalid_input", "carrier plan selects the same material twice", {
      recoverable: false,
      details: { materialIds: [...new Set(duplicateIds)] },
    });
  }
  const byId = new Map(ordered.map(({ material }) => [material.materialId, material] as const));
  const unknownIds = plan.selectedMaterialIds.filter((materialId) => !byId.has(materialId));
  if (unknownIds.length > 0) {
    return productionError(
      "invalid_input",
      "carrier plan selected materials that the manifest does not declare",
      {
        recoverable: false,
        details: { materialIds: unknownIds, manifestId: manifest.manifestId },
      },
    );
  }
  const selected = plan.selectedMaterialIds
    .map((materialId) => byId.get(materialId))
    .filter((material): material is MaterialRef => material !== undefined);
  selected.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  const selectedIds = new Set(selected.map((material) => material.materialId));

  // A selected body must be identifiable before anything is frozen (D-011).
  const hashless = selected
    .filter((material) => material.modality !== "text" && material.contentHash === undefined)
    .map((material) => material.materialId);
  if (hashless.length > 0) {
    return productionError(
      "reference_unavailable",
      "carrier plan selects material without a content hash that cannot be frozen into a snapshot",
      { recoverable: false, details: { materialIds: hashless, mode: plan.mode } },
    );
  }

  // Required closure: every required media material is either sent, discharged
  // by the keyframe, or proven covered by the keyframe's subjects.
  const keyframeCarrier = plan.keyframeCarrier;
  const discharged = new Set(plan.dischargedByKeyframe);
  const uncovered: string[] = [];
  for (const { material } of ordered) {
    if (!material.required || material.modality === "text") continue;
    if (selectedIds.has(material.materialId) || discharged.has(material.materialId)) continue;
    const coveredByKeyframe =
      keyframeCarrier !== null &&
      material.subjectIds.length > 0 &&
      material.subjectIds.every((subjectId) => keyframeCarrier.subjectIds.includes(subjectId));
    if (!coveredByKeyframe) uncovered.push(material.materialId);
  }
  if (uncovered.length > 0) {
    return productionError(
      "reference_unavailable",
      "carrier plan leaves required material without a carrier",
      {
        recoverable: false,
        details: {
          materialIds: uncovered,
          mode: plan.mode,
          keyframeCarrierUsed: plan.keyframeCarrierUsed,
          carrierPlanVerdict: "required_material_not_carried",
        },
      },
    );
  }

  let keyframeReference: SnapshotReference | null = null;
  if (plan.keyframeCarrierUsed && keyframeCarrier !== null) {
    if (keyframeCarrier.contentHash === undefined) {
      return productionError(
        "reference_unavailable",
        "the validated keyframe carrier has no content hash and cannot be frozen into a snapshot",
        { recoverable: false, details: { storyboardId: keyframeCarrier.storyboardId } },
      );
    }
    // One entry for one sent carrier. When a manifest material binds the same
    // body the material's own reference already is that entry; otherwise the
    // storyboard's keyframe rides in the first_frame slot.
    const bound =
      keyframeCarrier.materialId !== undefined && selectedIds.has(keyframeCarrier.materialId);
    if (!bound) {
      keyframeReference = {
        materialId: keyframeCarrier.materialId ?? keyframeCarrier.storyboardId,
        contentHash: keyframeCarrier.contentHash,
        semanticRole: keyframeCarrier.role,
        providerRole: keyframeCarrier.role,
        subjectIds: [...keyframeCarrier.subjectIds].sort(),
        order: keyframeReferenceOrder(manifest, selected),
      };
    }
  }

  const sentShape: MaterialRef[] = [...selected];
  if (keyframeReference !== null) {
    sentShape.push({
      materialId: keyframeReference.materialId,
      contentHash: keyframeReference.contentHash,
      modality: "image",
      semanticRole: "first_frame",
      subjectIds: [...(keyframeCarrier?.subjectIds ?? [])],
      required: true,
      order: keyframeReference.order,
    });
  }
  const shapeResult = checkModeMaterialCompatibility(plan.mode, sentShape);
  if (!shapeResult.ok) {
    return shapeResult;
  }

  return productionOk({
    mode: plan.mode,
    selected,
    reductions: plan.optionalReductions.map((reduction) => ({
      materialId: reduction.materialId,
      reason: reduction.reason,
      message: reduction.message,
      source: "carrier_plan",
    })),
    continuity: {
      source: "carrier_plan",
      mode: plan.mode,
      keyframeCarrierUsed: plan.keyframeCarrierUsed,
      // Shallow copies: the compiled result never aliases the caller's plan.
      coverage: { ...plan.coverage },
      requiredSubjects: requiredSubjectsOf(ordered.map(({ material }) => material)),
      dischargedByKeyframe: [...plan.dischargedByKeyframe],
      keyframeCarrier: keyframeCarrier === null ? null : { ...keyframeCarrier },
    },
    keyframeReference,
    planConstraints: [...plan.preservedConstraints],
  });
}

function resolveCarrierDecision(
  input: ProductionPromptCompilerInput,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  ordered: readonly MaterialWithIndex[],
): ProductionResult<CarrierDecision> {
  if (input.carrierPlan !== undefined && input.carrierPlanner !== undefined) {
    return productionError(
      "invalid_input",
      "pass either a decided carrierPlan or carrierPlanner inputs, never both",
      { recoverable: false, details: { planMode: input.carrierPlan.mode } },
    );
  }
  if (input.carrierPlan !== undefined || input.carrierPlanner !== undefined) {
    return plannedCarrierDecision(input, manifest, profile, ordered);
  }
  return legacyCarrierDecision(input, profile, ordered);
}

/** Extract dialogue lines from materials and format with S# identifiers and `<d>` tags. */
function extractDialogueLines(selected: readonly MaterialRef[]): string {
  const dialogueMaterials = selected.filter(
    (m) => m.modality === "text" && (m.semanticRole === "voice" || m.semanticRole === "narration"),
  );
  if (dialogueMaterials.length === 0) return "";

  return dialogueMaterials
    .map((m, index) => {
      const speakerLabel = m.subjectIds.length > 0 ? `S${index + 1}` : "Narrator";
      return `<${speakerLabel}> <d>[${m.materialId}]</d>`;
    })
    .join("\n");
}

/** Build stable S# identifiers for subjects from the material list. */
function buildSubjectIdentifiers(selected: readonly MaterialRef[]): string {
  const subjectIds = new Map<string, string>();
  let counter = 0;
  for (const m of selected) {
    for (const sid of m.subjectIds) {
      if (!subjectIds.has(sid)) {
        counter++;
        subjectIds.set(sid, `S${counter}`);
      }
    }
  }
  if (subjectIds.size === 0) return "";
  const lines: string[] = [];
  for (const [id, label] of subjectIds) {
    lines.push(`${label} (${id}): identity preserved from reference materials.`);
  }
  return lines.join("\n");
}

function h3BaseSections(planSlice: PlanSlice, selected: readonly MaterialRef[]): string {
  const bindings = selected
    .filter((material) => material.modality !== "text")
    .map((material) => `${material.materialId} (${material.semanticRole}; ${material.modality})`)
    .join(", ");
  const dialogue = extractDialogueLines(selected);
  const subjects = buildSubjectIdentifiers(selected);
  const details = [
    `[Shot] ${planSlice.goal}${planSlice.contextNotes ? `\nContext: ${planSlice.contextNotes}` : ""}`,
    bindings ? `\nReference bindings: ${bindings}` : "",
    subjects ? `\nSubject identifiers:\n${subjects}` : "",
    dialogue ? `\nDialogue (preserve verbatim, original language):\n${dialogue}` : "",
  ]
    .filter(Boolean)
    .join("");
  return [
    `integrated_multimodal_description:\n${details}`,
    "overall_soundscape:\nN/A",
    "non_diegetic_music:\nN/A",
  ].join("\n\n");
}

function h3ReferenceSections(planSlice: PlanSlice, selected: readonly MaterialRef[]): string {
  const subjects = selected.filter((material) => IMAGE_ROLES.has(material.semanticRole));
  const subjectLines = subjects.length
    ? subjects.map((material, index) => {
        const subjectId = material.subjectIds[0] ?? material.materialId;
        return `<Subject ${index + 1}> is ${subjectId}, preserved from reference ${material.materialId}.`;
      })
    : "N/A - no reference images were supplied for this shot.";
  const subjectRefs = subjects.length
    ? subjects
        .map((material, index) => `<Subject ${index + 1}> (${material.materialId})`)
        .join(", ")
    : "the scene";
  const retention = subjects.length
    ? subjects
        .map(
          (material, index) =>
            `<Subject ${index + 1}> (material ${material.materialId}): fully_preserved - keep its appearance and bound subjects unchanged.`,
        )
        .join("\n")
    : "N/A - no reference images were supplied for this shot.";
  const audio = selected
    .filter((material) => material.modality === "audio")
    .map((material) => `audio reference ${material.materialId} follows the planned timing`)
    .join(", ");
  const dialogue = extractDialogueLines(selected);
  const subjectIds = buildSubjectIdentifiers(selected);
  const detailedDescription = [
    `[Shot] ${planSlice.goal}${planSlice.contextNotes ? `\nContext: ${planSlice.contextNotes}` : ""}`,
    subjectIds ? `\nSubject identifiers (S# stable across the plan):\n${subjectIds}` : "",
    dialogue
      ? `\nDialogue (preserve verbatim in original language, do not translate):\n${dialogue}`
      : "",
  ]
    .filter(Boolean)
    .join("");
  return [
    `subject_definitions:\n${subjectLines}`,
    `summary:\n[reference generation] The target video features ${subjectRefs}.`,
    `retention_analysis:\n${retention}`,
    `detailed_description:\n${detailedDescription}`,
    `overall_soundscape:\n${audio || "N/A"}`,
    "non_diegetic_music:\nN/A",
  ].join("\n\n");
}

function creativeInstruction(planSlice: PlanSlice, selected: readonly MaterialRef[]): string {
  const bindings = selected.map((material, index) => {
    const subjects =
      material.subjectIds.length > 0 ? ` subjects=${material.subjectIds.join(",")}` : "";
    const label =
      material.modality === "image"
        ? "Picture"
        : material.modality === "video"
          ? "Video"
          : material.modality === "audio"
            ? "Audio"
            : "Text";
    return `${label} ${index + 1}: ${material.materialId} (${material.semanticRole};${material.modality};${providerRole(material)})${subjects}`;
  });
  return [
    planSlice.goal,
    planSlice.contextNotes ? `Context: ${planSlice.contextNotes}` : "",
    bindings.length ? `Reference bindings:\n${bindings.join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function bodyContent(
  prompt: string,
  selected: readonly MaterialRef[],
  keyframeReference: SnapshotReference | null,
): Record<string, unknown>[] {
  return [
    { type: "text", text: prompt },
    // A validated keyframe carrier is an actually sent input: it leads the
    // media entries, in the first_frame slot, next to the references.
    ...(keyframeReference !== null
      ? [
          {
            type: "image_url",
            material_id: keyframeReference.materialId,
            role: keyframeReference.providerRole ?? keyframeReference.semanticRole,
          },
        ]
      : []),
    ...selected
      .filter((material) => material.modality !== "text")
      .map((material) => ({
        type:
          material.modality === "image"
            ? "image_url"
            : material.modality === "video"
              ? "video_url"
              : "audio_url",
        material_id: material.materialId,
        role: providerRole(material),
      })),
  ];
}

function providerBody(
  profile: CapabilityProfile,
  mode: GenerationMode,
  prompt: string,
  selected: readonly MaterialRef[],
  keyframeReference: SnapshotReference | null,
  options: ProductionPromptCompilerOptions,
  targetDurationMs: number,
  providerDurationSec: number,
  resolution: string | null,
  aspectRatio: string | null,
  generateAudio: boolean,
): Record<string, unknown> {
  const content = bodyContent(prompt, selected, keyframeReference);
  const sentIds = selected.map((material) => material.materialId);
  if (keyframeReference !== null) sentIds.push(keyframeReference.materialId);
  if (profile.service === "minimax_h3_v2") {
    return {
      model: profile.modelId,
      content,
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { generate_audio: true } : {}),
    };
  }
  if (profile.service === "volcengine_ark") {
    return {
      model: profile.modelId,
      content,
      ...(mode === "reference" || mode === "edit" || mode === "extend"
        ? { omni_reference_task_type: mode }
        : {}),
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { generate_audio: true } : {}),
      output_format: "mp4",
    };
  }
  if (profile.service === "comfyui_local") {
    return {
      workflow: profile.workflow,
      model: profile.modelId,
      prompt,
      materialIds: sentIds,
      targetDurationMs,
      duration: providerDurationSec,
      resolution,
      ratio: aspectRatio,
      ...(generateAudio ? { nativeAudio: true } : {}),
    };
  }
  return {
    model: profile.modelId,
    prompt,
    ...(sentIds.length ? { materialIds: sentIds } : {}),
    duration: providerDurationSec,
    resolution,
    ratio: aspectRatio,
    ...(generateAudio ? { generate_audio: true } : {}),
    ...(options.negative ? { negative_prompt: options.negative } : {}),
  };
}

function compileInput(input: ProductionPromptCompilerInput): ProductionResult<CompiledRequest> {
  const sliceParsed = PlanSliceSchema.safeParse(input.planSlice);
  const profileParsed = CapabilityProfileSchema.safeParse(input.profile);
  const manifestResult = validateMaterialManifest(input.manifest);
  if (!sliceParsed.success || !profileParsed.success || !manifestResult.ok) {
    return productionError("invalid_input", "production compile input failed contract validation", {
      details: {
        planSlice: sliceParsed.success
          ? undefined
          : sliceParsed.error.issues.slice(0, 10).map((i) => i.message),
        profile: profileParsed.success
          ? undefined
          : profileParsed.error.issues.slice(0, 10).map((i) => i.message),
        manifest: manifestResult.ok ? undefined : manifestResult.message,
      },
    });
  }
  const planSlice = sliceParsed.data;
  const profile = profileParsed.data;
  const manifest = manifestResult.value;
  const ordered = orderedMaterials(manifest);
  const decisionResult = resolveCarrierDecision(input, manifest, profile, ordered);
  if (!decisionResult.ok) {
    return decisionResult;
  }
  const decision = decisionResult.value;
  const { mode, selected } = decision;
  const reductions: OptionalReduction[] = [...decision.reductions];

  const targetDurationMs = input.targetDurationMs ?? profile.constraints.minDurationMs;
  if (
    !Number.isInteger(targetDurationMs) ||
    targetDurationMs < profile.constraints.minDurationMs ||
    targetDurationMs > profile.constraints.maxDurationMs
  ) {
    return productionError("out_of_range", "target duration is outside the selected profile", {
      details: {
        targetDurationMs,
        minDurationMs: profile.constraints.minDurationMs,
        maxDurationMs: profile.constraints.maxDurationMs,
      },
    });
  }
  const providerDurationSec =
    mode === "edit" || mode === "extend" ? -1 : Math.max(1, Math.round(targetDurationMs / 1000));
  const resolution = input.resolution ?? profile.constraints.resolutions[0] ?? null;
  if (resolution && !profile.constraints.resolutions.includes(resolution)) {
    return productionError(
      "out_of_range",
      `resolution ${resolution} is not supported by the profile`,
      {
        details: { resolution, supported: profile.constraints.resolutions },
      },
    );
  }
  const aspectRatio = input.aspectRatio ?? profile.constraints.aspectRatios[0] ?? null;
  if (aspectRatio && !profile.constraints.aspectRatios.includes(aspectRatio)) {
    return productionError(
      "out_of_range",
      `aspect ratio ${aspectRatio} is not supported by the profile`,
      {
        details: { aspectRatio, supported: profile.constraints.aspectRatios },
      },
    );
  }

  const stage: PromptStage = profile.promptStage;
  const modeStr: string = mode;
  const isReferenceMode = modeStr === "reference" || modeStr === "ref2va";
  const prompt =
    stage === "h3_rewrite"
      ? isReferenceMode
        ? h3ReferenceSections(planSlice, selected)
        : h3BaseSections(planSlice, selected)
      : creativeInstruction(planSlice, selected);
  if (input.manualPrompt?.locked && input.manualPrompt.text !== prompt) {
    return productionError(
      "invalid_input",
      "locked manual prompt does not match the compiled request",
      {
        details: { promptLock: "validation_failed" },
      },
    );
  }
  const preservedConstraints = [
    "plan goal is preserved verbatim",
    "material order and subject bindings are preserved",
    "required references are never reduced",
    "dialogue is preserved in original language with <d> tags and stable S# speaker identifiers",
    stage === "h3_rewrite"
      ? `H3 ${isReferenceMode ? "Reference six-section" : "Base three-section"} structure is selected once from profile.promptStage and mode`
      : "provider receives one creative instruction",
    ...carrierConstraints(decision),
    ...decision.planConstraints,
  ];
  if (input.negative && stage === "h3_rewrite") {
    reductions.push({
      field: "negative",
      reason: "selected H3 prompt stage has no negative-prompt input",
      source: "compiler",
    });
  }
  const generateAudio =
    profile.constraints.audio === "always" ||
    (profile.constraints.audio === "optional" && input.generateAudio === true);
  // Snapshot references are exactly what this request sends: the selected
  // media materials plus, when a validated keyframe rides the frame slot and no
  // manifest material binds that body, that one carrier entry. Coverage is
  // never expanded into fabricated per-subject reference items.
  const references: SnapshotReference[] = selected
    .filter((material) => material.modality !== "text")
    .map((material) => {
      const subjectIds = new Set(material.subjectIds);
      const keyframe = decision.continuity.keyframeCarrier;
      if (
        keyframe &&
        (keyframe.materialId === material.materialId ||
          keyframe.contentHash === material.contentHash)
      ) {
        for (const subjectId of keyframe.subjectIds) subjectIds.add(subjectId);
      }
      return {
        materialId: material.materialId,
        contentHash: material.contentHash as string,
        semanticRole: material.semanticRole,
        providerRole: providerRole(material),
        subjectIds: [...subjectIds].sort(),
        order: material.order,
      };
    });
  if (decision.keyframeReference !== null) {
    references.push(decision.keyframeReference);
  }
  references.sort((a, b) => a.order - b.order || a.materialId.localeCompare(b.materialId));
  const planRef = input.planRef ?? {
    planId: manifest.planId ?? "plan-unbound",
    revision: manifest.planRevision ?? 0,
  };
  const groupId = input.groupId ?? planSlice.groupIds[0] ?? "group-unbound";
  const snapshotIdentity = defaultStableHash(
    JSON.stringify({
      planRef,
      groupId,
      mode,
      profileId: profile.profileId,
      prompt,
      references,
      targetDurationMs,
      resolution,
      aspectRatio,
    }),
  ).slice(0, 128);
  const snapshotContinuity: SnapshotContinuity = {
    source: decision.continuity.source,
    requiredSubjects: [...decision.continuity.requiredSubjects].sort(),
    coverage: Object.values(decision.continuity.coverage).sort((a, b) =>
      a.subjectId.localeCompare(b.subjectId),
    ),
    dischargedByKeyframe: [...decision.continuity.dischargedByKeyframe].sort(),
    keyframeCarrier: decision.continuity.keyframeCarrier
      ? {
          storyboardId: decision.continuity.keyframeCarrier.storyboardId,
          role: "first_frame",
          contentHash: decision.continuity.keyframeCarrier.contentHash as string,
          subjectIds: [...decision.continuity.keyframeCarrier.subjectIds].sort(),
          ...(decision.continuity.keyframeCarrier.materialId
            ? { materialId: decision.continuity.keyframeCarrier.materialId }
            : {}),
        }
      : null,
    optionalReductions: reductions.map((reduction) => ({
      ...(reduction.materialId ? { materialId: reduction.materialId } : {}),
      ...(reduction.field ? { field: reduction.field } : {}),
      reason: reduction.reason,
      ...(reduction.source ? { source: reduction.source } : {}),
    })),
  };
  const snapshotBase: GenerationSnapshot = {
    snapshotId: snapshotIdentity,
    mode,
    planRef,
    groupId,
    profileRef: { profileId: profile.profileId, profileVersion: profile.profileVersion },
    adapter: "productionPromptCompiler@1.0.0",
    ...(input.skillRef ? { skillRef: input.skillRef } : {}),
    ...(profile.workflow?.workflowHash ? { workflowHash: profile.workflow.workflowHash } : {}),
    prompt: {
      stage,
      final: prompt,
      ...(input.negative && stage !== "h3_rewrite" ? { negative: input.negative } : {}),
    },
    parameters: {
      targetDurationMs,
      providerDurationSec,
      resolution,
      aspectRatio,
      seed: input.seed ?? null,
      generateAudio,
      frameCount: null,
    },
    references,
    continuity: snapshotContinuity,
    canonicalHash: "pending",
  };
  snapshotBase.canonicalHash = computeSnapshotCanonicalHash(snapshotBase);
  const body = providerBody(
    profile,
    mode,
    prompt,
    selected,
    decision.keyframeReference,
    input,
    targetDurationMs,
    providerDurationSec,
    resolution,
    aspectRatio,
    generateAudio,
  );
  return productionOk({
    body,
    prompt,
    ...(input.negative && stage !== "h3_rewrite" ? { negative: input.negative } : {}),
    mode,
    references,
    continuity: decision.continuity,
    preservedConstraints,
    optionalReductions: reductions,
    snapshot: snapshotBase,
  });
}

export function compileGenerationRequest(
  input: ProductionPromptCompilerInput,
): ProductionResult<CompiledRequest>;
export function compileGenerationRequest(
  planSlice: PlanSlice,
  manifest: MaterialManifest,
  profile: CapabilityProfile,
  options?: ProductionPromptCompilerOptions,
): ProductionResult<CompiledRequest>;
export function compileGenerationRequest(
  inputOrSlice: ProductionPromptCompilerInput | PlanSlice,
  manifest?: MaterialManifest,
  profile?: CapabilityProfile,
  options: ProductionPromptCompilerOptions = {},
): ProductionResult<CompiledRequest> {
  const input: ProductionPromptCompilerInput =
    "planSlice" in inputOrSlice
      ? (inputOrSlice as ProductionPromptCompilerInput)
      : {
          ...options,
          planSlice: inputOrSlice,
          manifest: manifest as MaterialManifest,
          profile: profile as CapabilityProfile,
        };
  return compileInput(input);
}

/** Port-shaped alias for E's compileRequest consumer. */
export function compileProductionRequest(input: {
  planRef: { planId: string; revision: number };
  groupId: string;
  manifest: MaterialManifest;
  profile: CapabilityProfile;
  slice?: PlanSlice;
  /** Decided D-009 carrier plan; takes precedence over the same key in `options`. */
  carrierPlan?: ContinuityCarrierPlan;
  /** Planner inputs; the compiler runs the planner itself. Takes precedence over `options`. */
  carrierPlanner?: ContinuityCarrierPlannerOptions;
  options?: Omit<ProductionPromptCompilerOptions, "planRef" | "groupId">;
}): ProductionResult<CompiledRequest> {
  if (!input.slice) {
    return productionError(
      "invalid_input",
      "compileProductionRequest requires a bound PlanSlice; load the slice from planRef before compiling",
      {
        details: {
          planId: input.planRef.planId,
          revision: input.planRef.revision,
          groupId: input.groupId,
        },
      },
    );
  }
  return compileGenerationRequest({
    planSlice: input.slice,
    manifest: input.manifest,
    profile: input.profile,
    planRef: input.planRef,
    groupId: input.groupId,
    ...input.options,
    ...(input.carrierPlan !== undefined ? { carrierPlan: input.carrierPlan } : {}),
    ...(input.carrierPlanner !== undefined ? { carrierPlanner: input.carrierPlanner } : {}),
  });
}
