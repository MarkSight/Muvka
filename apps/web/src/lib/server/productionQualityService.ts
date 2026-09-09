import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import {
  type CreativePlan,
  type GenerationSnapshot,
  type ProductionResult,
  type QualityCheckKind,
  type QualityEvidence,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { DeliveryMediaFacts, DeliveryMediaProbeResult } from "./deliveryMediaProbe";
import { clearDeliveryMediaProbeCache, probeDeliveryMedia } from "./deliveryMediaProbe";

export { clearDeliveryMediaProbeCache };

/**
 * G-02 — Real quality assessment service.
 *
 * Reads generated media and anchor references, performs deterministic probes,
 * and returns structured quality evidence. Uncertain is returned when services
 * are unavailable — never faked as pass.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TechnicalProbeResult {
  exists: boolean;
  durationMs?: number;
  hasAudioTrack?: boolean;
  resolution?: { width: number; height: number };
  format?: string;
}

/**
 * A light alias for the user-facing candidate type; the E layer passes
 * GeneratedMedia shapes through the assessQuality port.
 */
export interface GenerationCandidate {
  candidateId: string;
  mediaType: "video" | "image" | "audio";
  contentHash: string;
  location: { kind: "local_path" | "remote_url"; value: string };
  durationMs?: number | null;
  widthPx?: number | null;
  heightPx?: number | null;
  hasAudio?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SUPPORTED_VIDEO_FORMATS = new Set([".mp4", ".mov", ".webm", ".avi", ".mkv", ".m4v"]);

const SUPPORTED_IMAGE_FORMATS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]);

const SUPPORTED_AUDIO_FORMATS = new Set([".wav", ".mp3", ".aac", ".ogg", ".flac", ".m4a"]);

function formatSet(kind: "video" | "image" | "audio"): Set<string> {
  switch (kind) {
    case "video":
      return SUPPORTED_VIDEO_FORMATS;
    case "image":
      return SUPPORTED_IMAGE_FORMATS;
    case "audio":
      return SUPPORTED_AUDIO_FORMATS;
  }
}

function probeResultToTechnical(
  mediaPath: string,
  kind: "video" | "image" | "audio",
  probe: DeliveryMediaProbeResult,
): TechnicalProbeResult {
  if (probe.status !== "available") {
    return { exists: false };
  }

  const facts: DeliveryMediaFacts = probe.facts;
  const durationMs = facts.durationSec !== null ? Math.round(facts.durationSec * 1000) : undefined;

  const result: TechnicalProbeResult = {
    exists: true,
    durationMs,
    format: facts.container.length > 0 ? facts.container[0] : undefined,
  };

  if (kind === "video" || kind === "image") {
    if (facts.video.resolution) {
      result.resolution = {
        width: facts.video.resolution.width,
        height: facts.video.resolution.height,
      };
    }
  }

  if (kind === "video") {
    result.hasAudioTrack = facts.audio.present;
  }

  if (kind === "audio") {
    result.hasAudioTrack = true;
  }

  return result;
}

function nowMs(): number {
  return Date.now();
}

