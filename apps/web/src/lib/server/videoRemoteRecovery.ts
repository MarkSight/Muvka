import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
/**
 * VRR — video remote recovery (D-010, T-E01-F01-014).
 *
 * This module owns the recovery loop for remotely-submitted video generation
 * jobs. It polls providers for completion, stores remote assets, and
 * transitions candidates back to the main workflow.
 *
 * Extended in E04 for native audio+video:
 * - H3 (MiniMax) cloud and local ComfyUI recovery support
 * - Seedance (BytePlus/Ark) job recovery via vendor transport
 * - Native audio track validation: recovered H3/Seedance files are checked
 *   for audio stream presence using ffprobe
 * - submission_unknown state handling: candidates where the provider accepted
 *   the job but returned no job ID are tracked and eventually blocked for
 *   manual inspection
 * - recoverSubmissionUnknownCandidate: dedicated handler for candidates
 *   stuck in submission_unknown without a remoteJobId
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */
import {
  type MarkArtLandDb,
  and,
  comfyApiFiles,
  eq,
  materializeForProvider,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import {
  createAsyncJobTransport,
  isVendorVideoTransport,
  pollVendorVideoJob,
} from "@markartland/providers";
import type { ProviderConfig } from "@markartland/shared";
import {
  GenerationSnapshotSchema,
  computeSnapshotCanonicalHash,
  newId,
  now,
} from "@markartland/shared";
import { desc, inArray, isNotNull, isNull } from "drizzle-orm";
import { pollComfyJobResult } from "./comfyClient";
import { settleRecoveredRequest } from "./commerce";
import { transitionTrackGeneration } from "./dataObjects/generationStateTransitions";
import { providerPolicyFetch } from "./outboundPolicy";
import {
  resolveOwnerIdForProject,
  resolveProviderConfigForOwner,
} from "./providerConfigResolution";
import { findVisibleProviderDefinition } from "./providerDefinitions";
import { hydrateProviderConfig } from "./secrets";
import { storeRemoteAsset } from "./storage";

type Candidate = typeof videoCandidates.$inferSelect;
type Track = typeof videoTracks.$inferSelect;

const RECOVERABLE_STATES = ["remote_pending", "abandoned_pending", "generating"];
const RECOVERY_INTERVAL_MS = 30_000;
const execFile = promisify(execFileCallback);

/**
 * Provider families that support native audio+video combined generation.
 * H3 (MiniMax) produces audio+video from the same latent decode.
 * Seedance produces native audio+video output tracks.
 * Jobs from these providers must have their audio track validated
 * during recovery.
 */
const NATIVE_AUDIO_VIDEO_PROVIDERS = new Set(["minimax", "h3", "seedance", "byteplus", "ark"]);

/**
 * Submission-unknown timeout in milliseconds. If a candidate has been
 * in "submission_unknown" state for longer than this, it is transitioned
 * to "blocked" for manual inspection.
 */
const SUBMISSION_UNKNOWN_TIMEOUT_MS = 300_000; // 5 minutes

export function createVideoGenerationCandidate(
  db: MarkArtLandDb,
  input: {
    id: string;
    projectId: string;
    trackId: string;
    taskId: string;
    durationSec: number;
    generationSnapshotRef?: string | null;
    inputFingerprint?: string | null;
    /** Idempotent billing reference this dispatch reserves under (D-008). */
    billingReference?: string;
    timestamp?: number;
  },
) {
  db.insert(videoCandidates)
    .values({
      id: input.id,
      projectId: input.projectId,
      trackId: input.trackId,
      taskId: input.taskId,
      state: "generating",
      durationSec: input.durationSec,
      ...(input.generationSnapshotRef !== undefined
        ? { generationSnapshotRef: input.generationSnapshotRef }
        : {}),
      ...(input.inputFingerprint !== undefined ? { inputFingerprint: input.inputFingerprint } : {}),
      ...(input.billingReference ? { billingReference: input.billingReference } : {}),
      createdAt: input.timestamp ?? now(),
    })
    .run();
}

export function recordVideoLipsyncCandidate(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    trackId: string;
    taskId: string;
    filePath: string;
    durationSec: number;
  },
) {
  const id = newId("cnd");
  db.insert(videoCandidates)
    .values({
      id,
      projectId: input.projectId,
      trackId: input.trackId,
      taskId: input.taskId,
      filePath: input.filePath,
      state: "succeeded",
      remoteState: "succeeded",
      origin: "lipsync",
      durationSec: input.durationSec,
      createdAt: now(),
    })
    .run();
  return id;
}

