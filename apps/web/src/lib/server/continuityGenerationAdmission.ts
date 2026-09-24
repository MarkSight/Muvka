import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  mediaAssetVersions,
  mediaCandidates,
  scriptEpisodes,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import {
  type CarrierPlanReduction,
  type ContinuityCarrierPlan,
  type ContinuityKeyframeCandidate,
  type ResolveCapabilityProfileInput,
  planContinuityCarriers,
  resolveCapabilityProfile,
} from "@markartland/providers";
import {
  type CapabilityProfile,
  type ContinuityAdmissionDecision,
  type ContinuityAuditCode,
  type ContinuityAuditItem,
  type ContinuityAuditResult,
  type ContinuityErrorCode,
  type GenerationMode,
  type MaterialManifest,
  type MaterialRef,
  validateCapabilityProfile,
} from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { type AssetGenerationPlan, planAssetGeneration } from "./assetGenerationPolicy";
import { admitEpisodeContinuity } from "./continuityAdmission";
import {
  type ContinuityReferenceFact,
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";
import { continuityMaterialId } from "./continuityStaleness";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";
import {
  type MediaCandidateGateEvidence,
  type MediaCandidateGateStatus,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";

/**
 * T-E06-F01-034 — the continuity admission every generation entry point shares
 * (design D-009 / D-014 / D-016 / D-017).
 *
 * One read-only function answers the same question for an asset image (D-010),
 * a storyboard image (D-011) and a video track (D-012): may this request be
 * dispatched at all, may it only be dispatched after a human confirmation, or
 * must it be refused? Page route, Agent tool and promo/batch entry points call
 * THIS function before the task center, so a decision can no longer be
 * loosened per entry point (`reason`, `confirmed` text, batch re-tries).
 *
 * What it composes (and never re-derives):
 * - the episode's own enforcement decision, consumed from
 *   `admitEpisodeContinuity` (T032 owns `off | warn | block_deterministic` and
 *   the deterministic/unverifiable rule set);
 * - the D-010 identity policy, consumed from `planAssetGeneration` (T012 owns
 *   `initial | preserve_identity | replace_identity` and its evidence);
 * - the D-009 pre-flight CarrierPlan, resolved through the exported production
 *   profile resolver (`resolveCapabilityProfile`) and decided by
 *   `planContinuityCarriers` (T021) — the *planned* carrier, where the audit
 *   proves the *frozen* one;
 * - the D-014 frozen visual-gate evidence of the target's current output,
 *   consumed from `resolveMediaCandidateGateEvidence` (T030).
 *
 * What it deliberately does NOT do: no task creation, no queue, no billing, no
 * provider/vision/ffmpeg call, no policy write, no snapshot freeze and no
 * second prompt compiler. It performs no writes of any kind and depends only on
 * already persisted rows, so it is deterministic and side-effect free.
 *
 * Confirmation contract (D-017): a confirmation counts only when `confirmed` is
 * a real boolean `true` AND a non-blank `actor` AND a non-blank `reason` are
 * supplied. No string coercion, no truthy object, no default. A deterministic
 * block — the episode admission's `blocked` decision, a carrier-plan failure
 * (`reference_unavailable`, `reference_capacity_insufficient`) or a gate `fail`
 * (`candidate_visual_mismatch`) — is never bypassable by any confirmation.
 * `unavailable` (an unreadable episode read model) never becomes ready.
 *
 * Import graph: this module imports only `@markartland/db`,
 * `@markartland/shared`, `@markartland/providers` (a leaf package) and modules
 * that `continuityAudit` already pulls in. `workers.ts` and the promo/batch
 * pipeline are NOT imported — importing a worker helper from this family
 * previously closed the cycle
 * `continuityAudit → workers → skills → context → promoBatchOrchestrator →
 * promoBatchCommands → promoClipPipeline → continuityAdmission →
 * continuityAudit`, which broke unrelated tests at import time. Provider
 * deployment facts and the validated keyframe arrive as INPUTS instead.
 */

// ---------------------------------------------------------------------------
// Stable decision codes and stages
// ---------------------------------------------------------------------------

/**
 * The seven stable decision codes of the design's 失败语义 table, unified here
 * so page, Agent and batch surface the same string (D-017). Audit-only rule
 * codes (`continuity_missing_image`, `continuity_weather_unverifiable`, …) are
 * projected onto this closed set instead of leaking a second vocabulary.
 */
export const CONTINUITY_GENERATION_DECISION_CODES = [
  "candidate_visual_mismatch",
  "reference_capacity_insufficient",
  "reference_unavailable",
  "ambiguous_identity",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "unverifiable_legacy",
] as const;
export type ContinuityGenerationDecisionCode =
  (typeof CONTINUITY_GENERATION_DECISION_CODES)[number];

/** Deterministic priority when several codes apply (`details.stage` names the owner). */
const DECISION_CODE_PRIORITY: readonly ContinuityGenerationDecisionCode[] = [
  "candidate_visual_mismatch",
  "reference_capacity_insufficient",
  "reference_unavailable",
  "ambiguous_identity",
  "continuity_state_conflict",
  "visual_gate_confirmation_required",
  "unverifiable_legacy",
];

/** Which layer proved the decision. Stable strings, safe for UI and Agent display. */
export type ContinuityGenerationStage =
  | "none"
  | "episode_unresolved"
  | "episode_read_model"
  | "episode_audit"
  | "identity_policy"
  | "carrier_plan"
  | "visual_gate";

export type ContinuityGenerationFindingSource = Exclude<ContinuityGenerationStage, "none">;

/**
 * One fact behind the decision. `confirmable` is the whole point: a finding a
 * human may accept is explicitly marked, everything else is a hard block.
 */
export interface ContinuityGenerationFinding {
  code: ContinuityGenerationDecisionCode;
  source: ContinuityGenerationFindingSource;
  /** `blocked` is proven unusable; the other three are absence of proof. */
  status: "blocked" | "warning" | "unverifiable" | "unavailable";
  determinism: "deterministic" | "unverifiable";
  /** True only when a strict confirmation may turn this finding into `ready`. */
  confirmable: boolean;
  message: string;
  details: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export type ContinuityGenerationTarget =
  | {
      kind: "asset";
      assetId: string;
      /** D-010: `preserve_identity` is the default once a canonical image exists. */
      requestedMode?: "preserve_identity" | "replace_identity";
      /** Optimistic guard for replacing a canonical selection (D-010). */
      expectedSelectedCandidateId?: string | null;
    }
  | {
      kind: "derived_asset";
      derivedAssetId: string;
      requestedMode?: "preserve_identity" | "replace_identity";
      expectedSelectedCandidateId?: string | null;
    }
  | { kind: "storyboard"; storyboardId: string }
  | { kind: "video_track"; videoTrackId: string };

export interface ContinuityGenerationAdmissionInput {
  projectId: string;
  target: ContinuityGenerationTarget;
  /**
   * Episode scope of the audit. Defaults to the target's own episode; an
   * explicit id must belong to this project and to this target.
   */
  episodeId?: string | null;
  /** Strict boolean. `"true"`, `1` and `{}` are not confirmations. */
  confirmed?: unknown;
  /** Required with `confirmed === true`; who accepts the finding. */
  actor?: unknown;
  reason?: unknown;
  /**
   * Production deployment facts, resolved through the exported production
   * profile resolver. Omitted means no carrier plan is proven for this request.
   */
  capabilityProfileInput?: ResolveCapabilityProfileInput | null;
  /** An already admitted profile; image deployments resolve theirs elsewhere. */
  capabilityProfile?: CapabilityProfile | null;
  /** Validated storyboard keyframe offered as the first-frame carrier (D-009). */
  keyframe?: ContinuityKeyframeCandidate | null;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export interface ContinuityGenerationGateFact {
  candidateKind: "media_candidate" | "video_candidate";
  candidateId: string;
  status: MediaCandidateGateStatus;
  stale: boolean;
  runId: string | null;
}

export interface ContinuityGenerationAdmissionResult {
  projectId: string;
  targetKind: ContinuityGenerationTarget["kind"];
  targetId: string;
  episodeId: string | null;
  /** The same four decisions the episode admission speaks (D-017). */
  decision: ContinuityAdmissionDecision;
  /** Stable code; `null` exactly when the decision is `ready`. */
  code: ContinuityGenerationDecisionCode | null;
  requiresConfirmation: boolean;
  /**
   * UI/agent-ready facts behind the decision: `stage`, `episodeId`,
   * `auditStatus`, the dominant audit item, the primary finding's own details
   * and the keys a caller still has to supply. Never paths, tokens or secrets.
   */
  details: Record<string, unknown>;
  /** Everything this layer proved beyond the episode audit, in fixed order. */
  findings: ContinuityGenerationFinding[];
  confirmation: {
    required: boolean;
    /** True when no confirmation input is missing or stale. */
    satisfied: boolean;
    /** Input keys the caller still has to supply, sorted. */
    pending: string[];
  };
  /** The episode-level decision this admission consumed, when it could be read. */
  episode: {
    decision: ContinuityAdmissionDecision;
    requiresConfirmation: boolean;
    errorCode: ContinuityErrorCode | null;
    audit: ContinuityAuditResult;
  } | null;
  /** D-010 identity plan; present when the identity policy admitted the request. */
  identityPlan: AssetGenerationPlan | null;
  /** D-009 pre-flight carrier plan; present when a capability was supplied. */
  carrierPlan: ContinuityCarrierPlan | null;
  /** The profile the carrier plan was proven against. */
  profile: CapabilityProfile | null;
  /** D-014 evidence of the target's current output; absent when there is none. */
  gate: ContinuityGenerationGateFact | null;
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

/**
 * Admit (or refuse) one continuity-managed generation request. Read-only and
 * deterministic; the caller decides what to do with the result and owns task
 * creation, billing and policy writes.
 */
export function admitContinuityGeneration(
  db: MarkArtLandDb,
  input: ContinuityGenerationAdmissionInput,
): DomainResult<ContinuityGenerationAdmissionResult> {
  const projectId = trimOrNull(input?.projectId);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  const resolved = resolveTargetFacts(db, projectId, input?.target);
  if (!resolved.ok) return resolved.failure;
  const target = resolved.value;

  const scope = resolveEpisodeScope(db, projectId, target, input?.episodeId);
  if (!scope.ok) return scope.failure;
  const episodeId = scope.episodeId;

  const confirmation = readConfirmation(input);
  // The episode admission is driven by the fully satisfied strict contract: a
  // bare `confirmed: true` without actor and reason confirms nothing.
  const episodeAdmission = episodeId
    ? admitEpisodeContinuity(db, {
        projectId,
        episodeId,
        confirmed: confirmation.satisfied,
      })
    : null;
  const episode = episodeAdmission?.ok ? episodeAdmission.value : null;
  const episodeFailure = episodeId !== null && episodeAdmission !== null && !episodeAdmission.ok;

  // D-010 identity policy (asset and derived-asset image generation).
  const identity = admitIdentity(db, projectId, target, confirmation);
  // D-009 pre-flight carrier plan, proven against the compiled closure.
  const carrier = planCarrier(db, projectId, target, input, identity.plan);
  if (!carrier.ok) return carrier.failure;
  // D-014 frozen gate of the output this target currently carries.
  const gate = resolveTargetGate(db, projectId, target);

  const findings = [...identity.findings, ...carrier.findings, ...gate.findings];
  const pending = [...new Set([...confirmation.pending, ...identity.pending])].sort();
  const confirmationSatisfied = pending.length === 0;

  const episodeUnreadable =
    episodeId !== null
      ? episode === null || episode.decision === "unavailable"
      : episodeScopeRequired(target);
  const episodeBlocked = episode?.decision === "blocked";
  const hardBlock = findings.find(
    (finding) => !finding.confirmable && finding.status === "blocked",
  );
  const episodeNeedsConfirmation =
    episode?.decision === "requires_confirmation" && !confirmationSatisfied;
  const proofNeedsConfirmation = !confirmationSatisfied && findings.some((f) => f.confirmable);

  let decision: ContinuityAdmissionDecision;
  if (episodeUnreadable) decision = "unavailable";
  else if (hardBlock !== undefined || episodeBlocked) decision = "blocked";
  else if (episodeNeedsConfirmation || proofNeedsConfirmation) decision = "requires_confirmation";
  else decision = "ready";

  const code = pickDecisionCode({ decision, findings, audit: episode?.audit ?? null });
  const stage = pickStage({
    decision,
    code,
    findings,
    episodeId,
    episodeFailure,
    episodeDecision: episode?.decision ?? null,
  });
  const primaryFinding = findings.find((finding) => finding.code === code) ?? null;

  return domainSuccess(
    buildResult({
      projectId,
      target,
      episodeId,
      decision,
      code,
      stage,
      findings,
      primaryFinding,
      pending,
      invalidConfirmationInputs: confirmation.invalid,
      confirmationSatisfied,
      episode,
      episodeFailure,
      identityPlan: identity.plan,
      carrierPlan: carrier.plan,
      profile: carrier.profile,
      gate: gate.gate,
    }),
  );
}

interface BuildResultInput {
  projectId: string;
  target: TargetFacts;
  episodeId: string | null;
  decision: ContinuityAdmissionDecision;
  code: ContinuityGenerationDecisionCode | null;
  stage: ContinuityGenerationStage;
  findings: ContinuityGenerationFinding[];
  primaryFinding: ContinuityGenerationFinding | null;
  pending: string[];
  /** Keys whose provided value had the wrong type (strict boolean contract). */
  invalidConfirmationInputs: string[];
  confirmationSatisfied: boolean;
  episode: ContinuityGenerationAdmissionResult["episode"];
  episodeFailure: boolean;
  identityPlan: AssetGenerationPlan | null;
  carrierPlan: ContinuityCarrierPlan | null;
  profile: CapabilityProfile | null;
  gate: ContinuityGenerationGateFact | null;
}

function buildResult(input: BuildResultInput): ContinuityGenerationAdmissionResult {
  const dominant = dominantAuditItem(input.episode?.audit ?? null);
  const details: Record<string, unknown> = {
    stage: input.stage,
    code: input.code,
    targetKind: input.target.kind,
    targetId: input.target.id,
    episodeId: input.episodeId,
    auditStatus: input.episode?.audit.status ?? null,
    dominantAuditItem:
      dominant === null
        ? null
        : {
            code: dominant.code,
            status: dominant.status,
            determinism: dominant.determinism ?? null,
            ...(dominant.shotId ? { shotId: dominant.shotId } : {}),
            ...(dominant.trackId ? { trackId: dominant.trackId } : {}),
            ...(dominant.object ? { object: dominant.object } : {}),
            ...(dominant.details ? { auditItemDetails: dominant.details } : {}),
          },
    pending: input.pending,
  };
  if (input.invalidConfirmationInputs.length > 0) {
    details.invalidConfirmationInputs = input.invalidConfirmationInputs;
  }
  if (input.episodeId === null) details.readModelReason = "target_has_no_episode";
  else if (input.episode === null) {
    details.readModelReason = input.episodeFailure ? "admission_failed" : "audit_unavailable";
  } else if (input.episode.decision === "unavailable") {
    details.readModelReason = "audit_unavailable";
  }
  if (input.primaryFinding) Object.assign(details, input.primaryFinding.details);

  return {
    projectId: input.projectId,
    targetKind: input.target.kind,
    targetId: input.target.id,
    episodeId: input.episodeId,
    decision: input.decision,
    code: input.code,
    requiresConfirmation: input.decision === "requires_confirmation",
    details,
    findings: input.findings,
    confirmation: {
      required: input.decision === "requires_confirmation",
      satisfied: input.confirmationSatisfied,
      pending: input.pending,
    },
    episode: input.episode,
    identityPlan: input.identityPlan,
    carrierPlan: input.carrierPlan,
    profile: input.profile,
    gate: input.gate,
  };
}

// ---------------------------------------------------------------------------
// Confirmation (strict boolean, D-017)
// ---------------------------------------------------------------------------

interface ConfirmationState {
  /** `true` only for a real boolean `true`. */
  confirmed: boolean;
  actor: string | null;
  reason: string | null;
  /** True when the strict contract is complete: boolean + actor + reason. */
  satisfied: boolean;
  /** Keys a caller still has to supply, sorted. */
  pending: string[];
  /** Keys whose provided value had the wrong type (e.g. `confirmed: "true"`). */
  invalid: string[];
}

function readConfirmation(
  input: ContinuityGenerationAdmissionInput | undefined,
): ConfirmationState {
  const pending: string[] = [];
  const invalid: string[] = [];
  const rawConfirmed = input?.confirmed;
  const confirmed = rawConfirmed === true;
  if (!confirmed) {
    pending.push("confirmed");
    if (rawConfirmed !== undefined && rawConfirmed !== null) invalid.push("confirmed");
  }
  const actor = readTextField(input?.actor);
  if (actor.value === null) {
    pending.push("actor");
    if (actor.invalid) invalid.push("actor");
  }
  const reason = readTextField(input?.reason);
  if (reason.value === null) {
    pending.push("reason");
    if (reason.invalid) invalid.push("reason");
  }
  return {
    confirmed,
    actor: actor.value,
    reason: reason.value,
    satisfied: pending.length === 0,
    pending: pending.sort(),
    invalid: invalid.sort(),
  };
}

function readTextField(value: unknown): { value: string | null; invalid: boolean } {
  if (value === undefined || value === null) return { value: null, invalid: false };
  if (typeof value !== "string") return { value: null, invalid: true };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { value: trimmed, invalid: false } : { value: null, invalid: true };
}

function trimOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

interface TargetFacts {
  kind: ContinuityGenerationTarget["kind"];
  id: string;
  /** Episode the row itself carries, when it carries one. */
  episodeId: string | null;
  /** Character/scene/prop identity the D-010 policy speaks (asset targets). */
  assetType: "character" | "scene" | "prop" | null;
  /** Structured asset JSON the D-010 policy reads its visualSpec from. */
  structured: Record<string, unknown> | null;
  requestedMode: "preserve_identity" | "replace_identity" | null;
  expectedSelectedCandidateId: string | null;
  /** Target the canonical media candidate belongs to (asset family). */
  candidateTargetKind: "asset" | "derived_asset" | null;
  /** Legacy current image of the row, used when no candidate row is selected. */
  currentPath: string | null;
}

function resolveTargetFacts(
  db: MarkArtLandDb,
  projectId: string,
  target: ContinuityGenerationTarget | undefined,
): { ok: true; value: TargetFacts } | { ok: false; failure: DomainResult<never> } {
  if (!target || typeof target !== "object") {
    return { ok: false, failure: domainFailure("invalid_input", "target is required") };
  }
  if (target.kind === "asset" || target.kind === "derived_asset") {
    const id = trimOrNull(target.kind === "asset" ? target.assetId : target.derivedAssetId);
    if (!id) return { ok: false, failure: domainFailure("invalid_input", "asset id is required") };
    const requestedMode = target.requestedMode;
    if (
      requestedMode !== undefined &&
      requestedMode !== "preserve_identity" &&
      requestedMode !== "replace_identity"
    ) {
      return { ok: false, failure: domainFailure("invalid_input", "unsupported generation mode") };
    }
    const expectedSelectedCandidateId = trimOrNull(target.expectedSelectedCandidateId);
    if (target.kind === "asset") {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get();
      if (!row) return { ok: false, failure: notFound("Asset not found in this project") };
      const type = assetTypeOf(row.type);
      if (!type) {
        return {
          ok: false,
          failure: domainFailure(
            "invalid_input",
            `asset type ${row.type} cannot generate a continuity image`,
          ),
        };
      }
      return {
        ok: true,
        value: {
          kind: "asset",
          id,
          episodeId: null,
          assetType: type,
          structured: row.structured,
          requestedMode: requestedMode ?? null,
          expectedSelectedCandidateId,
          candidateTargetKind: "asset",
          currentPath: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath ?? null,
        },
      };
    }
    const row = db
      .select()
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Derived asset not found in this project") };
    const base = db
      .select({
        id: assets.id,
        projectId: assets.projectId,
        type: assets.type,
        structured: assets.structured,
      })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
      .get();
    // The base row proves the derivation: a derived asset whose base is a
    // different project's row, or an unsupported type, cannot carry a visual
    // identity policy.
    if (!base || base.projectId !== projectId) {
      return { ok: false, failure: notFound("Derived asset base not found in this project") };
    }
    const baseType = assetTypeOf(base.type);
    if (!baseType) {
      return {
        ok: false,
        failure: domainFailure(
          "invalid_input",
          `derived asset base type ${base.type} cannot generate a continuity image`,
        ),
      };
    }
    return {
      ok: true,
      value: {
        kind: "derived_asset",
        id,
        episodeId: null,
        assetType: baseType,
        structured: base.structured,
        requestedMode: requestedMode ?? null,
        expectedSelectedCandidateId,
        candidateTargetKind: "derived_asset",
        currentPath: row.generatedImagePath ?? row.referenceImagePath ?? null,
      },
    };
  }
  if (target.kind === "storyboard") {
    const id = trimOrNull(target.storyboardId);
    if (!id)
      return { ok: false, failure: domainFailure("invalid_input", "storyboard id is required") };
    const row = db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Storyboard not found in this project") };
    return {
      ok: true,
      value: {
        kind: "storyboard",
        id,
        episodeId: row.scriptEpisodeId?.trim() || null,
        assetType: null,
        structured: null,
        requestedMode: null,
        expectedSelectedCandidateId: null,
        candidateTargetKind: null,
        currentPath: row.imagePath,
      },
    };
  }
  if (target.kind === "video_track") {
    const id = trimOrNull(target.videoTrackId);
    if (!id)
      return { ok: false, failure: domainFailure("invalid_input", "video track id is required") };
    const row = db
      .select()
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
      .get();
    if (!row) return { ok: false, failure: notFound("Video track not found in this project") };
    return {
      ok: true,
      value: {
        kind: "video_track",
        id,
        episodeId:
          row.scriptEpisodeId?.trim() || legacyEpisodeIdForTrack(db, projectId, row.storyboardId),
        assetType: null,
        structured: null,
        requestedMode: null,
        expectedSelectedCandidateId: null,
        candidateTargetKind: null,
        currentPath: row.storyboardImagePath,
      },
    };
  }
  return { ok: false, failure: domainFailure("invalid_input", "unsupported target kind") };
}

function notFound(message: string) {
  // A cross-project id is simply not found: every lookup is project-scoped.
  return domainFailure("not_found", message);
}

function assetTypeOf(type: string): "character" | "scene" | "prop" | null {
  return type === "character" || type === "scene" || type === "prop" ? type : null;
}

/**
 * Episode-owned targets (`storyboards`, `video_tracks`) must be attributable to
 * an episode: a row without its durable owner is legacy data the audit cannot
 * prove, and the existing entry points already refuse it as
 * `continuity_unavailable`. Project-level assets have no episode of their own,
 * so the episode audit only applies when a caller scopes them to one.
 */
function episodeScopeRequired(target: TargetFacts): boolean {
  return target.kind === "storyboard" || target.kind === "video_track";
}

/** Legacy single-storyboard track link (D-001 read fallback for old rows). */
function legacyEpisodeIdForTrack(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string | null,
): string | null {
  const id = trimOrNull(storyboardId);
  if (!id) return null;
  const row = db
    .select({ scriptEpisodeId: storyboards.scriptEpisodeId })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  return row?.scriptEpisodeId?.trim() || null;
}

function resolveEpisodeScope(
  db: MarkArtLandDb,
  projectId: string,
  target: TargetFacts,
  requested: unknown,
): { ok: true; episodeId: string | null } | { ok: false; failure: DomainResult<never> } {
  const episodeId = trimOrNull(requested);
  if (!episodeId) return { ok: true, episodeId: target.episodeId };
  // An explicit scope must be this project's episode and must own the target:
  // an audit of somebody else's episode can never admit this request.
  const row = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!row) return { ok: false, failure: notFound("Script episode not found in this project") };
  if (target.episodeId !== null && target.episodeId !== episodeId) {
    return {
      ok: false,
      failure: domainFailure("invalid_relation", "The script episode does not own this target"),
    };
  }
  return { ok: true, episodeId };
}

// ---------------------------------------------------------------------------
// D-010 identity policy
// ---------------------------------------------------------------------------

interface IdentityOutcome {
  plan: AssetGenerationPlan | null;
  findings: ContinuityGenerationFinding[];
  /** Keys a caller has to (re-)supply, e.g. a stale expected candidate id. */
  pending: string[];
}

const NO_IDENTITY: IdentityOutcome = { plan: null, findings: [], pending: [] };

function admitIdentity(
  db: MarkArtLandDb,
  projectId: string,
  target: TargetFacts,
  confirmation: ConfirmationState,
): IdentityOutcome {
  if (target.candidateTargetKind === null || target.assetType === null) return NO_IDENTITY;
  const candidates = selectedImageCandidates(db, projectId, target.candidateTargetKind, target.id);
  const canonical = canonicalImageFor(db, candidates, target.currentPath);
  // The plan is admitted with THIS layer's confirmation: a replace that lacks
  // actor/reason is refused here even when `confirmed` was a bare boolean.
  const planned = planAssetGeneration({
    asset: { id: target.id, type: target.assetType, structured: target.structured ?? {} },
    canonicalImage: canonical,
    ...(target.requestedMode ? { requestedMode: target.requestedMode } : {}),
    confirmed: confirmation.satisfied,
    expectedSelectedCandidateId: target.expectedSelectedCandidateId,
  });
  if (planned.ok) return { plan: planned.value, findings: [], pending: [] };

  const mode = target.requestedMode ?? (canonical ? "preserve_identity" : "initial");
  const details: Record<string, unknown> = {
    identityPolicy: mode,
    identityPolicyFailure: planned.code,
    canonicalCandidateId: canonical?.candidateId ?? null,
    hasCanonicalContentHash: Boolean(canonical?.contentHash),
  };
  if (
    planned.code === "replace_confirmation_required" ||
    planned.code === "selected_candidate_changed"
  ) {
    const pending =
      planned.code === "selected_candidate_changed" ? ["expectedSelectedCandidateId"] : [];
    return {
      plan: null,
      findings: [
        finding({
          code: "visual_gate_confirmation_required",
          source: "identity_policy",
          status: "warning",
          determinism: "deterministic",
          confirmable: true,
          message: planned.message,
          details,
        }),
      ],
      pending,
    };
  }
  if (planned.code === "visual_spec_unavailable") {
    return {
      plan: null,
      findings: [
        finding({
          code: "unverifiable_legacy",
          source: "identity_policy",
          status: "unverifiable",
          determinism: "unverifiable",
          confirmable: true,
          message: planned.message,
          details,
        }),
      ],
      pending: [],
    };
  }
  // `reference_unavailable` (a canonical image without a content hash) and
  // `invalid_asset_type` are proven unusable: no confirmation may admit them.
  return {
    plan: null,
    findings: [
      finding({
        code: "reference_unavailable",
        source: "identity_policy",
        status: "blocked",
        determinism: "deterministic",
        confirmable: false,
        message: planned.message,
        details,
      }),
    ],
    pending: [],
  };
}

function selectedImageCandidates(
  db: MarkArtLandDb,
  projectId: string,
  targetKind: "asset" | "derived_asset" | "storyboard",
  targetId: string,
) {
  return db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, targetKind),
        eq(mediaCandidates.targetId, targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .orderBy(desc(mediaCandidates.selectedAt), desc(mediaCandidates.createdAt))
    .all();
}

/**
 * Canonical image the D-010 policy pins to. Exactly one selected candidate wins
 * (the selection owner's own rule); otherwise the row's current path is used
 * with the media-version hash, and a path without a unique hash yields `null` —
 * which the policy refuses instead of guessing an identity.
 */
function canonicalImageFor(
  db: MarkArtLandDb,
  candidates: ReadonlyArray<{ id: string; filePath: string | null }>,
  currentPath: string | null,
): { candidateId: string | null; contentHash: string | null } | null {
  const [selected, ...rest] = candidates;
  if (selected) {
    if (rest.length > 0) return null;
    return { candidateId: selected.id, contentHash: contentHashForLocation(db, selected.filePath) };
  }
  const hash = contentHashForLocation(db, currentPath);
  return hash ? { candidateId: null, contentHash: hash } : null;
}

function contentHashForLocation(db: MarkArtLandDb, location: string | null): string | null {
  if (!location) return null;
  const hashes = [
    ...new Set(
      db
        .select({ sha256: mediaAssetVersions.sha256 })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, location))
        .all()
        .map((row) => row.sha256),
    ),
  ];
  return hashes.length === 1 ? (hashes[0] ?? null) : null;
}

// ---------------------------------------------------------------------------
// D-009 pre-flight carrier plan
// ---------------------------------------------------------------------------

type CarrierOutcome =
  | {
      ok: true;
      plan: ContinuityCarrierPlan | null;
      profile: CapabilityProfile | null;
      findings: ContinuityGenerationFinding[];
    }
  | { ok: false; failure: DomainResult<never> };

const NO_CARRIER: CarrierOutcome = { ok: true, plan: null, profile: null, findings: [] };

function planCarrier(
  db: MarkArtLandDb,
  projectId: string,
  target: TargetFacts,
  input: ContinuityGenerationAdmissionInput,
  identityPlan: AssetGenerationPlan | null,
): CarrierOutcome {
  const resolveInput = input.capabilityProfileInput ?? null;
  const admittedProfile = input.capabilityProfile ?? null;
  if (resolveInput && admittedProfile) {
    return {
      ok: false,
      failure: domainFailure(
        "invalid_input",
        "supply either capabilityProfileInput or capabilityProfile, not both",
      ),
    };
  }
  if (!resolveInput && !admittedProfile) return NO_CARRIER;

  let profile: CapabilityProfile;
  if (resolveInput) {
    const resolved = resolveCapabilityProfile(resolveInput);
    if (resolved.status !== "available" || resolved.profile === null) {
      // An unadmitted deployment has no usable reference capacity: the request
      // cannot be carried, and configuring the account is the only remedy.
      return {
        ok: true,
        plan: null,
        profile: null,
        findings: [
          finding({
            code: "reference_capacity_insufficient",
            source: "carrier_plan",
            status: "blocked",
            determinism: "deterministic",
            confirmable: false,
            message: "the production capability profile is not admitted for this deployment",
            details: {
              admissionStage: "capability_profile",
              service: resolveInput.service,
              modelName: resolveInput.modelName,
              profileGaps: resolved.gaps.map((gap) => gap.code),
              profileGapDetails: resolved.gaps.slice(0, 10).map((gap) => gap.detail),
            },
          }),
        ],
      };
    }
    profile = resolved.profile;
  } else if (admittedProfile) {
    profile = admittedProfile;
  } else {
    return NO_CARRIER;
  }

  // A declaration the contract itself rejects (for example a narrowed
  // `implementedModes` set that leaves `exclusiveModePairs` referencing modes
  // the profile no longer declares) has no reference capacity to plan against.
  const admitted = validateCapabilityProfile(profile);
  if (!admitted.ok) {
    return {
      ok: true,
      plan: null,
      profile: null,
      findings: [
        finding({
          code: "reference_capacity_insufficient",
          source: "carrier_plan",
          status: "blocked",
          determinism: "deterministic",
          confirmable: false,
          message: admitted.message,
          details: {
            admissionStage: "capability_profile",
            profileId: profile.profileId,
            profileInvalid: true,
            declaredModes: [...profile.modes],
            profileIssues: readValidationIssues(admitted.details).slice(0, 10),
          },
        }),
      ],
    };
  }
  profile = admitted.value;

  const manifest = carrierManifest(db, projectId, target, identityPlan);
  if (!manifest) return NO_CARRIER;
  const keyframe = input.keyframe ?? null;
  const planned = planContinuityCarriers({
    manifest,
    profile,
    ...(keyframe ? { keyframe } : {}),
  });
  if (planned.ok) {
    return {
      ok: true,
      plan: planned.value,
      profile,
      findings: [],
    };
  }
  if (planned.code === "invalid_input") {
    // A structurally impossible request (duplicate materials, a manifest no
    // declared mode can express, a keyframe that contradicts the manifest) is a
    // caller contradiction, not a continuity policy decision.
    return {
      ok: false,
      failure: domainFailure("invalid_input", planned.message, {
        details: { plannerCode: planned.code, ...planned.details },
      }),
    };
  }
  const code: ContinuityGenerationDecisionCode =
    planned.code === "reference_capacity_insufficient"
      ? "reference_capacity_insufficient"
      : "reference_unavailable";
  return {
    ok: true,
    plan: null,
    profile,
    findings: [
      finding({
        code,
        source: "carrier_plan",
        status: "blocked",
        determinism: "deterministic",
        confirmable: false,
        message: planned.message,
        details: {
          plannerCode: planned.code,
          profileId: profile.profileId,
          profileVersion: profile.profileVersion,
          ...planned.details,
        },
      }),
    ],
  };
}

/**
 * The logical closure of one request as a `MaterialManifest`. Asset targets use
 * the identity plan the D-010 policy just admitted; scene/storyboard and track
 * targets use the shared continuity resolver, so the planned carrier and the
 * audit's frozen carrier speak about the same materialIds.
 */
function carrierManifest(
  db: MarkArtLandDb,
  projectId: string,
  target: TargetFacts,
  identityPlan: AssetGenerationPlan | null,
): MaterialManifest | null {
  if (target.candidateTargetKind !== null) return identityPlan?.manifest ?? null;
  const resolution =
    target.kind === "storyboard"
      ? resolveStoryboardContinuityReferences(db, { projectId, storyboardId: target.id })
      : resolveVideoTrackContinuityReferences(db, { projectId, videoTrackId: target.id });
  return {
    manifestId: `continuity-generation-${target.kind}-${target.id}`,
    materials: materialRefsForFacts(resolution.references),
  };
}

/** Same materialId projection the compiler and the audit use (`continuityMaterialId`). */
function materialRefsForFacts(facts: readonly ContinuityReferenceFact[]): MaterialRef[] {
  return facts.map((fact, order) => {
    const material: MaterialRef = {
      materialId: continuityMaterialId({
        sourceKind: fact.sourceKind,
        sourceId: fact.sourceId,
        revision: fact.revision,
        contentHash: fact.contentHash,
        semanticRole: fact.semanticRole,
      }),
      ...(fact.sourceKind === "asset" || fact.sourceKind === "derived_asset"
        ? { assetId: fact.sourceId }
        : fact.assetId
          ? { assetId: fact.assetId }
          : {}),
      ...(fact.revision > 0 ? { revision: fact.revision } : {}),
      ...(fact.contentHash ? { contentHash: fact.contentHash } : {}),
      modality: fact.modality,
      semanticRole: fact.semanticRole,
      subjectIds: [...fact.subjectIds],
      required: fact.required,
      order,
    };
    return material;
  });
}

// ---------------------------------------------------------------------------
// D-014 frozen visual gate
// ---------------------------------------------------------------------------

interface GateOutcome {
  gate: ContinuityGenerationGateFact | null;
  findings: ContinuityGenerationFinding[];
}

function resolveTargetGate(db: MarkArtLandDb, projectId: string, target: TargetFacts): GateOutcome {
  if (target.kind === "video_track") {
    const track = db
      .select({ selectedCandidateId: videoTracks.selectedCandidateId })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, target.id)))
      .get();
    const candidateId = trimOrNull(track?.selectedCandidateId);
    if (!candidateId) return { gate: null, findings: [] };
    const candidate = db
      .select()
      .from(videoCandidates)
      .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
      .get();
    if (!candidate) return { gate: null, findings: [] };
    const evidence = resolveMediaCandidateGateEvidence(db, {
      projectId,
      candidateKind: "video_candidate",
      candidateId: candidate.id,
      filePath: candidate.filePath,
      generationSnapshotRef: candidate.generationSnapshotRef,
      inputFingerprint: candidate.inputFingerprint,
      legacyErrorReason: candidate.errorReason,
    });
    return gateOutcome("video_candidate", candidate.id, evidence);
  }

  if (target.candidateTargetKind !== null) {
    const candidates = selectedImageCandidates(
      db,
      projectId,
      target.candidateTargetKind,
      target.id,
    );
    const newest = candidates[0];
    if (!newest) {
      if (!target.currentPath) return { gate: null, findings: [] };
      // A current image with no candidate row carries no quality evidence at
      // all: legacy data is never displayed as a pass (D-016).
      return {
        gate: null,
        findings: [
          finding({
            code: "unverifiable_legacy",
            source: "visual_gate",
            status: "unverifiable",
            determinism: "unverifiable",
            confirmable: true,
            message: "the current image has no candidate row, so its visual gate cannot be proven",
            details: {
              gateStatus: "legacy_unverifiable",
              candidateKind: "media_candidate",
              candidateId: null,
            },
          }),
        ],
      };
    }
    const evidence = resolveMediaCandidateGateEvidence(db, {
      projectId,
      candidateKind: "media_candidate",
      candidateId: newest.id,
      filePath: newest.filePath,
      generationSnapshotRef: newest.generationSnapshotRef,
      inputFingerprint: newest.inputFingerprint,
      legacyErrorReason: newest.errorReason,
    });
    return gateOutcome("media_candidate", newest.id, evidence);
  }

  const candidates = selectedImageCandidates(db, projectId, "storyboard", target.id);
  const newest = candidates[0];
  if (!newest) return { gate: null, findings: [] };
  const evidence = resolveMediaCandidateGateEvidence(db, {
    projectId,
    candidateKind: "media_candidate",
    candidateId: newest.id,
    filePath: newest.filePath,
    generationSnapshotRef: newest.generationSnapshotRef,
    inputFingerprint: newest.inputFingerprint,
    legacyErrorReason: newest.errorReason,
  });
  return gateOutcome("media_candidate", newest.id, evidence);
}

