import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  and,
  comfyApiFiles,
  eq,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import {
  BUILTIN_PROVIDERS,
  createAsyncJobTransport,
  isVendorVideoTransport,
  pollVendorVideoJob,
} from "@markartland/providers";
import type { ProviderConfig } from "@markartland/shared";
import { newId, now } from "@markartland/shared";
import { desc, inArray, isNotNull } from "drizzle-orm";
import { pollComfyJobResult } from "./comfyClient";
import { settleRecoveredRequest } from "./commerce";
import { transitionTrackGeneration } from "./dataObjects/generationStateTransitions";
import { providerPolicyFetch } from "./outboundPolicy";
import {
  resolveOwnerIdForProject,
  resolveProviderConfigForOwner,
} from "./providerConfigResolution";
import { hydrateProviderConfig } from "./secrets";
import { storeRemoteAsset } from "./storage";

type Candidate = typeof videoCandidates.$inferSelect;
type Track = typeof videoTracks.$inferSelect;

const RECOVERABLE_STATES = ["remote_pending", "abandoned_pending", "generating"];
const RECOVERY_INTERVAL_MS = 30_000;

export function createVideoGenerationCandidate(
  db: MarkArtLandDb,
  input: {
    id: string;
    projectId: string;
    trackId: string;
    taskId: string;
    durationSec: number;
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
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        prompt: input.prompt.trim(),
        durationSec: input.durationSec,
        model: input.model ?? "",
        referenceHashes: input.referenceHashes?.length ? [...input.referenceHashes] : undefined,
        generateAudio: input.generateAudio === true ? true : undefined,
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
    const snapshot = JSON.parse(snapshotJson);
    const refHashes: string[] = (snapshot.references ?? []).map(
      (ref: { contentHash: string }) => ref.contentHash,
    );
    return videoTrackInputFingerprint({
      prompt: snapshot.prompt?.final ?? fallback.prompt,
      durationSec: fallback.durationSec,
      model: snapshot.parameters?.model ?? fallback.model,
      referenceHashes: refHashes.length > 0 ? refHashes : undefined,
      generateAudio: snapshot.parameters?.generateAudio,
    });
  } catch {
    return null;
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
  const rows = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        isNotNull(videoCandidates.remoteJobId),
        inArray(videoCandidates.state, RECOVERABLE_STATES),
      ),
    )
    .all()
    .filter((row) => row.recoverAfter == null || row.recoverAfter <= timestamp)
    .slice(0, options.limit ?? 25);

  const result: VideoRemoteRecoveryResult = {
    checked: rows.length,
    recovered: 0,
    pending: 0,
    failed: 0,
    blocked: 0,
    ignored: 0,
  };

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

  const filePath = await storeRemoteAsset(db, polled.resultUrl, "videos");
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

  // Compute the expected fingerprint from the frozen snapshot (if available),
  // falling back to current track params for legacy candidates that lack one.
  const expectedFingerprint =
    snapshotInputFingerprint(candidate.generationSnapshotRef, {
      prompt: currentTrack.prompt,
      durationSec: currentTrack.durationSec,
      model: currentTrack.model,
    }) ?? candidate.inputFingerprint;
  const staleInput =
    !!candidate.inputFingerprint && candidate.inputFingerprint !== expectedFingerprint;
  const mayAutoSelect =
    !currentTrack.selectedCandidateId &&
    currentCandidate.state !== "abandoned_pending" &&
    !staleInput;

  db.update(videoCandidates)
    .set({
      state: "succeeded",
      filePath,
      remoteState: "succeeded",
      recoveryState: "recovered",
      errorReason: staleInput ? "Recovered from an older prompt or model." : null,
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
  if (mayAutoSelect) {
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
      { selectedCandidateId: candidate.id },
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
}> {
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === providerId);
  const resolved = resolveProviderConfigForOwner(db, providerId, ownerId);
  if (!def || !resolved) {
    return { state: "failed", error: "Provider is not enabled for remote recovery." };
  }
  const providerConfig = {
    ...hydrateProviderConfig(resolved.config),
    lastTestAt: null,
    lastTestOk: null,
  } satisfies ProviderConfig;
  if (def.transport === "generic_async_job") {
    return createAsyncJobTransport(def, providerConfig, providerPolicyFetch).poll(remoteJobId);
  }
  if (isVendorVideoTransport(def.transport)) {
    return pollVendorVideoJob(def.transport, def, providerConfig, remoteJobId, {
      fetchImpl: providerPolicyFetch,
    });
  }
  if (def.transport === "comfyui") {
    const workflow = resolveComfyWorkflowForRecovery(db, model);
    return pollComfyJobResult(
      providerConfig.inputValues.baseUrl || def.endpoints.baseUrl,
      workflow.json,
      remoteJobId,
    );
  }
  return { state: "failed", error: "Provider transport is not recoverable." };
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