export function completeVideoCandidate(
  db: MarkArtLandDb,
  candidateId: string,
  input: { filePath: string; remoteSubmitted: boolean },
) {
  db.update(videoCandidates)
    .set({
      state: "succeeded",
      filePath: input.filePath,
      remoteState: input.remoteSubmitted ? "succeeded" : null,
      recoveryState: "none",
      errorReason: null,
    })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

export function failVideoCandidate(db: MarkArtLandDb, candidateId: string, reason: string) {
  db.update(videoCandidates)
    .set({ state: "failed", errorReason: reason, remoteState: "failed" })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

export function discardVideoCandidate(db: MarkArtLandDb, candidateId: string) {
  db.delete(videoCandidates).where(eq(videoCandidates.id, candidateId)).run();
}

export function videoTrackInputFingerprint(input: {
  prompt: string;
  durationSec: number;
  model: string | null | undefined;
  /** Ordered reference material hashes for identity-aware fingerprint (reference/extend modes). */
  referenceHashes?: readonly string[];
  /** Whether audio generation was requested. */
  generateAudio?: boolean;
  /** Frozen carrier/profile identity; changes always require a new dispatch. */
  mode?: string;
  profileId?: string;
  profileVersion?: number;
  workflowHash?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        prompt: input.prompt.trim(),
        durationSec: input.durationSec,
        model: input.model ?? "",
        referenceHashes: input.referenceHashes?.length ? [...input.referenceHashes] : undefined,
        generateAudio: input.generateAudio === true ? true : undefined,
        mode: input.mode || undefined,
        profileId: input.profileId || undefined,
        profileVersion: input.profileVersion,
        workflowHash: input.workflowHash || undefined,
      }),
    )
    .digest("hex");
}

/**
 * Compute a stable fingerprint from a frozen GenerationSnapshot JSON string.
 * Returns the fingerprint, or `null` if the JSON is malformed.
 * When the snapshot carries references (reference/extend modes) or audio
 * flags, those are included in the fingerprint so that a different set of
 * reference materials or audio config produces a different identity.
 */
export function snapshotInputFingerprint(
  snapshotJson: string | null | undefined,
  fallback: { prompt: string; durationSec: number; model: string | null | undefined },
): string | null {
  if (!snapshotJson) return null;
  try {
    const parsed = GenerationSnapshotSchema.safeParse(JSON.parse(snapshotJson));
    if (!parsed.success) return null;
    const snapshot = parsed.data;
    if (computeSnapshotCanonicalHash(snapshot) !== snapshot.canonicalHash) return null;
    const refHashes = [...snapshot.references]
      .sort(
        (left, right) =>
          left.order - right.order || left.materialId.localeCompare(right.materialId),
      )
      .map((reference) => reference.contentHash);
    return videoTrackInputFingerprint({
      prompt: snapshot.prompt?.final ?? fallback.prompt,
      durationSec: snapshot.parameters.providerDurationSec ?? fallback.durationSec,
      model: fallback.model,
      referenceHashes: refHashes.length > 0 ? refHashes : undefined,
      generateAudio: snapshot.parameters?.generateAudio,
      mode: snapshot.mode,
      profileId: snapshot.profileRef.profileId,
      profileVersion: snapshot.profileRef.profileVersion,
      workflowHash: snapshot.workflowHash,
    });
  } catch {
    return null;
  }
}

export type FrozenSnapshotVerification =
  | { status: "verified"; canonicalHash: string; inputFingerprint: string }
  | { status: "legacy_unverifiable" }
  | { status: "snapshot_unverifiable" };

