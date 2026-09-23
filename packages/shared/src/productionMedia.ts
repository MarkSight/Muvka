import { z } from "zod";
import {
  GenerationModeSchema,
  type ProductionErrorCode,
  type ProductionResult,
  RationalFpsSchema,
  productionError,
  productionOk,
} from "./creativePlan.js";
import { PlanIdSchema } from "./creativePlan.js";

/**
 * MP — the material / model boundary shared by F (prepare), B (compile and
 * transport) and E (freeze, execute, recover). See contracts.md §MP.
 *
 * MaterialRef carries internal semantic roles only. Mapping a semantic role
 * onto a vendor-specific request role is B's job; UI and skills never invent
 * provider roles. Subject bindings are deliberately NOT 1:1 with images: one
 * subject may appear in several materials and one material may depict several
 * subjects.
 */

// ---------------------------------------------------------------------------
// Material refs and manifests
// ---------------------------------------------------------------------------

export const MaterialModalitySchema = z.enum(["image", "video", "audio", "text"]);
export type MaterialModality = z.infer<typeof MaterialModalitySchema>;

/** Internal semantic role of one piece of input material. */
export const MaterialSemanticRoleSchema = z.enum([
  "identity",
  "style",
  "scene",
  "prop",
  "product_reference",
  "gameplay_evidence",
  "first_frame",
  "last_frame",
  "motion_reference",
  "audio_follow",
  "audio_reference",
  "video_reference",
  "voice",
  "narration",
  "sfx",
  // audio track extracted from a video reference material
  "video_reference_audio_track",
]);
export type MaterialSemanticRole = z.infer<typeof MaterialSemanticRoleSchema>;

/** Which modalities a semantic role can legally ride on. */
export const MATERIAL_ROLE_MODALITIES: Record<MaterialSemanticRole, MaterialModality[]> = {
  identity: ["image", "video", "text"],
  style: ["image", "video"],
  scene: ["image", "video", "text"],
  prop: ["image", "video", "text"],
  product_reference: ["image", "video"],
  gameplay_evidence: ["image", "video"],
  first_frame: ["image"],
  last_frame: ["image"],
  motion_reference: ["video"],
  audio_follow: ["audio"],
  audio_reference: ["audio"],
  video_reference: ["video"],
  voice: ["audio", "text"],
  narration: ["audio", "text"],
  sfx: ["text"],
  video_reference_audio_track: ["audio"],
};

export const MaterialRefSchema = z
  .object({
    materialId: PlanIdSchema,
    /** Existing asset this material came from (either asset or candidate). */
    assetId: PlanIdSchema.optional(),
    candidateId: PlanIdSchema.optional(),
    /** Asset/candidate version the material is pinned to (≥ 1 when present). */
    revision: z.number().int().positive().optional(),
    /** Content hash of the actual media body. */
    contentHash: z.string().min(1).max(256).optional(),
    modality: MaterialModalitySchema,
    semanticRole: MaterialSemanticRoleSchema,
    /** Anchors/subjects depicted; many-to-many with materials by design. */
    subjectIds: z.array(PlanIdSchema).max(50).default([]),
    /** Required materials cannot be dropped; optional ones may be reduced by B. */
    required: z.boolean().default(false),
    /** Stable ordering used for deterministic prompt numbering. */
    order: z.number().int().nonnegative(),
    /** Reference to an F-owned preprocessing step (trim/scale/extract…). */
    preprocessRef: PlanIdSchema.optional(),
  })
  .strict();
export type MaterialRef = z.infer<typeof MaterialRefSchema>;

export const MaterialManifestSchema = z
  .object({
    manifestId: PlanIdSchema,
    planId: PlanIdSchema.optional(),
    planRevision: z.number().int().nonnegative().optional(),
    materials: z.array(MaterialRefSchema).max(200).default([]),
  })
  .strict();
export type MaterialManifest = z.infer<typeof MaterialManifestSchema>;

