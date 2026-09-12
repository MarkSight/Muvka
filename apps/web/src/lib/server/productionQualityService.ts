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
  /** Sample rate in Hz of the audio stream (null if no audio or not probed). */
  audioSampleRateHz?: number | null;
  /** Number of audio channels (null if no audio or not probed). */
  audioChannels?: number | null;
  /** Audio stream duration in ms, probed per-stream for native AV containers.
   *  When the container carries both video and audio, the audio stream may be
   *  shorter than the overall container duration (e.g., 5 s of audio in a 10 s
   *  video). Falls back to undefined when per-stream probing is unavailable. */
  audioDurationMs?: number;
  resolution?: { width: number; height: number };
  format?: string;
}

/** Audio track info probed from generated media. */
export interface AudioTrackInfo {
  durationMs: number;
  sampleRate: number | null;
  channels: number | null;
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
  /** True when the generated media carries a native audio track embedded in the
   * same file (e.g. H3 video+audio VAE decode). When true, the audio data
   * does not need a separate audio file or TTS fallback. */
  nativeAudio?: boolean;
  /** Detailed audio track information probed from the generated media.
   * Populated when nativeAudio is true or when hasAudio is confirmed by probe. */
  audioTrackInfo?: AudioTrackInfo | null;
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
    result.audioSampleRateHz = facts.audio.sampleRateHz;
    result.audioChannels = facts.audio.channels;
    if (facts.audio.present) {
      const audioStream = facts.streams.find((stream) => stream.kind === "audio");
      if (audioStream?.durationSec != null) {
        result.audioDurationMs = Math.round(audioStream.durationSec * 1000);
      }
    }
  }

  if (kind === "audio") {
    result.hasAudioTrack = true;
    result.audioSampleRateHz = facts.audio.sampleRateHz;
    result.audioChannels = facts.audio.channels;
    result.audioDurationMs = durationMs;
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
 * Assess the quality of an audio track embedded in a video candidate.
 *
 * This is a dedicated audio_track_quality check that goes beyond the simple
 * hasAudio boolean in assessMediaQuality. It verifies:
 * 1. Audio stream is present in the media file
 * 2. Audio duration is at least 80% of the video duration
 * 3. Sample rate >= 22050 Hz (minimum for intelligible speech/music)
 *
 * Returns uncertain when ffprobe is unavailable.
 */
export async function assessAudioTrackQuality(
  candidate: GenerationCandidate,
  snapshot: GenerationSnapshot,
  plan: CreativePlan,
): Promise<ProductionResult<QualityEvidence[]>> {
  if (!candidate || !snapshot || !plan) {
    return productionError("invalid_input", "candidate_snapshot_and_plan_required", {
      recoverable: false,
    });
  }

  const mediaPath = candidate.location.value;
  const evidences: QualityEvidence[] = [];
  const capturedAtMs = nowMs();

  // Only video candidates carry native audio tracks
  if (candidate.mediaType !== "video") {
    return productionOk([]);
  }

  // Probe the media file for audio details
  const probeResult = await evaluateMediaTechnicalProbe(mediaPath, "video");
  if (!probeResult.ok) {
    return productionOk([
      {
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "uncertain",
        reason: "audio_probe_unavailable",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      },
    ]);
  }

  const tech = probeResult.value;

  // Check 1: Audio stream presence
  if (!tech.hasAudioTrack) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "fail",
      reason: "audio_track_missing",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
    return productionOk(evidences);
  }

  // Check 2: Duration match (audio duration >= 80% of video duration)
  // Uses per-stream audio duration when available (native AV containers);
  // falls back to container duration for backward compatibility.
  const videoDurationMs = tech.durationMs ?? candidate.durationMs ?? 0;
  const audioDurationMs = tech.audioDurationMs ?? tech.durationMs ?? candidate.durationMs ?? 0;
  if (videoDurationMs > 0 && audioDurationMs < videoDurationMs * 0.8) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "fail",
      reason: `audio_duration_mismatch: audio=${audioDurationMs}ms, video=${videoDurationMs}ms`,
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  // Check 3: Sample rate >= 22050 Hz
  if (tech.audioSampleRateHz !== undefined && tech.audioSampleRateHz !== null) {
    if (tech.audioSampleRateHz < 22050) {
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "fail",
        reason: `sample_rate_too_low: ${tech.audioSampleRateHz}Hz, minimum_22050Hz`,
        referenceHashes: [candidate.contentHash],
        confidence: "high",
        capturedAtMs,
      });
    }
  } else {
    // Sample rate not probed — uncertain but not failing
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "uncertain",
      reason: "sample_rate_not_probed",
      referenceHashes: [candidate.contentHash],
      confidence: null,
      capturedAtMs,
    });
  }

  // If no fail/uncertain evidence was added, add a pass
  if (!evidences.some((e) => e.verdict === "fail" || e.verdict === "uncertain")) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "pass",
      reason: "audio_track_quality_acceptable",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  return productionOk(evidences);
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
      } else if (tech.hasAudioTrack && candidate.nativeAudio) {
        // Enhanced native audio quality check: verify sample rate and duration
        // Uses per-stream audio duration when available (native AV containers);
        // falls back to container/candidate duration when per-stream info is absent.
        const audioDurationMs =
          tech.audioDurationMs ?? tech.durationMs ?? candidate.durationMs ?? 0;
        const videoDurationMs = candidate.durationMs ?? tech.durationMs ?? 0;

        // Sample rate check
        if (tech.audioSampleRateHz !== undefined && tech.audioSampleRateHz !== null) {
          if (tech.audioSampleRateHz < 22050) {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
              kind: "audio",
              timeRanges: [],
              verdict: "fail",
              reason: `native_audio_sample_rate_too_low: ${tech.audioSampleRateHz}Hz, minimum_22050Hz`,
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
              checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
              kind: "audio",
              timeRanges: [],
              verdict: "pass",
              reason: `native_audio_sample_rate_ok: ${tech.audioSampleRateHz}Hz`,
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
            checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
            kind: "audio",
            timeRanges: [],
            verdict: "uncertain",
            reason: "native_audio_sample_rate_not_probed",
            referenceHashes: [candidate.contentHash],
            confidence: null,
            capturedAtMs,
          });
        }

        // Duration match check (audio >= 80% of video)
        if (videoDurationMs > 0 && audioDurationMs < videoDurationMs * 0.8) {
          evidences.push({
            evidenceId: makeEvidenceId(),
            candidateId: candidate.candidateId,
            candidateHash: candidate.contentHash,
            planRef: { planId: plan.planId, planVersion: plan.revision },
            policy: { policyId: "quality_service_v1", policyVersion: 1 },
            checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
            kind: "audio",
            timeRanges: [],
            verdict: "fail",
            reason: `native_audio_duration_mismatch: audio=${audioDurationMs}ms, video=${videoDurationMs}ms`,
            referenceHashes: [candidate.contentHash],
            confidence: "high",
            capturedAtMs,
          });
        }

        // Combined verdict: pass if no failures above
        const hasFailure = evidences.some(
          (e) => e.checker.checkerId === "audio_track_quality" && e.verdict === "fail",
        );
        if (!hasFailure) {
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
            reason: "native_audio_track_present_and_valid",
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