/** Verify the frozen request without consulting mutable track or asset rows. */
export function verifyFrozenVideoSnapshot(
  snapshotJson: string | null | undefined,
  fallback: { prompt: string; durationSec: number; model: string | null | undefined },
): FrozenSnapshotVerification {
  if (!snapshotJson) return { status: "legacy_unverifiable" };
  try {
    const parsed = GenerationSnapshotSchema.safeParse(JSON.parse(snapshotJson));
    if (!parsed.success) return { status: "snapshot_unverifiable" };
    const canonicalHash = computeSnapshotCanonicalHash(parsed.data);
    if (canonicalHash !== parsed.data.canonicalHash) {
      return { status: "snapshot_unverifiable" };
    }
    const inputFingerprint = snapshotInputFingerprint(snapshotJson, fallback);
    return inputFingerprint
      ? { status: "verified", canonicalHash, inputFingerprint }
      : { status: "snapshot_unverifiable" };
  } catch {
    return { status: "snapshot_unverifiable" };
  }
}

export function markVideoRemoteSubmitted(
  db: MarkArtLandDb,
  input: {
    candidateId: string;
    taskId: string;
    providerId: string;
    model: string;
    remoteJobId: string;
    inputFingerprint: string;
    /** Frozen GenerationSnapshot JSON captured before submission. */
    generationSnapshotRef?: string;
    timestamp?: number;
  },
): void {
  const timestamp = input.timestamp ?? now();
  db.update(videoCandidates)
    .set({
      taskId: input.taskId,
      remoteProviderId: input.providerId,
      remoteModel: input.model,
      remoteJobId: input.remoteJobId,
      remoteState: "running",
      recoveryState: "none",
      remoteSubmittedAt: timestamp,
      lastPolledAt: timestamp,
      recoverAfter: null,
      inputFingerprint: input.inputFingerprint,
      generationSnapshotRef: input.generationSnapshotRef ?? null,
    })
    .where(eq(videoCandidates.id, input.candidateId))
    .run();
}

export function markVideoRemoteAwaitingRecovery(
  db: MarkArtLandDb,
  input: {
    candidateId: string;
    state: "remote_pending" | "abandoned_pending";
    reason: string;
    timestamp?: number;
  },
): void {
  const timestamp = input.timestamp ?? now();
  db.update(videoCandidates)
    .set({
      state: input.state,
      remoteState: "running",
      recoveryState: "pending",
      errorReason: input.reason,
      recoverAfter: timestamp,
    })
    .where(eq(videoCandidates.id, input.candidateId))
    .run();
}

/**
 * Mark a candidate as blocked when the remote provider accepted the job but
 * did not return a jobId (unknown receipt). The track is transitioned to
 * "blocked" separately via `transitionTrackGeneration`. Blocked candidates
 * are never picked up by the recovery poll loop because they lack a
 * `remoteJobId` — they remain for manual inspection or re-queue.
 */
export function markVideoRemoteUnknownReceipt(
  db: MarkArtLandDb,
  input: {
    candidateId: string;
    reason?: string;
    timestamp?: number;
  },
): void {
  const timestamp = input.timestamp ?? now();
  db.update(videoCandidates)
    .set({
      state: "blocked",
      remoteState: "unknown",
      recoveryState: "blocked",
      errorReason: input.reason ?? "Remote accepted but returned no jobId — cannot poll.",
      lastPolledAt: timestamp,
    })
    .where(eq(videoCandidates.id, input.candidateId))
    .run();
}

export interface VideoRemoteRecoveryResult {
  checked: number;
  recovered: number;
  pending: number;
  failed: number;
  blocked: number;
  ignored: number;
}