/**
 * Preserve every subject responsibility when the same media content appears
 * in more than one semantic entry. Entries remain separate because one body
 * may legitimately carry multiple semantic roles; carrier planning may later
 * transport that body once without erasing those roles.
 */
export function mergeMaterialSubjectsByContentHash(
  materials: readonly MaterialRef[],
): MaterialRef[] {
  const subjectsByHash = new Map<string, Set<string>>();
  for (const material of materials) {
    if (!material.contentHash) continue;
    const subjects = subjectsByHash.get(material.contentHash) ?? new Set<string>();
    for (const subjectId of material.subjectIds) subjects.add(subjectId);
    subjectsByHash.set(material.contentHash, subjects);
  }
  return materials.map((material) => {
    if (!material.contentHash) return material;
    return {
      ...material,
      subjectIds: [...(subjectsByHash.get(material.contentHash) ?? [])].sort(),
    };
  });
}

/** Validate manifest shape: unique ids, unique order per list, role/modality fit. */
export function validateMaterialManifest(input: unknown): ProductionResult<MaterialManifest> {
  const parsed = MaterialManifestSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "material manifest schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  const manifest = parsed.data;
  const materialIds = manifest.materials.map((material) => material.materialId);
  const duplicateIds = materialIds.filter((id, index) => materialIds.indexOf(id) !== index);
  if (duplicateIds.length > 0) {
    return productionError("invalid_input", "duplicate material ids", {
      details: { duplicateMaterialIds: [...new Set(duplicateIds)] },
    });
  }
  const orders = manifest.materials.map((material) => material.order);
  const duplicateOrders = orders.filter((order, index) => orders.indexOf(order) !== index);
  if (duplicateOrders.length > 0) {
    return productionError("invalid_input", "duplicate material order values", {
      details: { duplicateOrders: [...new Set(duplicateOrders)] },
    });
  }
  for (const material of manifest.materials) {
    const allowed = MATERIAL_ROLE_MODALITIES[material.semanticRole];
    if (!allowed.includes(material.modality)) {
      return productionError(
        "invalid_input",
        `semantic role ${material.semanticRole} cannot ride on ${material.modality}`,
        { details: { materialId: material.materialId } },
      );
    }
    if (material.required && !material.contentHash) {
      return productionError("reference_unavailable", "required material has no content hash", {
        details: { materialId: material.materialId },
      });
    }
  }
  return productionOk({
    ...manifest,
    materials: mergeMaterialSubjectsByContentHash(manifest.materials),
  });
}

// ---------------------------------------------------------------------------
// Capability profiles — contract version and live health stay separate
// ---------------------------------------------------------------------------

/** Where in the prompt pipeline this deployment wants instructions. */
export const PromptStageSchema = z.enum(["creative_instruction", "h3_rewrite"]);
export type PromptStage = z.infer<typeof PromptStageSchema>;

export const CapabilityConstraintsSchema = z
  .object({
    minDurationMs: z.number().int().positive(),
    maxDurationMs: z.number().int().positive(),
    maxImages: z.number().int().nonnegative(),
    maxVideos: z.number().int().nonnegative(),
    maxAudios: z.number().int().nonnegative(),
    maxTotalReferences: z.number().int().nonnegative(),
    /** none = silent, optional = per request, always = forced audio. */
    audio: z.enum(["none", "optional", "always"]),
    resolutions: z.array(z.string().min(1).max(40)).min(1),
    aspectRatios: z.array(z.string().min(1).max(20)).min(1),
  })
  .strict()
  .refine(({ minDurationMs, maxDurationMs }) => minDurationMs <= maxDurationMs, {
    message: "minDurationMs must not exceed maxDurationMs",
  });
export type CapabilityConstraints = z.infer<typeof CapabilityConstraintsSchema>;