/**
 * Map gate evidence onto the decision (D-014): `pass`/`manual` need no finding,
 * `fail` is a deterministic block (`candidate_visual_mismatch`, 否 in the
 * failure table), and `warn`/`unavailable`/`legacy_unverifiable` require a
 * strict confirmation — `unavailable` is never a pass.
 */
function gateOutcome(
  candidateKind: "media_candidate" | "video_candidate",
  candidateId: string,
  evidence: MediaCandidateGateEvidence,
): GateOutcome {
  const gate: ContinuityGenerationGateFact = {
    candidateKind,
    candidateId,
    status: evidence.status,
    stale: evidence.stale,
    runId: evidence.runId,
  };
  if (evidence.status === "pass" || evidence.status === "manual") return { gate, findings: [] };
  const details: Record<string, unknown> = {
    gateStatus: evidence.status,
    gateStale: evidence.stale,
    candidateKind,
    candidateId,
    runId: evidence.runId,
    policyVersion: evidence.policyVersion,
    evidenceVersion: evidence.evidenceVersion,
  };
  if (evidence.status === "fail") {
    return {
      gate,
      findings: [
        finding({
          code: "candidate_visual_mismatch",
          source: "visual_gate",
          status: "blocked",
          determinism: "deterministic",
          confirmable: false,
          message: "the current output failed the visual quality gate and must not become the base",
          details,
        }),
      ],
    };
  }
  if (evidence.status === "legacy_unverifiable") {
    return {
      gate,
      findings: [
        finding({
          code: "unverifiable_legacy",
          source: "visual_gate",
          status: "unverifiable",
          determinism: "unverifiable",
          confirmable: true,
          message: "the current output carries no frozen snapshot, so its gate cannot be proven",
          details,
        }),
      ],
    };
  }
  return {
    gate,
    findings: [
      finding({
        code: "visual_gate_confirmation_required",
        source: "visual_gate",
        status: evidence.status === "warn" ? "warning" : "unavailable",
        determinism: "unverifiable",
        confirmable: true,
        message: `the visual quality gate of the current output is ${evidence.status}`,
        details,
      }),
    ],
  };
}