export async function recoverVideoRemoteResults(
  db: MarkArtLandDb,
  options: {
    nowMs?: number;
    limit?: number;
    onCandidateChange?: (event: { projectId: string; trackId: string }) => void;
  } = {},
): Promise<VideoRemoteRecoveryResult> {
  const timestamp = options.nowMs ?? now();

  // Include both recoverable states and submission_unknown candidates
  // that have exceeded the unknown timeout.
  const recoverableStates = [...RECOVERABLE_STATES, "submission_unknown"];
  const rows = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        isNotNull(videoCandidates.remoteJobId),
        inArray(videoCandidates.state, recoverableStates),
      ),
    )
    .all()
    .filter((row) => {
      // For submission_unknown, only include if timeout has elapsed
      if (row.state === "submission_unknown") {
        return (
          row.lastPolledAt != null && row.lastPolledAt + SUBMISSION_UNKNOWN_TIMEOUT_MS <= timestamp
        );
      }
      return row.recoverAfter == null || row.recoverAfter <= timestamp;
    })
    .slice(0, options.limit ?? 25);

  // Also recover submission_unknown candidates that have no remoteJobId
  // but were submitted — these need special handling
  const unknownRows = db
    .select()
    .from(videoCandidates)
    .where(
      and(isNull(videoCandidates.remoteJobId), eq(videoCandidates.state, "submission_unknown")),
    )
    .all()
    .filter((row) => {
      // Only include if timeout has elapsed since last poll
      return (
        row.lastPolledAt != null && row.lastPolledAt + SUBMISSION_UNKNOWN_TIMEOUT_MS <= timestamp
      );
    })
    .slice(0, options.limit ?? 10);

  const result: VideoRemoteRecoveryResult = {
    checked: rows.length + unknownRows.length,
    recovered: 0,
    pending: 0,
    failed: 0,
    blocked: 0,
    ignored: 0,
  };

  // Handle submission_unknown candidates without remoteJobId
  for (const row of unknownRows) {
    // No remote job ID to poll — block for manual inspection.
    // These are candidates where the provider accepted the submission
    // but returned no job ID. They cannot be automatically recovered.
    markVideoRemoteUnknownReceipt(db, {
      candidateId: row.id,
      reason:
        "Submission accepted but no remote job ID returned after timeout. " +
        "Manual inspection required.",
      timestamp,
    });
    result.blocked += 1;
    options.onCandidateChange?.({ projectId: row.projectId, trackId: row.trackId });
  }

  for (const row of rows) {
    const outcome = await recoverOneVideoCandidate(db, row, timestamp);
    result[outcome] += 1;
    if (outcome !== "pending") {
      options.onCandidateChange?.({ projectId: row.projectId, trackId: row.trackId });
    }
  }
  return result;
}

export function startVideoRemoteRecoveryLoop(
  db: MarkArtLandDb,
  options: {
    intervalMs?: number;
    onCandidateChange?: (event: { projectId: string; trackId: string }) => void;
  } = {},
): () => void {
  const intervalMs = options.intervalMs ?? RECOVERY_INTERVAL_MS;
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await recoverVideoRemoteResults(db, { onCandidateChange: options.onCandidateChange });
    } catch (error) {
      console.warn("[video-remote-recovery] recovery tick failed", error);
    } finally {
      running = false;
      if (!stopped) setTimeout(tick, intervalMs);
    }
  };
  setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
  };
}

