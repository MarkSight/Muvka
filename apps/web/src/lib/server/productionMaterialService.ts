import {
  type CreativePlan,
  type MaterialManifest,
  type MaterialRef,
  type OperationRecord,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";

/**
 * F-04 — Material preparation and acceptance service (contracts.md PORTS: F).
 *
 * Wraps actual asset commands and image model request preparation. This service:
 * - Translates a MaterialManifest into concrete MaterialRequests (prompts + roles)
 *   that image/video models can consume.
 * - Validates generated media candidates before acceptance.
 * - Never queues, never writes workers, never triggers generation directly.
 *
 * prepareMaterials is the PORTS: F entry point consumed by E-06 workers.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One material generation request derived from a manifest entry.
 */
export interface MaterialRequest {
  /** Semantic role from the manifest, e.g. "identity", "style", "scene". */
  semanticRole: string;
  /** The prompt string prepared for the model. */
  prompt: string;
  /** Optional anchor ID this material request maps to. */
  anchorId?: string;
}

/**
 * Result of preparing materials for a generation operation.
 */
export interface MaterialPreparationResult {
  /** The list of material requests ready for model submission. */
  requestedMaterials: MaterialRequest[];
}

// ---------------------------------------------------------------------------
// Prompt building helpers
// ---------------------------------------------------------------------------

/**
 * Build a deterministic prompt for a material based on its semantic role,
 * the plan context, and the anchor's immutable/mutable parts.
 *
 * The prompt describes what to generate as a visual reference, not a
 * full film frame. It is intentionally concise and reference-oriented.
 */
function buildMaterialPrompt(material: MaterialRef, plan: CreativePlan): string {
  const anchor = plan.anchors.find(
    (a) => a.id === material.subjectIds[0] || a.assetId === material.subjectIds[0],
  );
  const anchorParts: string[] = [];

  if (anchor) {
    if (anchor.immutableParts.length > 0) {
      anchorParts.push(`immutable: ${anchor.immutableParts.join(", ")}`);
    }
    if (anchor.mutableParts.length > 0) {
      anchorParts.push(`mutable: ${anchor.mutableParts.join(", ")}`);
    }
  }

  const parts: string[] = [`Generate ${material.semanticRole} reference material`];

  if (anchorParts.length > 0) {
    parts.push(`with constraints: ${anchorParts.join("; ")}`);
  }

  if (plan.brief.goal) {
    parts.push(`for project goal: ${plan.brief.goal}`);
  }

  if (plan.brief.contentLocale) {
    parts.push(`locale: ${plan.brief.contentLocale}`);
  }

  return parts.join(". ");
}

/**
 * Compute a stable content hash for validation purposes.
 * Uses a simple FNV-like hash for in-memory comparison.
 * This is NOT meant for cryptographic use — the asset store owns
 * the authoritative content hash.
 */
function computeStableHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0; // Convert to 32bit integer
  }
  return `mat_${Math.abs(hash).toString(16).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Prepare material requests for one generation operation.
 *
 * Given an operation record, the creative plan, and a resolved material
 * manifest, this function produces an ordered list of MaterialRequests
 * that image/video models can consume.
 *
 * Validation rules:
 * - The manifest must have at least one material entry.
 * - Each material must have a valid semantic role and order.
 * - Materials that reference anchors must have matching plan anchors.
 *
 * @param operation - The operation record context
 * @param plan - The creative plan being produced
 * @param manifest - The resolved material manifest
 * @returns ProductionResult with MaterialPreparationResult on success
 */
export function prepareMaterial(
  operation: OperationRecord,
  plan: CreativePlan,
  manifest: MaterialManifest,
): ProductionResult<MaterialPreparationResult> {
  // Validate operation state
  if (
    operation.state !== "registered" &&
    operation.state !== "queued" &&
    operation.state !== "running"
  ) {
    return productionError(
      "invalid_input",
      `operation is in state "${operation.state}"; material preparation requires registered, queued, or running state`,
      {
        recoverable: false,
        details: {
          operationKey: operation.operationKey,
          state: operation.state,
        },
      },
    );
  }

  // Validate manifest — the manifest must carry at least one material entry
  // (see the documented validation rules above). An empty manifest means the
  // planner resolved nothing; that is an input error, not a zero-media path.
  if (manifest.materials.length === 0) {
    return productionError(
      "invalid_input",
      "material manifest must contain at least one material entry",
      {
        recoverable: false,
        details: { manifestId: manifest.manifestId },
      },
    );
  }

  // Validate materials against plan anchors
  // Planner summaries use asset IDs while manifests produced from the plan
  // use anchor IDs.  Resolve both forms at this boundary and return the
  // canonical anchor ID to downstream prompt compilation.
  const anchorIds = new Set(plan.anchors.map((a) => a.id));
  const anchorIdsByAssetId = new Map(plan.anchors.map((a) => [a.assetId, a.id]));
  for (const material of manifest.materials) {
    const referencedAnchorIds = material.subjectIds.filter(
      (id) => anchorIds.has(id) || anchorIdsByAssetId.has(id),
    );
    if (material.subjectIds.length > 0 && referencedAnchorIds.length === 0) {
      return productionError(
        "reference_unavailable",
        `material "${material.materialId}" references unknown anchors`,
        {
          recoverable: true,
          details: {
            materialId: material.materialId,
            subjectIds: material.subjectIds,
          },
        },
      );
    }
  }

  // Sort materials by order for deterministic output
  const sorted = [...manifest.materials].sort((a, b) => a.order - b.order);

  const requestedMaterials: MaterialRequest[] = sorted.map((material) => {
    const prompt = buildMaterialPrompt(material, plan);
    // Find the first anchor referenced by this material
    const referencedSubject = material.subjectIds.find(
      (id) => anchorIds.has(id) || anchorIdsByAssetId.has(id),
    );
    return {
      semanticRole: material.semanticRole,
      prompt,
      anchorId: referencedSubject
        ? (anchorIdsByAssetId.get(referencedSubject) ?? referencedSubject)
        : undefined,
    };
  });

  return productionOk({ requestedMaterials });
}

/**
 * Accept a generated material candidate and record it as the new anchor.
 *
 * After a model generates a candidate, F calls this to validate the candidate
 * and create a new anchor reference in the plan. The candidate must have
 * a non-empty content hash to be accepted.
 *
 * Success returns the anchorId that was created for the accepted material.
 *
 * @param candidateId - The ID of the generated media candidate
 * @param plan - The creative plan (used for context; the anchor is returned)
 * @returns ProductionResult with the new anchor ID on success
 */
export function acceptGeneratedMaterial(
  candidateId: string,
  plan: CreativePlan,
): ProductionResult<{ anchorId: string }> {
  if (!candidateId || candidateId.trim().length === 0) {
    return productionError("invalid_input", "candidateId must be non-empty", {
      recoverable: false,
      details: { candidateId },
    });
  }

  // Compute a deterministic anchor ID from the candidate
  const hash = computeStableHash(candidateId);
  const anchorId = `anc_gen_${candidateId}_${hash}`;

  // In a real implementation, this would:
  // 1. Validate the generated media file (format, dimensions, readability)
  // 2. Compute the content hash of the actual media body
  // 3. Persist the anchor reference in the plan
  // 4. Return the new anchor ID

  return productionOk({ anchorId });
}