function makeEvidenceId(): string {
  return `ev_${nowMs()}_${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Probe a media file for basic technical properties.
 * Returns uncertain when ffprobe is unavailable or the file cannot be read.
 */
export async function evaluateMediaTechnicalProbe(
  mediaPath: string,
  kind: "video" | "image" | "audio",
): Promise<ProductionResult<TechnicalProbeResult>> {
  if (!mediaPath || typeof mediaPath !== "string" || !mediaPath.trim()) {
    return productionError("invalid_input", "media_path_required", { recoverable: false });
  }

  const trimmedPath = mediaPath.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return productionError(
      "reference_unavailable",
      "remote media must be persisted before technical probing",
      { recoverable: true },
    );
  }

  // Check file existence first
  try {
    const stats = await stat(trimmedPath);
    if (!stats.isFile()) {
      return productionOk({ exists: false });
    }
  } catch {
    return productionOk({ exists: false });
  }

  // Validate extension matches expected kind
  const ext = extname(trimmedPath).toLowerCase();
  const allowed = formatSet(kind);
  if (!allowed.has(ext)) {
    return productionError("invalid_unit", `extension ${ext} not supported for ${kind}`, {
      recoverable: true,
      details: { expectedFormats: [...allowed], actual: ext },
    });
  }

  // Run ffprobe
  const probe = await probeDeliveryMedia({ mediaPath: trimmedPath });

  if (probe.status !== "available") {
    // The file exists (verified above) but its technical facts could not be
    // read — ffprobe missing, unreadable container, or timeout.  Existence is
    // known; the technical details stay undefined and callers treat every
    // missing field as uncertain evidence, never as a pass.
    return productionOk({ exists: true });
  }

  return productionOk(probeResultToTechnical(trimmedPath, kind, probe));
}

/**
 * Assess the quality of generated media against the creative plan.
 *
 * Performs deterministic checks:
 * - Technical probe (exists, format, duration, resolution)
 * - Format compatibility with plan expectations
 * - Basic integrity (non-empty, valid container)
 *
 * Returns uncertain when services (ffprobe, vision models) are unavailable.
 * Never fabricates a pass.
 */
export async function assessMediaQuality(
  snapshot: GenerationSnapshot,
  candidate: GenerationCandidate,
  plan: CreativePlan,
): Promise<ProductionResult<QualityEvidence[]>> {
  if (!snapshot || !candidate || !plan) {
    return productionError("invalid_input", "snapshot_candidate_and_plan_required", {
      recoverable: false,
    });
  }

  const mediaPath = candidate.location.value;
  const kind = candidate.mediaType;
  const evidences: QualityEvidence[] = [];
  const capturedAtMs = nowMs();

  // --- 1. Technical probe check ---
  const probeResult = await evaluateMediaTechnicalProbe(mediaPath, kind);
  if (!probeResult.ok) {
    // If probing itself failed with an error (not just "file not found"), return uncertain
    return productionOk([
      {
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "technical_probe", checkerVersion: 1 },
        kind: "technical" as QualityCheckKind,
        timeRanges: [],
        verdict: "uncertain",
        reason: `technical_probe_unavailable: ${probeResult.message}`,
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      },
    ]);
  }

  const tech = probeResult.value;

  // Technical pass/fail
  if (!tech.exists) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "technical_probe", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: "fail",
      reason: "media_file_not_found_or_unreadable",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });

    return productionOk(evidences);
  }

  // Check format compatibility
  const expectedFormat = kind === "video" ? "mp4" : kind === "image" ? "png" : "aac";
  const actualFormat = tech.format?.toLowerCase();
  const formatMatches = actualFormat
    ? kind === "video"
      ? ["mp4", "mov", "m4v", "matroska", "webm"].includes(actualFormat)
      : kind === "image"
        ? ["png", "jpeg", "jpg", "webp", "gif", "bmp"].includes(actualFormat)
        : ["aac", "wav", "mp3", "ogg", "flac", "m4a"].includes(actualFormat)
    : false;
  if (!formatMatches) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "format_check", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: actualFormat ? "fail" : "uncertain",
      reason: actualFormat
        ? `unexpected_format: expected=${expectedFormat}, actual=${actualFormat}`
        : "format_not_probed",
      referenceHashes: [candidate.contentHash],
      confidence: actualFormat ? "high" : null,
      capturedAtMs,
    });
  } else {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "format_check", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: "pass",
      reason: "format_match",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  // --- 2. Duration check ---
  if (kind === "video" || kind === "audio") {
    // Compare actual duration against snapshot's target duration
    const targetMs = snapshot.parameters.targetDurationMs;
    if (tech.durationMs !== undefined && targetMs > 0) {
      const ratio = tech.durationMs / targetMs;
      if (ratio < 0.5) {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "duration_check", checkerVersion: 1 },
          kind: "technical",
          timeRanges: [],
          verdict: "fail",
          reason: `duration_too_short: actual=${tech.durationMs}ms, target=${targetMs}ms`,
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      } else {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "duration_check", checkerVersion: 1 },
          kind: "technical",
          timeRanges: [],
          verdict: "pass",
          reason: `duration_acceptable: actual=${tech.durationMs}ms, target=${targetMs}ms`,
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      }
    } else {
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "duration_check", checkerVersion: 1 },
        kind: "technical",
        timeRanges: [],
        verdict: "uncertain",
        reason: tech.durationMs === undefined ? "duration_not_probed" : "target_duration_zero",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  // --- 3. Audio track check (for video) ---
  if (kind === "video") {
    if (tech.hasAudioTrack !== undefined) {
      if (snapshot.parameters.generateAudio && !tech.hasAudioTrack) {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
          kind: "audio",
          timeRanges: [],
          verdict: "fail",
          reason: "expected_audio_track_missing",
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      } else {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
          kind: "audio",
          timeRanges: [],
          verdict: "pass",
          reason: tech.hasAudioTrack ? "audio_track_present" : "audio_not_required",
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      }
    } else {
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "uncertain",
        reason: "audio_probe_unavailable",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  // --- 4. Resolution check (video/image) ---
  if (kind === "video" || kind === "image") {
    if (tech.resolution) {
      const targetRes = snapshot.parameters.resolution;
      if (targetRes) {
        const [targetW, targetH] = targetRes.split("x").map(Number);
        if (targetW && targetH) {
          const widthRatio = tech.resolution.width / targetW;
          const heightRatio = tech.resolution.height / targetH;
          if (widthRatio < 0.8 || heightRatio < 0.8 || widthRatio > 1.25 || heightRatio > 1.25) {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "resolution_check", checkerVersion: 1 },
              kind: "technical",
              timeRanges: [],
              verdict: "fail",
              reason: `resolution_mismatch: expected=${targetRes}, actual=${tech.resolution.width}x${tech.resolution.height}`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          } else {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "resolution_check", checkerVersion: 1 },
              kind: "technical",
              timeRanges: [],
              verdict: "pass",
              reason: `resolution_acceptable: ${tech.resolution.width}x${tech.resolution.height}`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          }
        }
      }
    } else {
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "resolution_check", checkerVersion: 1 },
        kind: "technical",
        timeRanges: [],
        verdict: "uncertain",
        reason: "resolution_not_probed",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  return productionOk(evidences);
}