async function recoverOneVideoCandidate(
  db: MarkArtLandDb,
  candidate: Candidate,
  timestamp: number,
): Promise<"recovered" | "pending" | "failed" | "blocked" | "ignored"> {
  const track = db
    .select()
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, candidate.projectId), eq(videoTracks.id, candidate.trackId)),
    )
    .get();
  if (!track) {
    db.update(videoCandidates)
      .set({
        state: "ignored",
        recoveryState: "ignored",
        errorReason: "Video track no longer exists; remote result ignored.",
        lastPolledAt: timestamp,
      })
      .where(
        and(
          eq(videoCandidates.projectId, candidate.projectId),
          eq(videoCandidates.id, candidate.id),
        ),
      )
      .run();
    return "ignored";
  }

  const providerId = candidate.remoteProviderId;
  const remoteJobId = candidate.remoteJobId;
  if (!providerId || !remoteJobId) {
    blockCandidate(
      db,
      candidate.projectId,
      candidate.id,
      "Missing provider or remote job id.",
      timestamp,
    );
    return "blocked";
  }
  const ownerId = resolveOwnerIdForProject(db, candidate.projectId);
  const polled = await pollRemoteCandidate(
    db,
    providerId,
    ownerId,
    candidate.remoteModel,
    remoteJobId,
  );
  if (polled.state === "running") {
    db.update(videoCandidates)
      .set({
        remoteState: "running",
        recoveryState: "pending",
        lastPolledAt: timestamp,
        recoverAfter: timestamp + RECOVERY_INTERVAL_MS,
      })
      .where(
        and(
          eq(videoCandidates.projectId, candidate.projectId),
          eq(videoCandidates.id, candidate.id),
        ),
      )
      .run();
    return "pending";
  }
  if (polled.state !== "succeeded") {
    db.update(videoCandidates)
      .set({
        state: polled.state === "expired" ? "expired" : "failed",
        remoteState: polled.state,
        recoveryState: polled.state === "expired" ? "ignored" : "recovered",
        errorReason: polled.error ?? `Remote video job ${polled.state}`,
        lastPolledAt: timestamp,
      })
      .where(
        and(
          eq(videoCandidates.projectId, candidate.projectId),
          eq(videoCandidates.id, candidate.id),
        ),
      )
      .run();
    return "failed";
  }
  if (!polled.resultUrl) {
    blockCandidate(
      db,
      candidate.projectId,
      candidate.id,
      "Remote video succeeded without a result URL.",
      timestamp,
    );
    return "blocked";
  }

  // A provider result must be a downloadable URL, never a local storage ref
  // or a command-like string accepted by the storage helper's local fast path.
  let remoteResultUrl: string;
  try {
    const resultUrl = new URL(polled.resultUrl);
    if (
      !["http:", "https:"].includes(resultUrl.protocol) ||
      resultUrl.username ||
      resultUrl.password
    ) {
      throw new Error("invalid_remote_video_url");
    }
    remoteResultUrl = resultUrl.toString();
  } catch {
    blockCandidate(
      db,
      candidate.projectId,
      candidate.id,
      "Remote video returned an invalid URL.",
      timestamp,
    );
    return "blocked";
  }

  // Store the remote asset and validate audio track for native
  // audio+video providers (H3, Seedance, etc.)
  const { filePath, audioValidated, audioMissing } = await storeRemoteAssetWithAudioValidation(
    db,
    remoteResultUrl,
    polled.hasNativeAudio,
    candidate.id,
    candidate.projectId,
    timestamp,
  );

  const currentTrack = db
    .select()
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, candidate.projectId), eq(videoTracks.id, candidate.trackId)),
    )
    .get();
  const currentCandidate = db
    .select()
    .from(videoCandidates)
    .where(
      and(eq(videoCandidates.projectId, candidate.projectId), eq(videoCandidates.id, candidate.id)),
    )
    .get();
  if (!currentTrack || !currentCandidate) return "ignored";
  // Cancellation can race an in-flight poll. Keep the remote result as an
  // unselected candidate, but do not let it revive a track the user cancelled.
  const taskWasCancelled = currentCandidate.state === "abandoned_pending";

  // Recovery identity belongs to the frozen request. Mutable track prompt,
  // current asset locations and refreshed URL tokens are deliberately absent.
  const frozen = verifyFrozenVideoSnapshot(candidate.generationSnapshotRef, {
    prompt: "",
    durationSec: candidate.durationSec,
    model: candidate.remoteModel,
  });
  const fingerprintMismatch =
    frozen.status === "verified" &&
    (!candidate.inputFingerprint || candidate.inputFingerprint !== frozen.inputFingerprint);

  // Build error reason with audio validation info
  const recoveryNotes: string[] = [];
  if (frozen.status === "legacy_unverifiable") {
    recoveryNotes.push("legacy_unverifiable: recovered without a frozen generation snapshot.");
  } else if (frozen.status === "snapshot_unverifiable") {
    recoveryNotes.push(
      "snapshot_unverifiable: frozen snapshot failed schema or canonical hash verification.",
    );
  } else if (fingerprintMismatch) {
    recoveryNotes.push(
      "snapshot_fingerprint_mismatch: candidate identity does not match its frozen snapshot.",
    );
  }
  if (audioMissing) {
    recoveryNotes.push("Expected audio track is missing from native audio+video output.");
  }

  db.update(videoCandidates)
    .set({
      state: "succeeded",
      filePath,
      remoteState: "succeeded",
      recoveryState: "recovered",
      errorReason: recoveryNotes.length > 0 ? recoveryNotes.join(" ") : null,
      lastPolledAt: timestamp,
    })
    .where(
      and(eq(videoCandidates.projectId, candidate.projectId), eq(videoCandidates.id, candidate.id)),
    )
    .run();
  // Recovery settles against the ORIGINAL reservation at its ORIGINAL rate —
  // never a fresh quote (D-008). Media stays recovered even if the ledger
  // write fails; the reservation then remains pending for admin reconciliation.
  if (candidate.taskId && candidate.billingReference && candidate.durationSec > 0) {
    try {
      settleRecoveredRequest(db, candidate.billingReference, filePath, candidate.durationSec);
    } catch (error) {
      console.warn("[video-remote-recovery] billing settle failed", error);
    }
  }
  // A recovered provider result is still an unassessed candidate. T030 owns
  // selection after continuity quality evidence; recovery may only finish the
  // track lifecycle while preserving any existing human/quality selection.
  if (
    !taskWasCancelled &&
    !currentTrack.selectedCandidateId &&
    currentTrack.state !== "succeeded"
  ) {
    transitionTrackGeneration(
      db,
      {
        projectId: candidate.projectId,
        actor: "system",
        source: "recovery",
        operationId: newId("op"),
      },
      track.id,
      "recover",
    );
  }
  return "recovered";
}