// ---------------------------------------------------------------------------
// Decision composition
// ---------------------------------------------------------------------------

function pickDecisionCode(input: {
  decision: ContinuityAdmissionDecision;
  findings: readonly ContinuityGenerationFinding[];
  audit: ContinuityAuditResult | null;
}): ContinuityGenerationDecisionCode | null {
  if (input.decision === "ready") return null;
  if (input.decision === "unavailable") return "unverifiable_legacy";
  // A finding this layer proved owns the code; within that set the priority
  // order above is the stable tie-break.
  const relevant = input.findings.filter(
    (item) => input.decision !== "blocked" || item.status === "blocked",
  );
  for (const code of DECISION_CODE_PRIORITY) {
    if (relevant.some((item) => item.code === code)) return code;
  }
  // No pre-flight finding owns the decision, so the episode audit does: the
  // reported code is the same projected item the UI sees as dominant.
  const items = (input.audit?.items ?? []).filter(
    (item) => input.decision !== "blocked" || item.status === "blocked",
  );
  const dominant = dominantItem(items);
  return dominant ? projectAuditCode(dominant.code) : "unverifiable_legacy";
}

function pickStage(input: {
  decision: ContinuityAdmissionDecision;
  code: ContinuityGenerationDecisionCode | null;
  findings: readonly ContinuityGenerationFinding[];
  episodeId: string | null;
  episodeFailure: boolean;
  episodeDecision: ContinuityAdmissionDecision | null;
}): ContinuityGenerationStage {
  if (input.decision === "ready") return "none";
  if (input.decision === "unavailable") {
    return input.episodeId === null ? "episode_unresolved" : "episode_read_model";
  }
  const owner = input.findings.find((finding) => finding.code === input.code);
  if (owner) return owner.source;
  if (input.episodeDecision === "blocked" || input.episodeDecision === "requires_confirmation") {
    return "episode_audit";
  }
  return input.episodeFailure ? "episode_read_model" : "episode_audit";
}

