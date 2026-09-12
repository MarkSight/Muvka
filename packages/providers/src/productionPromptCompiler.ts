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
  type SnapshotReference,
  checkModeMaterialCompatibility,
  computeSnapshotCanonicalHash,
  defaultStableHash,
  productionError,
  productionOk,
  validateMaterialManifest,
} from "@markartland/shared";

/**
 * B-03 — the one pure compiler between a plan/material manifest and a
 * provider adapter. It builds an ordered semantic body plus the frozen
 * GenerationSnapshot. Material bodies stay outside the plan; only stable
 * ids, hashes, duties and order cross this boundary.
 */

export interface ManualPromptLock {
  text: string;
  locked: boolean;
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
}

export interface OptionalReduction {
  materialId?: string;
  field?: string;
  reason: string;
}

export interface CompiledRequest {
  /** Provider-shaped semantic body. Media locations are resolved by E/B. */
  body: Record<string, unknown>;
  prompt: string;
  negative?: string;
  /** Exact material order and vendor role used by this request. */
  references: SnapshotReference[];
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

const IMAGE_ROLES = new Set([
  "identity",
  "style",
  "scene",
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

function bodyContent(prompt: string, selected: readonly MaterialRef[]): Record<string, unknown>[] {
  return [
    { type: "text", text: prompt },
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
  options: ProductionPromptCompilerOptions,
  targetDurationMs: number,
  providerDurationSec: number,
  resolution: string | null,
  aspectRatio: string | null,
  generateAudio: boolean,
): Record<string, unknown> {
  const content = bodyContent(prompt, selected);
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
      materialIds: selected.map((material) => material.materialId),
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
    ...(selected.length ? { materialIds: selected.map((material) => material.materialId) } : {}),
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
  const mode = input.mode ?? modeFromMaterials(ordered.map(({ material }) => material));
  if (!profile.modes.includes(mode)) {
    return productionError(
      "invalid_input",
      `profile ${profile.profileId} does not support mode ${mode}`,
      {
        details: { mode, profileId: profile.profileId },
      },
    );
  }
  const materialModeResult = checkModeMaterialCompatibility(
    mode,
    ordered.map(({ material }) => material),
  );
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
  const candidates = ordered
    .map(({ material }) => material)
    .filter((material) => !(material.modality === "text" && material.semanticRole === "sfx"));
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
  ];
  if (input.negative && stage === "h3_rewrite") {
    reductions.push({
      field: "negative",
      reason: "selected H3 prompt stage has no negative-prompt input",
    });
  }
  const generateAudio =
    profile.constraints.audio === "always" ||
    (profile.constraints.audio === "optional" && input.generateAudio === true);
  const references: SnapshotReference[] = selected
    .filter((material) => material.modality !== "text")
    .map((material) => ({
      materialId: material.materialId,
      contentHash: material.contentHash as string,
      semanticRole: material.semanticRole,
      providerRole: providerRole(material),
      order: material.order,
    }));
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
    canonicalHash: "pending",
  };
  snapshotBase.canonicalHash = computeSnapshotCanonicalHash(snapshotBase);
  const body = providerBody(
    profile,
    mode,
    prompt,
    selected,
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
    references,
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
  });
}