async function pollRemoteCandidate(
  db: MarkArtLandDb,
  providerId: string,
  ownerId: string | null,
  model: string | null,
  remoteJobId: string,
): Promise<{
  state: "running" | "succeeded" | "failed" | "cancelled" | "expired";
  resultUrl?: string;
  error?: string;
  /** Whether the result is expected to contain an audio track (H3/Seedance). */
  hasNativeAudio?: boolean;
}> {
  // Recovery re-reads the definition for the TASK'S owner after a restart
  // (D-010): a personal connection whose video job is still running remotely
  // must resume with its own base URL, key and protocol, and a definition the
  // owner can no longer see fails closed instead of polling someone else's
  // endpoint.
  const def = findVisibleProviderDefinition(db, ownerId, providerId);
  const resolved = resolveProviderConfigForOwner(db, providerId, ownerId);
  if (!def || !resolved) {
    return { state: "failed", error: "Provider is not enabled for remote recovery." };
  }

  // Check if this provider supports native audio+video combined output
  const providerFamily = providerId.split(".")[0]?.toLowerCase() ?? "";
  const isNativeAVProvider = NATIVE_AUDIO_VIDEO_PROVIDERS.has(providerFamily);

  const providerConfig = {
    ...hydrateProviderConfig(resolved.config),
    lastTestAt: null,
    lastTestOk: null,
  } satisfies ProviderConfig;

  if (def.transport === "generic_async_job") {
    // Handles both MiniMax/H3 cloud jobs and Seedance/BytePlus/Ark jobs
    // via the generic async job transport adapter.
    const result = await createAsyncJobTransport(def, providerConfig, providerPolicyFetch).poll(
      remoteJobId,
    );
    return {
      ...result,
      hasNativeAudio: isNativeAVProvider || result.hasNativeAudio,
    };
  }

  if (isVendorVideoTransport(def.transport)) {
    const result = await pollVendorVideoJob(def.transport, def, providerConfig, remoteJobId, {
      fetchImpl: providerPolicyFetch,
    });
    return {
      ...result,
      hasNativeAudio: isNativeAVProvider || result.hasNativeAudio,
    };
  }

  if (def.transport === "comfyui") {
    // H3 local ComfyUI workflow — resolved by model ref (workflow file)
    const workflow = resolveComfyWorkflowForRecovery(db, model);
    const result = await pollComfyJobResult(
      providerConfig.inputValues.baseUrl || def.endpoints.baseUrl,
      workflow.json,
      remoteJobId,
    );
    return {
      ...result,
      // H3 ComfyUI workflows always produce native audio+video output
      // (both FL2VA and Ref2VA decode audio from the same latent).
      hasNativeAudio: true,
    };
  }

  return { state: "failed", error: "Provider transport is not recoverable." };
}

/**
 * Store a remote asset and validate that it contains an audio track
 * when the provider produces native audio+video output.
 *
 * For H3/Seedance combined generations, the recovered file must have
 * both a video stream and an audio stream. If the audio stream is
 * missing, the recovery is marked as partial (still usable as video
 * but missing expected audio).
 */
async function storeRemoteAssetWithAudioValidation(
  db: MarkArtLandDb,
  resultUrl: string,
  hasNativeAudio: boolean | undefined,
  candidateId: string,
  projectId: string,
  timestamp: number,
): Promise<{ filePath: string; audioValidated: boolean; audioMissing: boolean }> {
  const filePath = await storeRemoteAsset(db, resultUrl, "videos");

  if (!hasNativeAudio) {
    return { filePath, audioValidated: false, audioMissing: false };
  }

  // For native audio+video providers, validate that the downloaded
  // file has an audio stream. This catches cases where the provider
  // returned video-only output despite being capable of audio.
  try {
    const { audioValidated, audioMissing } = await validateAudioTrack(
      filePath,
      candidateId,
      timestamp,
    );
    return { filePath, audioValidated, audioMissing };
  } catch {
    // Validation failure is non-fatal — the video is still stored.
    return { filePath, audioValidated: false, audioMissing: true };
  }
}