/** Highest-severity audit item in the audit's own stable order. */
function dominantItem(items: readonly ContinuityAuditItem[]): ContinuityAuditItem | null {
  const rank: Record<ContinuityAuditItem["status"], number> = {
    blocked: 0,
    unavailable: 1,
    unverifiable: 2,
    warning: 3,
  };
  let best: ContinuityAuditItem | null = null;
  for (const item of items) {
    if (best === null || rank[item.status] < rank[best.status]) best = item;
  }
  return best;
}

function dominantAuditItem(audit: ContinuityAuditResult | null): ContinuityAuditItem | null {
  return audit ? dominantItem(audit.items) : null;
}

/**
 * Project the audit's wider rule vocabulary onto the seven shared codes (D-017)
 * so an entry point never has to translate `continuity_missing_image` itself.
 */
function projectAuditCode(code: ContinuityAuditCode): ContinuityGenerationDecisionCode {
  switch (code) {
    case "ambiguous_identity":
    case "continuity_conflicting_binding":
      return "ambiguous_identity";
    case "reference_capacity_insufficient":
    case "continuity_missing_image":
    case "continuity_cross_project_reference":
    case "continuity_dangling_reference":
    case "continuity_predecessor_output_missing":
    case "continuity_role_incompatible":
    case "continuity_derived_asset_state_conflict":
      return "reference_unavailable";
    case "continuity_state_conflict":
      return "continuity_state_conflict";
    case "visual_gate_confirmation_required":
      return "visual_gate_confirmation_required";
    case "candidate_visual_mismatch":
      return "candidate_visual_mismatch";
    case "continuity_stale":
    case "continuity_weather_unverifiable":
    case "continuity_time_unverifiable":
    case "continuity_clothing_unverifiable":
    case "continuity_injury_unverifiable":
    case "continuity_audit_unavailable":
    case "unverifiable_legacy":
      return "unverifiable_legacy";
    default:
      return "unverifiable_legacy";
  }
}

function finding(input: ContinuityGenerationFinding): ContinuityGenerationFinding {
  return input;
}

/** Read the `issues` list of a failed shared-validator result without asserting its type. */
function readValidationIssues(details: unknown): string[] {
  if (!details || typeof details !== "object") return [];
  const issues = (details as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return [];
  return issues.filter((issue): issue is string => typeof issue === "string");
}

/** Exported for the T035/T036 consumers: the reduction shape of a carrier plan. */
export type ContinuityGenerationReduction = CarrierPlanReduction;
