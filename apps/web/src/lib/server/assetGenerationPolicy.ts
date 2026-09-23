import { createHash } from "node:crypto";
import {
  type AssetStructured,
  type AssetVisualSpec,
  type MaterialManifest,
  type MaterialSemanticRole,
  canonicalJsonStringify,
  readAssetVisualSpec,
  validateMaterialManifest,
} from "@markartland/shared";

export type AssetGenerationMode = "initial" | "preserve_identity" | "replace_identity";

export interface AssetCanonicalImage {
  candidateId: string | null;
  contentHash: string | null;
  revision?: number;
}

export interface AssetGenerationPolicyInput {
  asset: {
    id: string;
    type: "character" | "scene" | "prop";
    structured?: AssetStructured;
  };
  canonicalImage?: AssetCanonicalImage | null;
  requestedMode?: "preserve_identity" | "replace_identity";
  confirmed?: unknown;
  expectedSelectedCandidateId?: string | null;
}

export interface AssetGenerationPlan {
  mode: AssetGenerationMode;
  manifest: MaterialManifest;
  semanticRole: Extract<MaterialSemanticRole, "identity" | "scene" | "prop">;
  /** Present when a text MaterialRef points at canonical visualSpec evidence. */
  textEvidence?: AssetVisualSpec;
}

export type AssetGenerationPolicyFailureCode =
  | "invalid_asset_type"
  | "visual_spec_unavailable"
  | "reference_unavailable"
  | "replace_confirmation_required"
  | "selected_candidate_changed";

export type AssetGenerationPolicyResult =
  | { ok: true; value: AssetGenerationPlan }
  | { ok: false; code: AssetGenerationPolicyFailureCode; message: string };

function fail(
  code: AssetGenerationPolicyFailureCode,
  message: string,
): AssetGenerationPolicyResult {
  return { ok: false, code, message };
}

function semanticRoleFor(
  type: AssetGenerationPolicyInput["asset"]["type"],
): AssetGenerationPlan["semanticRole"] {
  if (type === "character") return "identity";
  if (type === "scene") return "scene";
  return "prop";
}

function hashVisualSpec(spec: AssetVisualSpec): string {
  return createHash("sha256").update(canonicalJsonStringify(spec), "utf8").digest("hex");
}

function textEvidencePlan(
  input: AssetGenerationPolicyInput,
  mode: "initial" | "replace_identity",
  semanticRole: AssetGenerationPlan["semanticRole"],
): AssetGenerationPolicyResult {
  const read = readAssetVisualSpec(input.asset.structured);
  if (read.status !== "available") {
    return fail(
      "visual_spec_unavailable",
      `asset visual specification is ${read.reason}; generation cannot preserve its facts`,
    );
  }
  const manifest = {
    manifestId: `asset-generation-${input.asset.id}-${mode}`,
    materials: [
      {
        materialId: `asset-visual-spec-${input.asset.id}`,
        assetId: input.asset.id,
        contentHash: hashVisualSpec(read.value),
        modality: "text" as const,
        semanticRole,
        subjectIds: [input.asset.id],
        required: true,
        order: 0,
      },
    ],
  };
  const validated = validateMaterialManifest(manifest);
  if (!validated.ok) return fail("reference_unavailable", validated.message);
  return {
    ok: true,
    value: { mode, manifest: validated.value, semanticRole, textEvidence: read.value },
  };
}

/** Pure admission policy; it never dispatches, mutates selection, or calls a provider. */
export function planAssetGeneration(
  input: AssetGenerationPolicyInput,
): AssetGenerationPolicyResult {
  const semanticRole = semanticRoleFor(input.asset.type);
  const canonicalImage = input.canonicalImage ?? null;
  const mode: AssetGenerationMode =
    input.requestedMode ?? (canonicalImage ? "preserve_identity" : "initial");

  if (mode === "replace_identity") {
    if (input.confirmed !== true) {
      return fail("replace_confirmation_required", "replace_identity requires confirmed === true");
    }
    if (
      !canonicalImage?.candidateId ||
      input.expectedSelectedCandidateId !== canonicalImage.candidateId
    ) {
      return fail(
        "selected_candidate_changed",
        "selected candidate changed after replace_identity was confirmed",
      );
    }
    return textEvidencePlan(input, mode, semanticRole);
  }

  if (mode === "initial") return textEvidencePlan(input, mode, semanticRole);
  if (!canonicalImage?.contentHash) {
    return fail("reference_unavailable", "canonical image is missing a content hash");
  }
  const manifest = validateMaterialManifest({
    manifestId: `asset-generation-${input.asset.id}-preserve`,
    materials: [
      {
        materialId: canonicalImage.candidateId ?? `asset-image-${input.asset.id}`,
        assetId: input.asset.id,
        ...(canonicalImage.candidateId ? { candidateId: canonicalImage.candidateId } : {}),
        ...(canonicalImage.revision ? { revision: canonicalImage.revision } : {}),
        contentHash: canonicalImage.contentHash,
        modality: "image",
        semanticRole,
        subjectIds: [input.asset.id],
        required: true,
        order: 0,
      },
    ],
  });
  if (!manifest.ok) return fail("reference_unavailable", manifest.message);
  return {
    ok: true,
    value: { mode: "preserve_identity", manifest: manifest.value, semanticRole },
  };
}