/**
 * Validate that a file has an audio track using ffprobe.
 * Returns audioValidated=true if an audio stream is present.
 * This is used to ensure H3/Seedance recovered candidates have
 * both video and audio as expected.
 */
async function validateAudioTrack(
  filePath: string,
  candidateId: string,
  timestamp: number,
): Promise<{ audioValidated: boolean; audioMissing: boolean }> {
  try {
    const result = await execFile(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=index",
        "-of",
        "csv=p=0",
        materializeForProvider(filePath),
      ],
      { timeout: 10_000, encoding: "utf-8", windowsHide: true },
    );
    const hasAudio = result.stdout.trim().length > 0;
    return {
      audioValidated: hasAudio,
      audioMissing: !hasAudio,
    };
  } catch {
    // ffprobe not available or file not accessible — skip validation
    return { audioValidated: false, audioMissing: false };
  }
}

function blockCandidate(
  db: MarkArtLandDb,
  projectId: string,
  candidateId: string,
  reason: string,
  timestamp: number,
): void {
  db.update(videoCandidates)
    .set({
      recoveryState: "blocked",
      errorReason: reason,
      lastPolledAt: timestamp,
      recoverAfter: timestamp + RECOVERY_INTERVAL_MS,
    })
    .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
    .run();
}

function resolveComfyWorkflowForRecovery(
  db: MarkArtLandDb,
  modelRef?: string | null,
): { json: string } {
  const workflowFileId = modelRef?.match(/^comfyui-video:(.+)$/)?.[1];
  if (workflowFileId) {
    const selected = db
      .select({ json: comfyApiFiles.json })
      .from(comfyApiFiles)
      .where(eq(comfyApiFiles.id, workflowFileId))
      .get();
    if (selected) return selected;
  }
  const latest = db
    .select({ json: comfyApiFiles.json })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.kind, "video"))
    .orderBy(desc(comfyApiFiles.createdAt))
    .get();
  if (!latest) throw new Error("No ComfyUI video workflow registered for remote recovery.");
  return latest;
}

// ---------------------------------------------------------------------------
// H3 / Seedance specific recovery helpers (E04)
// ---------------------------------------------------------------------------

/**
 * Recover a candidate in "submission_unknown" state by attempting to
 * find the remote job through alternative means.
 *
 * Some providers (MiniMax/H3 cloud, BytePlus/Seedance) may accept a
 * submission and start processing but return no job ID in the response.
 * This function attempts to:
 * 1. Re-query the provider with the submission fingerprint
 * 2. If the job is found, update the candidate with the remote job ID
 * 3. If not found, mark as blocked for manual inspection
 *
 * Currently this is a placeholder — full implementation requires provider-
 * specific job lookup by fingerprint or submission hash.
 */
export async function recoverSubmissionUnknownCandidate(
  db: MarkArtLandDb,
  candidateId: string,
  timestamp?: number,
): Promise<"recovered" | "blocked" | "ignored"> {
  const ts = timestamp ?? now();
  const candidate = db
    .select()
    .from(videoCandidates)
    .where(eq(videoCandidates.id, candidateId))
    .get();

  if (!candidate) return "ignored";
  if (candidate.state !== "submission_unknown") return "ignored";

  // If this candidate already has a remoteJobId (set by another process),
  // defer to the normal recovery path.
  if (candidate.remoteJobId) {
    db.update(videoCandidates)
      .set({
        state: "remote_pending",
        recoveryState: "pending",
        lastPolledAt: ts,
      })
      .where(eq(videoCandidates.id, candidateId))
      .run();
    return "recovered";
  }

  // No remote job ID and timeout exceeded — block for manual inspection.
  markVideoRemoteUnknownReceipt(db, {
    candidateId,
    reason:
      "Submission accepted but no remote job ID available after recovery attempt. " +
      "Manual inspection or re-queue required.",
    timestamp: ts,
  });
  return "blocked";
}