export const CapabilityProfileSchema = z
  .object({
    profileId: PlanIdSchema,
    /** Contract publication version — changes only when the contract changes. */
    profileVersion: z.number().int().positive(),
    provider: z.string().min(1).max(100),
    /** Endpoint family, e.g. minimax_h3_v2 / volcengine_ark / comfyui_local. */
    service: z.string().min(1).max(100),
    modelId: z.string().min(1).max(200),
    modes: z.array(GenerationModeSchema).min(1),
    promptStage: PromptStageSchema,
    constraints: CapabilityConstraintsSchema,
    /** Mode pairs this deployment forbids combining, e.g. first_last × reference. */
    exclusiveModePairs: z
      .array(z.tuple([GenerationModeSchema, GenerationModeSchema]))
      .max(32)
      .default([]),
    /** Local workflow identity; required together when service is comfyui_local. */
    workflow: z
      .object({
        workflowId: z.string().min(1),
        workflowHash: z.string().min(1).max(256),
        nodeMappingVersion: z.string().min(1).max(100),
      })
      .strict()
      .optional(),
    /** Whether the account may use this profile at all. */
    accountEnabled: z.boolean().default(false),
    /** Live health evidence — probed separately so contract hashes stay stable. */
    health: z
      .object({
        status: z.enum(["unknown", "healthy", "degraded", "down"]),
        checkedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .default({ status: "unknown", checkedAtMs: 0 }),
  })
  .strict()
  .refine((profile) => profile.service !== "comfyui_local" || profile.workflow !== undefined, {
    message: "comfyui_local profiles must declare a workflow",
  })
  .refine(
    (profile) =>
      profile.exclusiveModePairs.every(
        ([a, b]) => profile.modes.includes(a) && profile.modes.includes(b) && a !== b,
      ),
    { message: "exclusiveModePairs must reference distinct declared modes" },
  );
export type CapabilityProfile = z.infer<typeof CapabilityProfileSchema>;

export function validateCapabilityProfile(input: unknown): ProductionResult<CapabilityProfile> {
  const parsed = CapabilityProfileSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "capability profile schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}

// ---------------------------------------------------------------------------
// Mode/material legality — illegal mixtures are rejected, never repaired
// ---------------------------------------------------------------------------

const FRAME_ROLES: Set<string> = new Set(["first_frame", "last_frame"] as const);

/**
 * Domain-level mode/material compatibility. Provider-specific rules (e.g.
 * Seedance edit needing adaptive + duration=-1) belong to B; this check only
 * stops structurally illegal mixtures from ever reaching compile.
 */
export function checkModeMaterialCompatibility(
  mode: z.infer<typeof GenerationModeSchema>,
  materials: readonly MaterialRef[],
): ProductionResult<true> {
  const firstFrames = materials.filter(
    (m) => m.semanticRole === "first_frame" && m.modality === "image",
  );
  const lastFrames = materials.filter(
    (m) => m.semanticRole === "last_frame" && m.modality === "image",
  );
  const motionRefs = materials.filter(
    (m) => m.semanticRole === "motion_reference" && m.modality === "video",
  );
  const genericMediaRefs = materials.filter(
    (m) => m.modality !== "text" && !FRAME_ROLES.has(m.semanticRole),
  );

  switch (mode) {
    case "text":
      if (materials.some((m) => m.modality !== "text")) {
        return productionError("invalid_input", "text mode must not carry media references", {
          details: { mode },
        });
      }
      break;
    case "fl2va":
      // FL2VA deployment binding: no generic reference materials allowed.
      // Accepts text-only, first-only, last-only, or first+last frame combos.
      if (genericMediaRefs.length > 0) {
        return productionError(
          "invalid_input",
          "fl2va mode must not carry generic reference materials",
          { details: { mode, genericMediaRefs: genericMediaRefs.length } },
        );
      }
      if (firstFrames.length > 1 || lastFrames.length > 1) {
        return productionError(
          "invalid_input",
          "fl2va mode allows at most one first and one last frame",
          { details: { mode, firstFrames: firstFrames.length, lastFrames: lastFrames.length } },
        );
      }
      break;
    case "first":
      if (firstFrames.length !== 1 || lastFrames.length > 0 || genericMediaRefs.length > 0) {
        return productionError("invalid_input", "first mode needs exactly one first frame", {
          details: {
            mode,
            firstFrames: firstFrames.length,
            lastFrames: lastFrames.length,
            genericMediaRefs: genericMediaRefs.length,
          },
        });
      }
      break;
    case "last":
      if (lastFrames.length !== 1 || firstFrames.length > 0 || genericMediaRefs.length > 0) {
        return productionError("invalid_input", "last mode needs exactly one last frame", {
          details: {
            mode,
            firstFrames: firstFrames.length,
            lastFrames: lastFrames.length,
            genericMediaRefs: genericMediaRefs.length,
          },
        });
      }
      break;
    case "first_last":
      if (firstFrames.length !== 1 || lastFrames.length !== 1 || genericMediaRefs.length > 0) {
        return productionError(
          "invalid_input",
          "first_last mode needs exactly one first and one last frame",
          {
            details: {
              mode,
              firstFrames: firstFrames.length,
              lastFrames: lastFrames.length,
              genericMediaRefs: genericMediaRefs.length,
            },
          },
        );
      }
      break;
    case "reference":
    case "ref2va":
      if (firstFrames.length > 0 || lastFrames.length > 0) {
        return productionError("invalid_input", `${mode} mode must not carry frame references`, {
          details: { mode },
        });
      }
      if (!materials.some((m) => m.modality !== "text")) {
        return productionError(
          "invalid_input",
          "reference mode requires at least one media reference",
          {
            details: { mode },
          },
        );
      }
      break;
    case "edit":
    case "extend":
      if (motionRefs.length < 1) {
        return productionError(
          "reference_unavailable",
          `${mode} mode requires a motion reference`,
          {
            details: { mode, motionRefs: motionRefs.length },
          },
        );
      }
      if (firstFrames.length > 1 || lastFrames.length > 1) {
        return productionError("invalid_input", `${mode} mode allows at most one frame reference`, {
          details: { mode },
        });
      }
      break;
  }

  const frameMaterials = materials.filter((m) => FRAME_ROLES.has(m.semanticRole));
  if (mode === "first_last" && frameMaterials.length !== 2) {
    return productionError("invalid_input", "first_last mode carries exactly two frames", {
      details: { mode, frameCount: frameMaterials.length },
    });
  }
  return productionOk(true);
}

// ---------------------------------------------------------------------------
// Generation snapshot — the frozen request identity every reader trusts
// ---------------------------------------------------------------------------

export const SnapshotReferenceSchema = z
  .object({
    materialId: PlanIdSchema,
    /** Content hash of what was ACTUALLY sent, after any reduction. */
    contentHash: z.string().min(1).max(256),
    semanticRole: MaterialSemanticRoleSchema,
    /** Vendor-facing role filled by B at compile time. */
    providerRole: z.string().min(1).max(100).optional(),
    /** Subjects this transported body was responsible for in the manifest. */
    subjectIds: z.array(PlanIdSchema).max(50).optional(),
    order: z.number().int().nonnegative(),
  })
  .strict();
export type SnapshotReference = z.infer<typeof SnapshotReferenceSchema>;

/** The carrier that a frozen request proved for one required subject. */
export const SnapshotSubjectCoverageSchema = z.discriminatedUnion("kind", [
  z
    .object({
      subjectId: PlanIdSchema,
      kind: z.literal("material"),
      materialId: PlanIdSchema,
    })
    .strict(),
  z
    .object({
      subjectId: PlanIdSchema,
      kind: z.literal("keyframe"),
      keyframeId: PlanIdSchema,
      materialId: PlanIdSchema.optional(),
    })
    .strict(),
]);

/** D-009 carrier evidence frozen alongside the exact transported references. */
export const SnapshotContinuitySchema = z
  .object({
    source: z.enum(["carrier_plan", "compiler_legacy"]),
    requiredSubjects: z.array(PlanIdSchema).max(200),
    coverage: z.array(SnapshotSubjectCoverageSchema).max(200),
    dischargedByKeyframe: z.array(PlanIdSchema).max(200),
    keyframeCarrier: z
      .object({
        storyboardId: PlanIdSchema,
        role: z.literal("first_frame"),
        contentHash: z.string().min(1).max(256),
        subjectIds: z.array(PlanIdSchema).max(50),
        materialId: PlanIdSchema.optional(),
      })
      .strict()
      .nullable(),
    optionalReductions: z
      .array(
        z
          .object({
            materialId: PlanIdSchema.optional(),
            field: z.string().min(1).max(128).optional(),
            reason: z.string().min(1).max(1000),
            source: z.enum(["carrier_plan", "compiler"]).optional(),
          })
          .strict(),
      )
      .max(200),
  })
  .strict()
  .superRefine((continuity, ctx) => {
    const required = new Set(continuity.requiredSubjects);
    if (required.size !== continuity.requiredSubjects.length) {
      ctx.addIssue({ code: "custom", message: "requiredSubjects must be unique" });
    }
    const coverageBySubject = new Map<string, z.infer<typeof SnapshotSubjectCoverageSchema>>();
    for (const item of continuity.coverage) {
      if (!required.has(item.subjectId)) {
        ctx.addIssue({
          code: "custom",
          message: `coverage contains non-required subject ${item.subjectId}`,
        });
      }
      if (coverageBySubject.has(item.subjectId)) {
        ctx.addIssue({ code: "custom", message: `coverage duplicates subject ${item.subjectId}` });
      }
      coverageBySubject.set(item.subjectId, item);
    }
    for (const subjectId of required) {
      if (!coverageBySubject.has(subjectId)) {
        ctx.addIssue({
          code: "custom",
          message: `required subject ${subjectId} has no frozen carrier`,
        });
      }
    }
  });
export type SnapshotContinuity = z.infer<typeof SnapshotContinuitySchema>;

const GenerationSnapshotObjectSchema = z
  .object({
    snapshotId: PlanIdSchema,
    mode: GenerationModeSchema,
    planRef: z.object({ planId: PlanIdSchema, revision: z.number().int().nonnegative() }).strict(),
    groupId: PlanIdSchema,
    profileRef: z
      .object({ profileId: PlanIdSchema, profileVersion: z.number().int().positive() })
      .strict(),
    /** Adapter/implementation version, e.g. "vendorVideo@2.1.0". */
    adapter: z.string().min(1).max(200),
    /** Skill version that authored the prompt, when one did. */
    skillRef: z.string().min(1).max(200).optional(),
    workflowHash: z.string().min(1).max(256).optional(),
    prompt: z
      .object({
        stage: PromptStageSchema,
        final: z.string().min(1),
        negative: z.string().max(4000).optional(),
      })
      .strict(),
    parameters: z
      .object({
        /** Domain target duration — always a positive integer of ms. */
        targetDurationMs: z.number().int().positive(),
        /** Provider-facing duration after adapter conversion; -1 = provider auto. */
        providerDurationSec: z
          .number()
          .int()
          .nullable()
          .refine((value) => value === null || value === -1 || value > 0, {
            message: "providerDurationSec must be null, -1 (auto) or positive",
          }),
        resolution: z.string().min(1).max(40).nullable().default(null),
        aspectRatio: z.string().min(1).max(20).nullable().default(null),
        seed: z.string().min(1).max(100).nullable().default(null),
        generateAudio: z.boolean().default(false),
        frameCount: z.number().int().nonnegative().nullable().default(null),
      })
      .strict(),
    /** Ordered list of references actually sent — media identity, never URLs. */
    references: z.array(SnapshotReferenceSchema).max(200),
    /** Optional only for legacy snapshots written before D-009 evidence was frozen. */
    continuity: SnapshotContinuitySchema.optional(),
    /** Approval/budget linkage recorded at freeze time. */
    approvalRef: z
      .object({
        budgetEventId: PlanIdSchema.optional(),
        decidedBy: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    /** Stable identity hash over the canonical form (secrets/URL tokens ignored). */
    canonicalHash: z.string().min(1).max(256),
  })
  .strict();
export const GenerationSnapshotSchema = GenerationSnapshotObjectSchema.superRefine(
  (snapshot, ctx) => {
    const continuity = snapshot.continuity;
    if (!continuity) return; // Legacy snapshot: readable, but has no D-009 proof.

    for (const [index, reference] of snapshot.references.entries()) {
      if (reference.subjectIds === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["references", index, "subjectIds"],
          message: "new continuity snapshots must freeze subjectIds for every reference",
        });
      }
    }

    const referenceById = new Map(
      snapshot.references.map((reference) => [reference.materialId, reference]),
    );
    for (const [index, coverage] of continuity.coverage.entries()) {
      if (coverage.kind === "material") {
        const reference = referenceById.get(coverage.materialId);
        if (!reference?.subjectIds?.includes(coverage.subjectId)) {
          ctx.addIssue({
            code: "custom",
            path: ["continuity", "coverage", index],
            message: `material coverage for ${coverage.subjectId} is absent from the frozen reference`,
          });
        }
      } else if (!continuity.keyframeCarrier?.subjectIds.includes(coverage.subjectId)) {
        ctx.addIssue({
          code: "custom",
          path: ["continuity", "coverage", index],
          message: `keyframe coverage for ${coverage.subjectId} is absent from the frozen keyframe`,
        });
      }
    }

    const keyframe = continuity.keyframeCarrier;
    if (keyframe) {
      const referenceId = keyframe.materialId ?? keyframe.storyboardId;
      const reference = referenceById.get(referenceId);
      if (
        !reference ||
        reference.contentHash !== keyframe.contentHash ||
        !keyframe.subjectIds.every((subjectId) => reference.subjectIds?.includes(subjectId))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["continuity", "keyframeCarrier"],
          message: "keyframe carrier is not verifiable against an actual frozen reference",
        });
      }
    }
  },
);
/** Stable allow-list for readers that strip non-identity transport diagnostics. */
export const GENERATION_SNAPSHOT_KEYS = Object.freeze(
  Object.keys(GenerationSnapshotObjectSchema.shape),
);
export type GenerationSnapshot = z.infer<typeof GenerationSnapshotSchema>;

const SECRET_KEY_PATTERN = /(token|secret|password|api_?key|authorization|signature)/i;
const SIGNED_URL_QUERY_PATTERN = /^(https?:\/\/[^\s?]+)\?.*$/i;

/**
 * Canonical JSON: object keys sorted, secret-ish keys dropped, signed-URL
 * query strings reduced to the bare URL. Media content, roles, audio and seed
 * are preserved — they ARE the identity.
 */
export function canonicalSnapshotJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string") {
      const bare = SIGNED_URL_QUERY_PATTERN.exec(value);
      const bareUrl = bare?.[1];
      return JSON.stringify(bareUrl !== undefined ? bareUrl : value);
    }
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSnapshotJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => !SECRET_KEY_PATTERN.test(key))
    .sort();
  const body = keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalSnapshotJson((value as Record<string, unknown>)[key])}`,
    )
    .join(",");
  return `{${body}}`;
}

/** Default in-process stable hash (cyrb53-style 64-bit mix; deterministic,
 * not cryptographic). Callers that need sha256 substitute their own function. */
export function defaultStableHash(input: string): string {
  let h1 = 0xdead_beef;
  let h2 = 0x41c6_ce57;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `stable_${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Recompute a snapshot's canonical hash from its own content. The stored
 * `canonicalHash` must equal this for the snapshot to be trusted.
 *
 * Canonical identity is a projection onto the known schema fields: unknown or
 * secret-ish keys never influence it, and references are sorted by materialId
 * so array-order drift cannot change media identity. Media content hashes,
 * roles, audio and seed stay in the projection — they ARE identity.
 */
export function computeSnapshotCanonicalHash(
  snapshot: GenerationSnapshot,
  hash: (input: string) => string = defaultStableHash,
): string {
  const references = [...snapshot.references].sort((a, b) =>
    a.materialId === b.materialId ? a.order - b.order : a.materialId < b.materialId ? -1 : 1,
  );
  const projection = {
    snapshotId: snapshot.snapshotId,
    mode: snapshot.mode,
    planRef: snapshot.planRef,
    groupId: snapshot.groupId,
    profileRef: snapshot.profileRef,
    adapter: snapshot.adapter,
    skillRef: snapshot.skillRef ?? null,
    workflowHash: snapshot.workflowHash ?? null,
    prompt: snapshot.prompt,
    parameters: snapshot.parameters,
    references,
    approvalRef: snapshot.approvalRef ?? null,
  };
  return hash(canonicalSnapshotJson(projection));
}

// ---------------------------------------------------------------------------
// Generation outcomes — explicit branches for submit/poll/download
// ---------------------------------------------------------------------------

export const AudioTrackInfoSchema = z
  .object({
    durationMs: z.number().int().nonnegative(),
    sampleRate: z.number().int().positive().nullable().default(null),
    channels: z.number().int().positive().nullable().default(null),
  })
  .strict();
export type AudioTrackInfo = z.infer<typeof AudioTrackInfoSchema>;

export const GeneratedMediaSchema = z
  .object({
    candidateId: PlanIdSchema,
    mediaType: z.enum(["video", "image", "audio"]),
    contentHash: z.string().min(1).max(256),
    location: z
      .object({
        kind: z.enum(["local_path", "remote_url"]),
        value: z.string().min(1).max(2000),
      })
      .strict(),
    durationMs: z.number().int().positive().nullable().default(null),
    widthPx: z.number().int().positive().nullable().default(null),
    heightPx: z.number().int().positive().nullable().default(null),
    fps: RationalFpsSchema.nullable().default(null),
    hasAudio: z.boolean().default(false),
    /** True when the generated media carries a native audio track (e.g. H3
     * video+audio VAE decode). When true, the audio data is embedded in the
     * media file and does not need a separate audio file or TTS fallback. */
    nativeAudio: z.boolean().default(false),
    /** Detailed audio track information probed from the generated media.
     * Populated when nativeAudio is true or when hasAudio is confirmed by
     * ffprobe. Null when no audio information has been probed. */
    audioTrackInfo: AudioTrackInfoSchema.nullable().default(null),
  })
  .strict();
export type GeneratedMedia = z.infer<typeof GeneratedMediaSchema>;

/**
 * `accepted` = remote took the job (jobId saved immediately);
 * `succeeded` = media downloaded and hashed;
 * `generated_with_audio` = video+audio combined generation succeeded (same as
 *   succeeded but carries a guarantee that the media has native audio);
 * `failed` carries whether the submission ever got accepted;
 * `submission_unknown` = timeout before receipt — recover via requestKey or
 * provider query, never by blind resubmission.
 */
export const GenerationOutcomeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("accepted"), jobId: z.string().min(1).max(200) }).strict(),
  z.object({ state: z.literal("succeeded"), media: GeneratedMediaSchema }).strict(),
  z
    .object({
      state: z.literal("generated_with_audio"),
      media: GeneratedMediaSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("failed"),
      code: z.string().min(1).max(100),
      accepted: z.boolean(),
      message: z.string().max(2000).optional(),
      remoteJobId: z.string().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("submission_unknown"),
      submittedAtMs: z.number().int().nonnegative(),
      requestKey: z.string().min(1).max(200).optional(),
    })
    .strict(),
]);
export type GenerationOutcome = z.infer<typeof GenerationOutcomeSchema>;

/** Type-guard helpers so E/C consumers never string-compare states ad hoc. */
export function isOutcomeTerminal(
  outcome: GenerationOutcome,
): outcome is Extract<
  GenerationOutcome,
  { state: "succeeded" | "generated_with_audio" | "failed" }
> {
  return (
    outcome.state === "succeeded" ||
    outcome.state === "generated_with_audio" ||
    outcome.state === "failed"
  );
}

export function outcomeErrorCode(outcome: GenerationOutcome): ProductionErrorCode | null {
  return outcome.state === "failed" ? "invalid_input" : null;
}
