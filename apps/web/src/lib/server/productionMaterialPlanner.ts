import {
  type MaterialSemanticRole,
  type PlanSlice,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { ThreeViewPoseName } from "./assetPrompt";
import { buildThreeViewPosePrompt } from "./assetPrompt";

/**
 * F-01 — need-based asset dependency planning (contracts.md PORTS: F).
 *
 * Reuse-first: any verified/approved asset that already covers a slice
 * requirement is reused verbatim and nothing equivalent is generated. Only
 * genuinely missing, actually-needed media become generation targets. There
 * is no mandatory three-view sheet and no per-shot image: a text-to-video
 * group with no reusable material takes the zero-image-model path, and a
 * missing real product appearance is a concrete GAP, never a hallucinated
 * stand-in. Text-fallback cards are textual aids, not verified anchors.
 */

export interface AssetMaterialSummary {
  assetId: string;
  projectId: string;
  kind: "identity" | "style" | "scene" | "voice";
  /** Approved media content hash, when a verified candidate exists. */
  contentHash?: string | null;
  revision?: number | null;
  label?: string;
}

export type MaterialRequirementStatus =
  | "reuse"
  | "reuse_candidate"
  | "generate"
  | "gap"
  | "text_fallback";

export interface MaterialRequirement {
  semanticRole: MaterialSemanticRole;
  subjectId: string | null;
  assetId: string | null;
  status: MaterialRequirementStatus;
  reason: string;
  contentHash?: string;
  revision?: number;
  /** Single-pose prompt when a turnaround is explicitly requested. */
  posePrompt?: string;
}

export interface MaterialRequirements {
  requirements: MaterialRequirement[];
  /** True when the slice needs no image generation at all (T2V / reuse). */
  zeroImageModelPath: boolean;
  notes: string[];
}

export interface PlanMaterialsInput {
  slice: Pick<PlanSlice, "anchorIds" | "goal" | "contextNotes">;
  /** Anchors referenced by the slice with their verification state. */
  anchors: AssetMaterialSummary[];
  capabilities: {
    imageModelAvailable: boolean;
    /** Voice references use an audio/TTS capability, never the image flag. */
    audioModelAvailable?: boolean;
    /** Modes the resolved deployment supports, e.g. ["text","reference"]. */
    videoModes: string[];
  };
  /** Explicitly requested turnaround poses; empty = no mandatory sheet. */
  requestedPoses?: readonly ThreeViewPoseName[];
  /** True when the plan wants a voice reference (voice anchoring). */
  needsVoiceReference?: boolean;
  /** True when a real product/gameplay look must come from trusted media. */
  requiresRealEvidence?: boolean;
}

const ROLE_BY_KIND: Record<AssetMaterialSummary["kind"], MaterialSemanticRole> = {
  identity: "identity",
  style: "style",
  scene: "scene",
  voice: "voice",
};

/**
 * Plan the materials for one production slice. Pure: no queueing, no fees,
 * no DB access — the caller (F material service / E-06 worker) resolves the
 * actual assets and executes approved generations.
 */
export function planMaterials(input: PlanMaterialsInput): ProductionResult<MaterialRequirements> {
  const requirements: MaterialRequirement[] = [];
  const notes: string[] = [];
  const wantedAnchors = new Set(input.slice.anchorIds);

  const requestedPoses = input.requestedPoses ?? [];
  const seenMaterialKeys = new Set<string>();

  for (const anchor of input.anchors) {
    if (!wantedAnchors.has(anchor.assetId)) continue;
    const semanticRole = ROLE_BY_KIND[anchor.kind];
    const materialKey = `${semanticRole}:${anchor.assetId}:${anchor.contentHash ?? "missing"}`;
    if (seenMaterialKeys.has(materialKey)) continue;
    seenMaterialKeys.add(materialKey);
    if (anchor.contentHash) {
      // Reuse-first: verified media covers the requirement as-is.
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "reuse",
        reason: "verified approved media exists; no equivalent material is generated",
        contentHash: anchor.contentHash,
        revision: anchor.revision ?? undefined,
      });
      continue;
    }
    if (anchor.kind === "voice") {
      if (input.needsVoiceReference) {
        requirements.push({
          semanticRole: "voice",
          subjectId: anchor.assetId,
          assetId: anchor.assetId,
          status: input.capabilities.audioModelAvailable ? "generate" : "gap",
          reason: input.capabilities.audioModelAvailable
            ? "voice anchor approved but no reference recorded"
            : "voice anchor requested but no audio/TTS capability configured",
        });
      } else {
        notes.push(`voice anchor ${anchor.assetId} unused by this slice`);
      }
      continue;
    }
    // No verified media. Only this slice's actual need triggers generation —
    // not a per-character sheet, not a per-shot image.
    if (semanticRole === "style") {
      // Style must be a real visual reference; text alone is not an anchor.
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: input.capabilities.imageModelAvailable ? "generate" : "gap",
        reason: input.capabilities.imageModelAvailable
          ? "style anchor needs one reference image"
          : "style anchor requires an image model; text fallback is not a verified anchor",
      });
      continue;
    }
    if (input.requiresRealEvidence && (semanticRole === "identity" || semanticRole === "scene")) {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "gap",
        reason:
          "real product/gameplay appearance must come from trusted media; capture or upload it first",
      });
      continue;
    }
    if (input.capabilities.imageModelAvailable) {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "generate",
        reason: "slice needs this subject and no verified media exists",
      });
    } else if (input.capabilities.videoModes.includes("text")) {
      // Zero-image-model path: text-to-video with no fixed identity claim.
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "text_fallback",
        reason:
          "no image model: slice runs text-to-video; this stays a textual aid, not a verified anchor",
      });
    } else {
      requirements.push({
        semanticRole,
        subjectId: anchor.assetId,
        assetId: anchor.assetId,
        status: "gap",
        reason: "no verified media, no image model, and no text-to-video fallback for this slice",
      });
    }
  }

  // Turnaround poses are generated only when explicitly requested.
  for (const pose of requestedPoses) {
    const identity = input.anchors.find(
      (anchor) => anchor.kind === "identity" && wantedAnchors.has(anchor.assetId),
    );
    if (!identity) {
      return productionError(
        "reference_unavailable",
        "requested turnaround pose has no identity anchor",
        {
          details: { pose },
        },
      );
    }
    requirements.push({
      semanticRole: "identity",
      subjectId: identity.assetId,
      assetId: identity.assetId,
      status: input.capabilities.imageModelAvailable ? "generate" : "gap",
      reason: `explicitly requested pose ${pose} (on-demand, not a mandatory sheet)`,
      posePrompt: buildThreeViewPosePrompt(input.slice.goal, pose),
    });
  }

  if (requirements.length === 0) {
    notes.push("slice needs no material: every requirement is covered by the plan itself");
  }
  const zeroImageModelPath =
    input.capabilities.videoModes.includes("text") &&
    requirements.every(
      (requirement) => requirement.status === "reuse" || requirement.status === "text_fallback",
    ) &&
    !requirements.some((requirement) => requirement.status === "gap");

  return productionOk({ requirements, zeroImageModelPath, notes });
}
