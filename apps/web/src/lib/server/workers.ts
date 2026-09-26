import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { LlmCallInput, LlmClient, LlmResponse, LlmStreamHandlers } from "@markartland/agent";
import {
  type MarkArtLandDb,
  assets,
  audioBindings,
  chapters,
  characterBios,
  comfyApiFiles,
  creationScopes,
  deliveryGateRuns,
  derivedAssets,
  episodeProductionWorkspaces,
  generationAttempts,
  generationRequestOutputs,
  generationRequests,
  imageFlows,
  materializeForProvider,
  mediaAssetVersions,
  mediaCandidates,
  modelBindings,
  novelMemory,
  novels,
  productionOperations,
  projects,
  type providerConfigs,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyBible,
  storyboardAssets,
  storyboards,
  tasks,
  toDataRef,
  versionSnapshots,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
  worldbuilding,
} from "@markartland/db";
import {
  BUILTIN_PROVIDERS,
  type CompiledRequest,
  LTX_ARTIFACT_NEGATIVE,
  MINIMAX_H3_MODEL,
  type ProductionServiceFamily,
  buildVideoPrompt,
  compileProductionRequest,
  createAsyncJobTransport,
  createTtsTransport,
  inputContractFromModel,
  isVendorVideoTransport,
  mapCompiledVideoRequestToParams,
  matchVoice,
  planContinuityCarriers,
  pollVendorVideoJob,
  project,
  providerBaseUrl,
  resolveCapabilityProfile,
  runAsyncJobTransport,
  runOpenAiImage,
  runVendorVideoJob,
  specializeDefForModel,
  submitVendorVideoJob,
} from "@markartland/providers";
import type {
  CompiledVideoJobInput,
  VendorPollResult,
  VendorVideoTransport,
  VideoJobParams,
} from "@markartland/providers";
import {
  AssetFeatureCardSchema,
  type AssetMentionCatalogItem,
  AssetStructuredSchema,
  type AssetVisualSourceRef,
  AssetVisualSpecSchema,
  type CapabilityProfile,
  ChapterEventSchema,
  ChapterOutlineItemSchema,
  ChapterOutlineSchema,
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  type GenerationIntent,
  GenerationIntentSchema,
  type GenerationMode,
  type GenerationRecipe,
  GenerationRecipeSchema,
  type MaterialManifest,
  type ModelDef,
  type OperationRecord,
  type ProductionResult,
  type ProductionServices,
  type ProviderDef,
  SCENARIO_TASK_TYPES_WITHOUT_WORKER,
  StoryBibleSchema,
  type StoryboardAssetRef,
  VideoDescSchema,
  type VideoPromptFormat,
  newId,
  now,
  readAssetVisualSpec,
  splitNegativeSegment,
  taskCapability,
} from "@markartland/shared";
import type { TaskCenter, TaskRow } from "@markartland/tasks";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  type AssetExtractionChunk,
  assembleAssetExtractionSources,
} from "./assetExtractionSources";
import type { AssetGenerationPlan } from "./assetGenerationPolicy";
import { compileAssetImagePrompt, isArtManualAssetType } from "./assetPrompt";
import { auditOwner } from "./audit/auditOwner";
import { runComfyJob } from "./comfyClient";
import { withCreditCharge } from "./commerce";
import {
  type CompiledContinuityMaterials,
  compileContinuityMaterials,
} from "./continuityMaterialCompiler";
import {
  type ContinuityQualityEvaluatorDependencies,
  type ContinuityQualityStatus,
  type ContinuityQualitySubject,
  type ContinuityVisionAnalyzer,
  createContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import {
  LOCAL_UPSCALED_IMAGE_TIERS,
  LOCAL_UPSCALED_TIERS,
  upscaleCreationImage,
  upscaleCreationVideo,
} from "./creationHdUpscale";
import { runCreativeDocumentGeneration } from "./creativeDocumentTasks";
import {
  createAsset,
  createAudioBinding,
  enrichAssetVisualSpec,
  linkEpisodeAsset,
  updateAsset,
} from "./dataObjects/assetCommands";
import { appendGenerationEvent } from "./dataObjects/generationRequestCommands";
import {
  transitionAssetGeneration,
  transitionImageFlowGeneration,
  transitionStoryboardAudio,
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";
import {
  claimGenerationOutput,
  completeGenerationOutput,
  failGenerationOutput,
  materializeMediaVersion,
  settleGenerationRequestOutputs,
  transitionGenerationAttempt,
} from "./dataObjects/mediaVersionCommands";
import {
  appendChapters,
  deleteReplaceableChapters,
  replaceChapterEvents,
  updateChapter,
  updateNovel,
  upsertNovelMemory,
  upsertStoryBible,
} from "./dataObjects/narrativeCommands";
import {
  completeProductionOperation,
  recordProductionOperationReceipt,
} from "./dataObjects/productionRunCommands";
import { updateScriptEpisodeState } from "./dataObjects/scriptEpisodeCommands";
import { replaceTrackReferences, updateTrack } from "./dataObjects/trackCommands";
import { defaultModelRefForKind } from "./defaultModels";
import { DeliveryGateAssertionError, assertProjectDeliveryGate } from "./deliveryGateAssertion";
import {
  cancelDeliveryTimeline,
  completeDeliveryTimeline,
  failDeliveryTimeline,
  markDeliveryTimelineRunning,
  readDeliveryTimelineForWorker,
} from "./deliveryTimeline";
import { buildTextFallbackCard, getOrCreateFeatureCard, persistFeatureCard } from "./featureCards";
import {
  type FfmpegCommandRunner,
  buildCompositeFfmpegArgs,
  buildPromoExportFileName,
  runFfmpeg,
} from "./ffmpeg";
import {
  type GenerationStreamRegistry,
  generationStream,
  generationStreamKey,
} from "./generationStream";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import {
  type MediaCandidateGateEvidence,
  assessGeneratedCandidateContinuity,
  recordMediaCandidate,
  selectMediaCandidate,
} from "./mediaCandidates";
import {
  buildChapterLengthInstruction,
  buildChapterRewriteInstruction,
  chapterOutlineOutputTokenBudget,
  chapterOutputTokenBudget,
  chapterRewriteSourceExcerpt,
  isChapterLengthOutsideTarget,
  memoryDeltaOutputTokenBudget,
  novelNarrativePromptStyleIds,
  parseJsonArrayWithSchema,
  parseJsonObjectWithSchema,
  storyBibleOutputTokenBudget,
} from "./novelGeneration";
import {
  type NovelMemoryState,
  emptyMemory,
  formatMemoryForPrompt,
  normalizeKeyFacts,
  parseMemoryDelta,
  reduceMemory,
  synopsisNeedsCompression,
} from "./novelMemory";
import { selectChapterEventsInStoryOrder } from "./novelOrdering";
import { providerPolicyFetch } from "./outboundPolicy";
import { ownerDefaultModelSource } from "./personalModels";
import {
  composeExecutionSnapshotFromUpstream,
  executeProductionOperation,
  isProductionOperation,
} from "./productionOperations";
import {
  type ProductionExecutionContext,
  createProductionWorkerServices,
  parseProductionSnapshot,
} from "./productionWorkerServices";
import {
  decodePerShotPromptDocument,
  encodePerShotPromptDocument,
  pendingPromoShots,
} from "./promoShotGeneration";
import {
  authorObjectPrompt,
  autoEnqueueObjectPrompt,
  markPromptAuthoringFailed,
  recordPromptGenerationFailure,
  runObjectPromptGeneration,
} from "./promptGeneration";
import {
  type GenerationTargetKind,
  buildGenerationEnvelope,
  compileImageGenerationRequest,
} from "./promptInjectionPolicy";
import { summarizeVideoGenerationInput } from "./promptObservability";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
  resolveProviderConfigForOwner,
} from "./providerConfigResolution";
import { findVisibleProviderDefinition, visibleProviderDefinitions } from "./providerDefinitions";
import { shouldReleaseSchedulingSlotAfterProviderSubmission } from "./schedulerPolicy";
import { hydrateProviderConfig } from "./secrets";
import { skillSource } from "./skills";
import { storageRoot, storeBytes, storeRemoteAsset } from "./storage";
import { createJsonArrayStreamer } from "./streamingJsonArray";
import { artManualForProject, artStyleVideoTags, directorStyleFragment } from "./styleManual";
import { assertTaskEntrypoint } from "./taskCreationPolicy";
import { recordUnitUsage } from "./usage";
import {
  completeVideoCandidate,
  createVideoGenerationCandidate,
  discardVideoCandidate,
  failVideoCandidate,
  markVideoRemoteAwaitingRecovery,
  markVideoRemoteSubmitted,
  recordVideoLipsyncCandidate,
  videoTrackInputFingerprint,
} from "./videoRemoteRecovery";

/**
 * Task-center workers. This is the missing half of the execution chain:
 * routes only enqueue task rows — the workers registered here actually run
 * them, drive the related object's state machine (queued → generating →
 * succeeded/failed), and persist results. Every TaskType has a worker so no
 * task can ever sit in the queue forever; capabilities that genuinely aren't
 * available fail fast with an actionable reason instead.
 */
/**
 * Register a worker wrapped in an audit trace: every task EXECUTION opens one
 * `traceId` so its model rounds (recorded in llm.ts under the ambient
 * AsyncLocalStorage trace), state changes, and terminal status are captured —
 * the same full-chain audit chat turns get. Each retry is its own execution and
 * therefore its own trace. The wrap never alters worker behavior or swallows
 * errors (the center still owns retries/cancellation).
 */
function registerAuditedWorker(
  taskCenter: TaskCenter,
  type: Parameters<TaskCenter["registerWorker"]>[0],
  worker: Parameters<TaskCenter["registerWorker"]>[1],
): void {
  const register = taskCenter.registerWorker.bind(taskCenter);
  register(type, async (task, signal, controls) => {
    const trace = auditOwner.openTrace({
      kind: "task",
      projectId: task.projectId,
      taskId: task.id,
      taskType: task.type,
      model: task.model ?? undefined,
    });
    auditOwner.event(
      "task_state",
      {
        taskId: task.id,
        type: task.type,
        state: "running",
        retryCount: task.retryCount,
        relatedObject: task.relatedObject,
        payload: task.payload,
      },
      { trace },
    );
    try {
      await auditOwner.runInTrace(trace, () => worker(task, signal, controls));
      auditOwner.event(
        "task_state",
        { taskId: task.id, state: signal.aborted ? "cancelled" : "succeeded" },
        { trace },
      );
      auditOwner.closeTrace(trace, { status: signal.aborted ? "cancelled" : "completed" });
    } catch (err) {
      const aborted = signal.aborted;
      const message = err instanceof Error ? err.message : String(err);
      auditOwner.event(
        "task_state",
        { taskId: task.id, state: aborted ? "cancelled" : "failed", error: message },
        { trace },
      );
      auditOwner.closeTrace(trace, {
        status: aborted ? "cancelled" : "failed",
        error: message,
      });
      throw err;
    }
  });
}

export function registerWorkers(db: MarkArtLandDb, taskCenter: TaskCenter): void {
  registerAuditedWorker(taskCenter, "creative_document_generation", (task, signal) =>
    runCreativeDocumentGeneration(db, task, signal, async (input) => {
      // Dynamic import avoids making serverContext -> workers -> agent ->
      // serverContext a module-initialization cycle. Tasks run only after the
      // context singleton and worker registry are fully initialized.
      const { runBackgroundAgentSkill } = await import("./agent");
      return runBackgroundAgentSkill(input);
    }),
  );
  registerAuditedWorker(taskCenter, "story_bible_generation", (task, signal) =>
    runStoryBibleGeneration(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "chapter_outline_generation", (task, signal) =>
    runChapterOutlineGeneration(db, task, signal),
  );
  // chapter_writing may chain the next chapter — it needs the taskCenter handle.
  registerAuditedWorker(taskCenter, "chapter_writing", (task, signal) =>
    runChapterWriting(db, taskCenter, task, signal),
  );
  registerAuditedWorker(taskCenter, "chapter_event_extraction", (task, signal) =>
    runChapterEventExtraction(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "asset_extraction", (task, signal) =>
    runAssetExtraction(db, taskCenter, task, signal),
  );
  registerAuditedWorker(taskCenter, "asset_feature_extraction", (task, signal) =>
    runAssetFeatureExtraction(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "prompt_generation", async (task) => {
    try {
      await runObjectPromptGeneration(db, task, (videoTask, resolved) =>
        runVideoPromptGeneration(db, videoTask, resolved.videoAspectInstruction),
      );
    } catch (error) {
      recordPromptGenerationFailure(task, error);
      throw error;
    }
  });
  registerAuditedWorker(taskCenter, "asset_image_generation", (task, signal, controls) =>
    runImageGeneration(db, task, "asset", signal, () => controls.releaseSchedulingSlot()),
  );
  registerAuditedWorker(taskCenter, "derived_asset_generation", (task, signal, controls) =>
    runImageGeneration(db, task, "derived_asset", signal, () => controls.releaseSchedulingSlot()),
  );
  registerAuditedWorker(taskCenter, "storyboard_image_generation", (task, signal, controls) =>
    runImageGeneration(db, task, "storyboard", signal, () => controls.releaseSchedulingSlot()),
  );
  registerAuditedWorker(taskCenter, "image_flow_generation", (task, signal, controls) =>
    runImageGeneration(db, task, "image_flow", signal, () => controls.releaseSchedulingSlot()),
  );
  registerAuditedWorker(taskCenter, "video_generation", (task, signal, controls) =>
    runVideoGeneration(db, task, signal, () => controls.releaseSchedulingSlot()),
  );
  // Creation-home generation (首页会话式生成与项目选择 D-007/D-022): private
  // and project creation threads ride the SAME queue as the workers above —
  // the request transaction (T021) froze provider/recipe truth; this worker
  // only executes it. The task input comes from creationGenerationTaskInput.
  registerAuditedWorker(taskCenter, "creation_generation", (task, signal, controls) =>
    runCreationGeneration(db, task, signal, {
      onProviderSubmitted: () => controls.releaseSchedulingSlot(),
    }),
  );
  registerAuditedWorker(taskCenter, "video_lipsync", (task, signal, controls) =>
    runVideoLipsync(db, task, signal, () => controls.releaseSchedulingSlot()),
  );
  registerAuditedWorker(taskCenter, "video_composite", (task, signal) =>
    runVideoComposite(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "delivery_gate_check", (task) =>
    runDeliveryGateCheck(db, task),
  );
  // RETIRED entry — no code creates `video_prompt_generation` anymore; the
  // `tracks/prompt` route routes every track (single or batch) through the
  // guarded standard `prompt_generation` service. Kept ONLY so a task persisted
  // by an older build still drains on restart. Do NOT enqueue new tasks of this
  // type — use `enqueueObjectPromptGeneration` so the dependency closure,
  // fingerprint overwrite protection and enabled-skill checks apply (the
  // promptEntryPolicy tripwire enforces the route no longer creates it).
  registerAuditedWorker(taskCenter, "video_prompt_generation", async (task) => {
    await runVideoPromptGeneration(db, task);
  });
  registerAuditedWorker(taskCenter, "voice_binding", (task) => runVoiceBinding(db, task));
  registerAuditedWorker(taskCenter, "tts_generation", (task, signal) =>
    runTtsGeneration(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "export", (task, signal) => runExport(db, task, signal));
  // Scenario stages whose worker has not been built yet. Their capability entry
  // is `disabled`, so no entrypoint can enqueue one — but a type with NO
  // registered worker is invisible to the scheduler and would sit "pending"
  // forever if a row ever appeared (an older build, a direct create()). A
  // throwing worker turns that silent hang into an immediate, readable failure.
  for (const type of SCENARIO_TASK_TYPES_WITHOUT_WORKER) {
    // production_operation gets a real worker below — skip the placeholder.
    if (type === "production_operation") continue;
    registerAuditedWorker(taskCenter, type, async () => {
      throw new Error(
        taskCapability(type).disabledReason ?? `${type} has no worker in this build.`,
      );
    });
  }

  // E-06: production_operation — the unified entry point for all production
  // run operations. The task payload carries the operation identity; the
  // handler loads the full operation record and its frozen snapshot, then
  // delegates to executeProductionOperation which routes by operation type
  // to the correct C/D/F/B/E/G/H service port.
  registerAuditedWorker(taskCenter, "production_operation", (task, signal) =>
    runProductionOperationTask(db, task, signal),
  );
}

/**
 * Execute one production_operation task: snapshot resolution, typed-port
 * execution, and the D-003 completion commit (outputs persisted through the
 * completion owner BEFORE the task may report success). Exported so recovery
 * paths and tests drive the exact registered worker body.
 */
export async function runProductionOperationTask(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
  servicesOverride?: ProductionServices,
): Promise<void> {
  if (signal?.aborted) throw new Error("production_operation_cancelled");

  const payload = task.payload as
    | {
        runId?: unknown;
        operationKey?: unknown;
        attempt?: unknown;
      }
    | undefined;
  if (
    !payload ||
    typeof payload.runId !== "string" ||
    typeof payload.operationKey !== "string" ||
    typeof payload.attempt !== "number"
  ) {
    throw new Error(
      "production_operation_payload_invalid: expected { runId, operationKey, attempt }",
    );
  }

  // Load the full operation record from DB.
  const operationRow = db
    .select()
    .from(productionOperations)
    .where(
      and(
        eq(productionOperations.runId, payload.runId as string),
        eq(productionOperations.operationKey, payload.operationKey as string),
        eq(productionOperations.attempt, payload.attempt as number),
      ),
    )
    .get();

  if (!operationRow) {
    throw new Error(
      `production_operation_not_found: ${payload.operationKey} attempt ${payload.attempt}`,
    );
  }

  // D-006: an operation that already carries a remote receipt had its submit
  // ACCEPTED by the provider — re-running it here would charge for a second
  // paid job. Recovery goes through the receipt (remote recovery / operator),
  // never a blind re-submit.
  if (operationRow.remoteHandle && operationRow.state !== "succeeded") {
    throw new Error(
      `remote_receipt_exists: operation ${payload.operationKey} attempt ${payload.attempt} was already accepted by the provider (${operationRow.remoteHandle}) — recover via the receipt instead of re-submitting`,
    );
  }

  // Determine the operation type from the key for routing. RUN operation
  // types are canonical snake_case; camelCase names belong only to ports.
  const operationType = operationRow.operationKey.split("::")[2];
  if (!operationType || !isProductionOperation(operationType)) {
    throw new Error(`production_operation_unknown_type: ${operationType}`);
  }

  // Resolve the immutable snapshot before invoking any port. A snapshotRef
  // may be the JSON body itself (new run command) or a version_snapshots id
  // (older/large payloads); neither path is allowed to fall back to live
  // plan state. Without a frozen snapshot the execution snapshot is
  // composed from the AUTHORITATIVE persisted upstream outputs (D-003) —
  // never from task payloads or live plan state.
  let snapshot = parseProductionSnapshot(operationRow.snapshotRef);
  if (!snapshot && operationRow.snapshotRef) {
    const persisted = db
      .select({ snapshot: versionSnapshots.snapshot })
      .from(versionSnapshots)
      .where(
        and(
          eq(versionSnapshots.id, operationRow.snapshotRef),
          eq(versionSnapshots.projectId, operationRow.projectId),
        ),
      )
      .get();
    snapshot = parseProductionSnapshot(persisted?.snapshot);
  }
  if (!snapshot) {
    snapshot = composeExecutionSnapshotFromUpstream(db, operationRow);
  }
  if (!snapshot) {
    throw new Error(
      `production_operation_snapshot_unavailable: ${operationRow.operationKey} attempt ${operationRow.attempt}`,
    );
  }

  // Every port here is backed by the existing C/D/F/B/G/H implementation.
  // Missing provider credentials, media, or plan references return a typed
  // failure from the adapter; no port is replaced by a success stub. The
  // execution context rides the abort signal and persists the remote receipt
  // the moment a submit is accepted (D-006).
  const services: ProductionServices =
    servicesOverride ??
    buildProductionServices(db, operationRow.projectId, {
      signal,
      onSubmitted: (remoteHandle) => {
        recordProductionOperationReceipt(db, {
          runId: operationRow.runId,
          projectId: operationRow.projectId,
          operationKey: operationRow.operationKey,
          attempt: operationRow.attempt,
          remoteHandle,
        });
      },
    });

  // Build the operation record with the frozen snapshot attached so
  // executeProductionOperation can pass it to the target service.
  const operationRecord = {
    operationKey: operationRow.operationKey,
    attempt: operationRow.attempt,
    state: operationRow.state as OperationRecord["state"],
    inputHash: operationRow.inputHash,
    taskId: operationRow.taskId,
    remoteHandle: operationRow.remoteHandle,
    outputRefs: operationRow.outputRefs,
    updatedAtMs: operationRow.updatedAt,
    snapshot,
  };

  const result = await executeProductionOperation(operationRecord, services);

  if (!result.ok) {
    throw new Error(
      `production_operation_failed: ${result.code ?? "unknown"} — ${result.message ?? String(result)}`,
    );
  }

  // D-003: the typed outputs and the terminal fact are committed through the
  // completion owner BEFORE the task may report success. The reconciler then
  // advances the run from this persisted truth — the success of a
  // production task without its persisted completion is an error, not a
  // result to reconstruct from the payload.
  const committed = completeProductionOperation(
    db,
    {
      projectId: operationRow.projectId,
      actor: "worker",
      source: "task",
      operationId: task.id,
    },
    {
      operationKey: operationRow.operationKey,
      attempt: operationRow.attempt,
      outputs: result.value.outputs,
      outputRefs: productionOutputRefsFromOutputs(result.value.outputs),
    },
  );
  if (!committed.ok) {
    throw new Error(`production_operation_commit_failed: ${committed.code} — ${committed.message}`);
  }
}

/** Durable reference strings for the completion row, derived from the typed
 * outputs: candidate/media ids, artifact ids and manifest ids. Informational
 * — the operation_succeeded event payload stays the authoritative body. */
function productionOutputRefsFromOutputs(outputs: Record<string, unknown>): string[] {
  const refs: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value && !refs.includes(value)) refs.push(value);
  };
  const media = outputs.media as { candidateId?: unknown } | undefined;
  if (media && typeof media === "object") push(media.candidateId);
  const artifact = outputs.artifact as { artifactId?: unknown } | undefined;
  if (artifact && typeof artifact === "object") push(artifact.artifactId);
  const manifest = outputs.manifest as { manifestId?: unknown } | undefined;
  if (manifest && typeof manifest === "object") push(manifest.manifestId);
  return refs;
}

/**
 * Build the registry of wired production services for the current process.
 * Each port is resolved from the server context once at startup; the
 * resulting bag is reused across all production_operation task executions.
 * `execution` (D-006) threads the abort signal and remote-receipt sink into
 * the blocking provider ports.
 */
export function buildProductionServices(
  db: MarkArtLandDb,
  projectId: string,
  execution?: ProductionExecutionContext,
): ProductionServices {
  return createProductionWorkerServices(db, projectId, execution);
}

export const DELIVERY_GATE_CHECK_IDS = [
  "anatomy",
  "temporal_consistency",
  "object_continuity",
  "text_integrity",
  "material_integrity",
  "physics",
] as const;

export type DeliveryGateCheckId = (typeof DELIVERY_GATE_CHECK_IDS)[number];
export type DeliveryGateCheckStatus = "pass" | "fail" | "uncertain";
export const DELIVERY_GATE_FAILURE_CLASSES = [
  "identity_drift",
  "morphing_artifact",
  "text_overlay_detected",
  "shot_boundary_incoherent",
  "motion_instability",
  "material_mismatch",
] as const;
export type DeliveryGateFailureClass = (typeof DELIVERY_GATE_FAILURE_CLASSES)[number];

export interface DeliveryGateCheck {
  id: DeliveryGateCheckId;
  status: DeliveryGateCheckStatus;
  evidenceFrames: number[];
  failureClass?: DeliveryGateFailureClass;
  shotIndex?: number;
  generationSummary?: {
    workflowVersion?: string;
    referenceCount: number;
    styleFragmentPresent: boolean;
  };
}

export interface DeliveryGateResult {
  gate: "pass" | "manual" | "fail";
  checks: DeliveryGateCheck[];
  reason?: "synthetic_gameplay_impersonation";
}

/** Deterministic six-item first-pass gate; human review remains authoritative. */
export function evaluateDeliveryGate(input: {
  checks: DeliveryGateCheck[];
  promoPurpose?: "ua_creative" | "social_short" | "official_trailer";
  gameplayProofProvenance?: "imported" | "synthesized";
  syntheticGameplayImpersonation?: boolean;
}): DeliveryGateResult {
  const byId = new Map(input.checks.map((check) => [check.id, check]));
  const checks = DELIVERY_GATE_CHECK_IDS.map(
    (id) => byId.get(id) ?? { id, status: "uncertain" as const, evidenceFrames: [] },
  );
  if (input.gameplayProofProvenance === "synthesized" && input.syntheticGameplayImpersonation) {
    return { gate: "fail", checks, reason: "synthetic_gameplay_impersonation" };
  }
  if (checks.some((check) => check.status === "fail")) return { gate: "fail", checks };
  if (checks.some((check) => check.status === "uncertain")) {
    return { gate: input.promoPurpose === "official_trailer" ? "fail" : "manual", checks };
  }
  return { gate: "pass", checks };
}

const CompositeTaskPayloadSchema = z.object({
  segments: z
    .array(
      z.object({
        path: z.string().min(1),
        kind: z.enum(["cg", "gameplay", "card"]),
        durationSec: z.number().positive().optional(),
      }),
    )
    .min(1),
  overlays: z.array(z.string().min(1)).default([]),
  outputPath: z.string().min(1),
  transitionPreset: z.enum(["hard_cut", "match_cut", "crossfade"]).default("hard_cut"),
  candidateId: z.string().min(1).optional(),
});

const DeliveryTimelineCompositeTaskPayloadSchema = z.object({
  timelineId: z.string().trim().min(1),
  outputPath: z.string().trim().min(1),
});

class DeliveryTimelineWorkerError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "DeliveryTimelineWorkerError";
  }
}

function operationContextForTask(task: TaskRow) {
  return {
    projectId: task.projectId,
    actor: "worker" as const,
    source: "task" as const,
    operationId: task.id,
  };
}

function deliveryTimelineFailureCode(error: unknown): string {
  if (error instanceof DeliveryTimelineWorkerError) return error.code;
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "timeline_compose_failed";
}

function deliveryTimelineGateFailureCode(reasons: readonly string[]): string {
  return `timeline_gate_${reasons.join("_") || "rejected"}`;
}

async function runDeliveryTimelineComposite(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  payload: z.infer<typeof DeliveryTimelineCompositeTaskPayloadSchema>,
): Promise<void> {
  const context = operationContextForTask(task);
  const workerRead = readDeliveryTimelineForWorker(db, task.projectId, payload.timelineId, task.id);
  if (!workerRead.ok) throw new DeliveryTimelineWorkerError("timeline_not_runnable");

  const running = markDeliveryTimelineRunning(db, context, payload.timelineId, task.id);
  if (!running.ok) throw new DeliveryTimelineWorkerError("timeline_not_runnable");

  try {
    if (signal.aborted) throw new DeliveryTimelineWorkerError("timeline_cancelled");

    const completed = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, task.projectId),
          eq(mediaCandidates.targetKind, "delivery_timeline"),
          eq(mediaCandidates.targetId, payload.timelineId),
          eq(mediaCandidates.mediaKind, "video_composite"),
          eq(mediaCandidates.state, "succeeded"),
        ),
      )
      .orderBy(desc(mediaCandidates.createdAt), desc(mediaCandidates.id))
      .get();
    if (completed?.filePath) {
      const result = completeDeliveryTimeline(
        db,
        context,
        payload.timelineId,
        task.id,
        completed.id,
      );
      if (!result.ok) throw new DeliveryTimelineWorkerError("timeline_complete_failed");
      return;
    }

    const candidates = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, task.projectId),
          inArray(
            mediaCandidates.id,
            workerRead.value.items.map((item) => item.selectedCompositeId),
          ),
        ),
      )
      .all();
    const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    const segments = workerRead.value.items.map((item) => {
      const candidate = candidatesById.get(item.selectedCompositeId);
      if (!candidate?.filePath || candidate.state !== "succeeded") {
        throw new DeliveryTimelineWorkerError("timeline_segment_unavailable");
      }
      return { path: candidate.filePath, kind: "cg" as const };
    });

    for (const item of workerRead.value.items) {
      if (item.gateRunIds.length === 0) {
        throw new DeliveryTimelineWorkerError("timeline_gate_evidence_missing");
      }
      const gates = db
        .select()
        .from(deliveryGateRuns)
        .where(
          and(
            eq(deliveryGateRuns.projectId, task.projectId),
            inArray(deliveryGateRuns.id, item.gateRunIds),
          ),
        )
        .all();
      if (gates.length !== item.gateRunIds.length) {
        throw new DeliveryTimelineWorkerError("timeline_gate_evidence_missing");
      }
      for (const gate of gates) {
        try {
          const assertion = assertProjectDeliveryGate(db, context, {
            target: "delivery_asset",
            candidateKind: gate.candidateKind,
            candidateId: gate.candidateId,
            policyVersion: gate.policyVersion,
            sourceFingerprint: gate.sourceFingerprint,
            workflowTargetObjectIds: [item.videoTrackId],
          });
          if (!assertion.allowed) {
            throw new DeliveryTimelineWorkerError(
              deliveryTimelineGateFailureCode(assertion.reasons),
            );
          }
        } catch (error) {
          if (error instanceof DeliveryGateAssertionError) {
            throw new DeliveryTimelineWorkerError(
              deliveryTimelineGateFailureCode(error.evaluation.reasons),
            );
          }
          throw error;
        }
      }
    }

    const temporaryOutputPath = `${payload.outputPath}.${task.id}.tmp`;
    await runFfmpeg(buildCompositeFfmpegArgs({ segments, outputPath: temporaryOutputPath }), {});
    if (signal.aborted) throw new DeliveryTimelineWorkerError("timeline_cancelled");
    await rename(temporaryOutputPath, payload.outputPath);
    if (signal.aborted) throw new DeliveryTimelineWorkerError("timeline_cancelled");

    const candidate = {
      id: newId("dtc"),
      projectId: task.projectId,
      targetKind: "delivery_timeline",
      targetId: payload.timelineId,
      mediaKind: "video_composite",
      filePath: payload.outputPath,
      state: "succeeded",
      errorReason: null,
      prompt: null,
      model: null,
      selected: false,
      selectedAt: null,
      createdAt: now(),
    };
    db.transaction((tx) => {
      tx.insert(mediaCandidates).values(candidate).run();
      const result = completeDeliveryTimeline(
        tx,
        context,
        payload.timelineId,
        task.id,
        candidate.id,
      );
      if (!result.ok) throw new DeliveryTimelineWorkerError("timeline_complete_failed");
    });
  } catch (error) {
    if (signal.aborted || deliveryTimelineFailureCode(error) === "timeline_cancelled") {
      const cancelled = cancelDeliveryTimeline(db, context, payload.timelineId);
      if (!cancelled.ok) throw new DeliveryTimelineWorkerError("timeline_cancel_failed");
      throw new DeliveryTimelineWorkerError("timeline_cancelled");
    }
    const failed = failDeliveryTimeline(
      db,
      context,
      payload.timelineId,
      task.id,
      deliveryTimelineFailureCode(error),
    );
    if (!failed.ok) throw new DeliveryTimelineWorkerError("timeline_fail_transition_failed");
    throw error;
  }
}

async function runVideoComposite(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new Error("composite_cancelled");
  const timelinePayload = DeliveryTimelineCompositeTaskPayloadSchema.safeParse(task.payload);
  if (timelinePayload.success) {
    return runDeliveryTimelineComposite(db, task, signal, timelinePayload.data);
  }
  const payload = CompositeTaskPayloadSchema.parse(task.payload);
  await runFfmpeg(
    buildCompositeFfmpegArgs({
      segments: payload.segments,
      overlays: payload.overlays,
      outputPath: payload.outputPath,
      transitionPreset: payload.transitionPreset,
    }),
    {},
  );
  if (payload.candidateId) {
    db.update(mediaCandidates)
      .set({ filePath: payload.outputPath, state: "succeeded", errorReason: null })
      .where(
        and(
          eq(mediaCandidates.id, payload.candidateId),
          eq(mediaCandidates.projectId, task.projectId),
        ),
      )
      .run();
  } else if (task.relatedObject?.kind === "video_track") {
    const relatedObject = task.relatedObject;
    db.transaction((tx) => {
      tx.insert(mediaCandidates)
        .values({
          id: newId("cmp"),
          projectId: task.projectId,
          targetKind: "video_track",
          targetId: relatedObject.id,
          mediaKind: "video_composite",
          filePath: payload.outputPath,
          state: "succeeded",
          createdAt: now(),
        })
        .run();
    });
  }
}

const DeliveryGatePayloadSchema = z.object({
  checks: z.array(
    z.object({
      id: z.enum(DELIVERY_GATE_CHECK_IDS),
      status: z.enum(["pass", "fail", "uncertain"]),
      evidenceFrames: z.array(z.number().int().nonnegative()).default([]),
      failureClass: z.enum(DELIVERY_GATE_FAILURE_CLASSES).optional(),
      shotIndex: z.number().int().nonnegative().optional(),
      generationSummary: z
        .object({
          workflowVersion: z.string().min(1).optional(),
          referenceCount: z.number().int().nonnegative(),
          styleFragmentPresent: z.boolean(),
        })
        .optional(),
    }),
  ),
  promoPurpose: z.enum(["ua_creative", "social_short", "official_trailer"]).optional(),
  gameplayProofProvenance: z.enum(["imported", "synthesized"]).optional(),
  syntheticGameplayImpersonation: z.boolean().optional(),
  candidateId: z.string().min(1).optional(),
});

async function runDeliveryGateCheck(db: MarkArtLandDb, task: TaskRow): Promise<void> {
  const payload = DeliveryGatePayloadSchema.parse(task.payload);
  const result = evaluateDeliveryGate(payload);
  if (payload.candidateId) {
    db.update(mediaCandidates)
      .set({
        state: result.gate === "pass" ? "succeeded" : "reviewing",
        // Keep the passing gate result as durable evidence so export cannot
        // mistake a freshly composed but not-yet-gated candidate for a pass.
        errorReason: JSON.stringify(result),
      })
      .where(
        and(
          eq(mediaCandidates.id, payload.candidateId),
          eq(mediaCandidates.projectId, task.projectId),
        ),
      )
      .run();
  }
  if (result.gate === "fail") throw new Error(result.reason ?? "delivery_gate_failed");
}

const ExportAiDisclosureSchema = z.object({
  generationModel: z.string().trim().min(1),
  generatedRatio: z.number().finite().min(0).max(1),
  humanIntervention: z.array(z.string().trim().min(1)).min(1),
});

const ExportTaskPayloadSchema = z.object({
  candidateId: z.string().trim().min(1),
  outputDirectory: z.string().trim().min(1),
  filenameTemplate: z.string().trim().min(1).max(200).optional(),
  sequence: z.number().int().nonnegative(),
  narrativeStyle: z.string().trim().min(1),
  durationSec: z.number().finite().positive(),
  aspect: z.enum(["16:9", "9:16"]),
  locale: z.enum(["zh", "en"]),
  aiDisclosure: ExportAiDisclosureSchema.optional(),
});

class ExportWorkerError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "ExportWorkerError";
  }
}

function deliveryGatePassed(errorReason: string | null): boolean {
  if (!errorReason) return false;
  try {
    const parsed: unknown = JSON.parse(errorReason);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "gate" in parsed &&
      (parsed as { gate?: unknown }).gate === "pass"
    );
  } catch {
    return false;
  }
}

export interface ExportWorkerOptions {
  runCommand?: FfmpegCommandRunner;
}

/**
 * Export one selected, composed, gated candidate through the existing task
 * worker path. The optional command runner is a deterministic test seam; the
 * production registration uses the system ffmpeg/ffprobe binaries.
 */
export async function runExport(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  options: ExportWorkerOptions = {},
): Promise<void> {
  if (signal.aborted) throw new ExportWorkerError("export_cancelled");

  let payload: z.infer<typeof ExportTaskPayloadSchema>;
  try {
    payload = ExportTaskPayloadSchema.parse(task.payload);
  } catch {
    throw new ExportWorkerError("export_payload_invalid");
  }

  const projectRow = db
    .select({ name: projects.name, promoPurpose: projects.promoPurpose })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .get();
  if (!projectRow) throw new ExportWorkerError("export_project_not_found");
  const promoPurpose = z
    .enum(["ua_creative", "social_short", "official_trailer"])
    .safeParse(projectRow.promoPurpose);
  if (!promoPurpose.success) throw new ExportWorkerError("export_promo_purpose_invalid");

  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, payload.candidateId),
        eq(mediaCandidates.projectId, task.projectId),
      ),
    )
    .get();
  if (!candidate) throw new ExportWorkerError("export_candidate_not_found");
  if (candidate.targetKind !== "video_track" || candidate.mediaKind !== "video_composite") {
    throw new ExportWorkerError("export_candidate_not_selected");
  }
  if (!deliveryGatePassed(candidate.errorReason)) {
    throw new ExportWorkerError("export_delivery_gate_failed");
  }
  const selectedTrack = db
    .select({ selectedCandidateId: videoTracks.selectedCandidateId })
    .from(videoTracks)
    .where(and(eq(videoTracks.id, candidate.targetId), eq(videoTracks.projectId, task.projectId)))
    .get();
  const isSelected = candidate.selected || Boolean(selectedTrack?.selectedCandidateId);
  if (!isSelected || candidate.state !== "succeeded" || !candidate.filePath) {
    throw new ExportWorkerError("export_candidate_not_selected");
  }

  const aiDisclosure = payload.aiDisclosure
    ? ExportAiDisclosureSchema.safeParse(payload.aiDisclosure)
    : null;
  if (promoPurpose.data !== "ua_creative" && (!aiDisclosure || !aiDisclosure.success)) {
    throw new ExportWorkerError("export_ai_disclosure_required");
  }
  const disclosure = aiDisclosure?.success ? aiDisclosure.data : undefined;
  const fileName = buildPromoExportFileName({
    gameName: projectRow.name,
    sequence: payload.sequence,
    narrativeStyle: payload.narrativeStyle,
    durationSec: payload.durationSec,
    aspect: payload.aspect,
    locale: payload.locale,
    template: payload.filenameTemplate,
  });
  const outputPath = join(payload.outputDirectory, fileName);
  const mediaMetadata = {
    aiGenerated: promoPurpose.data !== "ua_creative" || disclosure !== undefined,
    promoPurpose: promoPurpose.data,
  };
  const ffmpegArgs = [
    "-y",
    "-i",
    candidate.filePath,
    "-map_metadata",
    "-1",
    "-metadata",
    `ai_generated=${mediaMetadata.aiGenerated}`,
    "-metadata",
    `promo_purpose=${mediaMetadata.promoPurpose}`,
    ...(disclosure
      ? [
          "-metadata",
          `ai_disclosure_model=${disclosure.generationModel}`,
          "-metadata",
          `ai_disclosure_generated_ratio=${disclosure.generatedRatio}`,
          "-metadata",
          `ai_disclosure_human_intervention=${disclosure.humanIntervention.join(";")}`,
        ]
      : []),
    "-c",
    "copy",
    outputPath,
  ];

  if (signal.aborted) throw new ExportWorkerError("export_cancelled");
  await runFfmpeg(ffmpegArgs, { runCommand: options.runCommand });
  if (signal.aborted) throw new ExportWorkerError("export_cancelled");

  const exportResult = {
    candidateId: candidate.id,
    fileName,
    outputPath,
    mediaMetadata,
    ...(disclosure ? { aiDisclosure: disclosure } : {}),
  };
  db.update(tasks)
    .set({ payload: { ...task.payload, exportResult } })
    .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
    .run();
}

/* ── live streaming of long-text generation ───────────────────────────── */

/**
 * Stream handlers that mirror an LLM text call into the generation registry:
 * every delta extends the live text buffer, and (when an `itemStreamer` is
 * supplied) each top-level array object that becomes complete is pushed as a
 * validated structured item for incremental row reveal. Callers own
 * `begin`/`finish`/`fail` so multi-pass workers (e.g. length rework) can reset.
 */
function generationHandlers(
  registry: GenerationStreamRegistry,
  projectId: string,
  key: string,
  itemStreamer?: { feed: (delta: string) => unknown[] },
): LlmStreamHandlers {
  return {
    onTextDelta(delta: string) {
      registry.appendText(projectId, key, delta);
      if (itemStreamer) {
        for (const item of itemStreamer.feed(delta)) registry.pushItem(projectId, key, item);
      }
    },
  };
}

/**
 * Stream when the client supports it, else fall back to a blocking call (the
 * scripted fakes in tests don't implement `stream`). Either way the same
 * {@link LlmResponse} comes back, so the worker's parse/validate path is
 * identical; only the live deltas differ.
 */
function streamGeneration(
  llm: LlmClient,
  input: LlmCallInput,
  handlers: LlmStreamHandlers,
): Promise<LlmResponse> {
  return llm.stream ? llm.stream(input, handlers) : llm.call(input);
}

/* ── chapter event extraction (text LLM) ──────────────────────────────── */

const EXTRACTION_SYSTEM = `You are a story analyst for comic-drama adaptation. You extract structured, adaptation-ready events from novel chapters.

Rules:
- Split the chapter into 3-12 narrative events, in story order.
- Base everything strictly on the chapter text. Never invent characters, plot, or dialogue.
- Score honestly on 0-10 scales; estimatedDurationSec is the screen time a faithful adaptation of the event would need (typically 10-120 seconds).
- Respond with ONLY a JSON array, no prose, no markdown fences. Each element:
{
  "characters": string[],          // characters appearing in the event
  "coreEvent": string,             // one-sentence core event description
  "sourceStart": number,           // inclusive character offset in the chapter text
  "sourceEnd": number,             // exclusive character offset in the chapter text
  "mainPlotRelevance": number,     // 0-10, tie-in to the main plot line
  "informationDensity": number,    // 0-10, plot/character/suspense info density
  "estimatedDurationSec": number,  // integer seconds of screen time
  "emotionalIntensity": number,    // 0-10
  "adaptationValue": number,       // 0-10, keep/merge/drop signal
  "notes": string                  // adaptation hints, may be empty
}`;

async function runChapterEventExtraction(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const chapterId = task.relatedObject?.id;
  if (!chapterId) throw new Error("Task has no related chapter");
  const chapter = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, task.projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) throw new Error(`Chapter not found: ${chapterId}`);

  updateChapter(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    chapterId,
    { eventState: "generating" },
  );

  const streamKey = generationStreamKey.events(chapterId);
  generationStream.begin(task.projectId, streamKey);
  try {
    const model = task.model ?? defaultTextModelName(db, task.projectId);
    const llm = buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
    const response = await streamGeneration(
      llm,
      {
        system: EXTRACTION_SYSTEM,
        messages: [
          {
            role: "user",
            content: `Chapter ${chapter.index + 1}: ${chapter.title}\n\n${chapter.content}`,
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_generation",
        abortSignal: signal,
      },
      generationHandlers(
        generationStream,
        task.projectId,
        streamKey,
        createJsonArrayStreamer(ChapterEventSchema),
      ),
    );

    let events: Array<Record<string, unknown>>;
    try {
      events = parseJsonArrayWithSchema(
        response.text,
        ChapterEventSchema.array(),
        "chapter events",
      );
    } catch (err) {
      const repaired = await llm.call({
        system: EXTRACTION_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              "The previous response was not valid chapter-events JSON.",
              `Error: ${err instanceof Error ? err.message : String(err)}`,
              "Return ONLY a valid JSON array matching the requested schema.",
              "Previous response:",
              repairResponseExcerpt(response.text),
            ].join("\n\n"),
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_repair",
        abortSignal: signal,
      });
      events = parseJsonArrayWithSchema(
        repaired.text,
        ChapterEventSchema.array(),
        "chapter events",
      );
    }
    if (events.length === 0) throw new Error("Model returned no extractable events");

    // Replace, don't append — retries and re-runs must not duplicate events.
    replaceChapterEvents(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      { chapterId },
      events.map((event) => ({
        characters: toStringArray(event.characters),
        coreEvent: String(event.coreEvent ?? ""),
        mainPlotRelevance: clampScore(event.mainPlotRelevance),
        informationDensity: clampScore(event.informationDensity),
        estimatedDurationSec: Math.max(0, Math.round(Number(event.estimatedDurationSec) || 0)),
        emotionalIntensity: clampScore(event.emotionalIntensity),
        adaptationValue: clampScore(event.adaptationValue),
        notes: String(event.notes ?? ""),
        ...sourceAnchorForEvent(chapter.content, event),
      })),
    );

    updateChapter(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      chapterId,
      { eventState: "succeeded", eventError: null },
    );
    generationStream.finish(task.projectId, streamKey);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    updateChapter(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      chapterId,
      { eventState: "failed", eventError: reason },
    );
    generationStream.fail(task.projectId, streamKey, reason);
    throw err; // task center owns retry/failed bookkeeping
  }
}

function sourceAnchorForEvent(
  content: string,
  event: Record<string, unknown>,
): {
  sourceStart: number | null;
  sourceEnd: number | null;
  sourceQuote: string;
} {
  const sourceStart = event.sourceStart;
  const sourceEnd = event.sourceEnd;
  const valid =
    typeof sourceStart === "number" &&
    Number.isInteger(sourceStart) &&
    sourceStart >= 0 &&
    typeof sourceEnd === "number" &&
    Number.isInteger(sourceEnd) &&
    sourceEnd > sourceStart &&
    sourceEnd <= content.length;
  if (!valid) return { sourceStart: null, sourceEnd: null, sourceQuote: "" };
  return {
    sourceStart,
    sourceEnd,
    sourceQuote: content.slice(sourceStart, sourceEnd),
  };
}

/* ── novel authoring: story bible (text LLM) ──────────────────────────── */

const BIBLE_FALLBACK_SYSTEM = `你是资深小说总策划。根据用户的创意与参数，产出一份完整的"故事设定圣经"。
仅输出一个 JSON 对象，不要任何解释或 markdown 代码块。字段：
{
  "genre": string,            // 类型/题材
  "premise": string,          // 一句话核心设定
  "theme": string,            // 主题立意
  "world": string,            // 世界观概览
  "lore": string,             // 历史/背景设定
  "powerSystem": string,      // 力量/规则体系（无则填"无"）
  "factions": string[],       // 主要势力
  "characters": [ { "name": string, "role": string, "bio": string, "arc": string } ],
  "conflict": string,         // 核心冲突
  "mainPlot": string,         // 主线剧情走向
  "characterArcs": string[],  // 关键人物弧光
  "synopsis": string,         // 整体故事梗概
  "styleNotes": string        // 文风/叙事基调
}
要求：内部自洽、可支撑用户给定的章节数；人物动机清晰、冲突可持续推进。
禁止输出思考过程、草稿、自检、计划或 <think> 内容；JSON 对象结束后立即停止。`;

async function runStoryBibleGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const novelId = task.relatedObject?.id;
  if (!novelId) throw new Error("Task has no related novel");
  const novel = db
    .select()
    .from(novels)
    .where(and(eq(novels.projectId, task.projectId), eq(novels.id, novelId)))
    .get();
  if (!novel) throw new Error(`Novel not found: ${novelId}`);

  upsertBible(db, novel.projectId, novelId, { state: "generating" });

  const streamKey = generationStreamKey.bible(novelId);
  generationStream.begin(task.projectId, streamKey);
  try {
    const model = task.model ?? defaultTextModelName(db, task.projectId);
    const llm = buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
    const system = composeSystem(
      "novel-story-bible",
      BIBLE_FALLBACK_SYSTEM,
      novelPromptStyleIds(db, novel.projectId, novel.styleId),
    );
    const setup = (novel.setup ?? {}) as Record<string, unknown>;
    const targetChapters = Number(setup.targetChapters) || 12;
    const maxOutputTokens = storyBibleOutputTokenBudget(targetChapters);
    // Authored novels seed from the idea; imported (or idea-less) novels seed
    // by reverse-engineering the bible from the existing manuscript.
    const source = novel.idea.trim()
      ? `创意：${novel.idea}`
      : `（基于已有书稿反推设定）现有正文节选：\n${sampleChapters(db, task.projectId, novelId)}`;
    const response = await streamGeneration(
      llm,
      {
        system,
        messages: [
          {
            role: "user",
            content: `${source}\n\n参数：${JSON.stringify({
              targetChapters: setup.targetChapters,
              chapterTargetWords: setup.chapterTargetWords,
              ...projectNovelParameters(db, novel.projectId),
              tone: setup.tone,
              extra: setup.extra,
            })}\n\n请产出故事设定圣经 JSON。`,
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_generation",
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        abortSignal: signal,
      },
      generationHandlers(generationStream, task.projectId, streamKey),
    );

    let structured: Record<string, unknown>;
    try {
      structured = parseJsonObjectWithSchema(response.text, StoryBibleSchema, "story bible");
    } catch (err) {
      const repaired = await llm.call({
        system,
        messages: [
          {
            role: "user",
            content: [
              "上一版故事设定圣经不是合法 JSON 或字段不完整。",
              `错误：${err instanceof Error ? err.message : String(err)}`,
              "请只返回符合原 schema 的合法 JSON 对象，不要解释、不要 markdown。",
              "上一版输出：",
              repairResponseExcerpt(response.text),
            ].join("\n\n"),
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_repair",
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        abortSignal: signal,
      });
      structured = parseJsonObjectWithSchema(repaired.text, StoryBibleSchema, "story bible");
    }
    if (Object.keys(structured).length === 0) {
      throw new Error("Model returned no story bible");
    }
    upsertBible(db, novel.projectId, novelId, {
      structured: structured as unknown as Record<string, unknown>,
      content: bibleToMarkdown(structured as unknown as Record<string, unknown>),
      state: "succeeded",
      errorReason: null,
    });
    updateNovel(
      db,
      { projectId: novel.projectId, actor: "worker", source: "task", operationId: newId("op") },
      novelId,
      { status: "bible" },
    );
    generationStream.finish(task.projectId, streamKey);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    upsertBible(db, novel.projectId, novelId, { state: "failed", errorReason: reason });
    generationStream.fail(task.projectId, streamKey, reason);
    throw err;
  }
}

/* ── novel authoring: chapter outline (text LLM) ──────────────────────── */

const OUTLINE_FALLBACK_SYSTEM = `你是小说分章大纲设计师。基于"故事设定圣经"，把主线拆解为指定数量的章节。
仅输出一个 JSON 数组，不要解释或代码块。每个元素：
{ "title": string, "outline": string }   // outline 是该章要写到的关键情节/节拍，2-5 句
要求：章节之间因果连贯、节奏有起伏；伏笔的埋设与回收分布合理；最后一章收束主线。
禁止输出思考过程、草稿、自检、计划或 <think> 内容；JSON 数组结束后立即停止。`;

async function runChapterOutlineGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const novelId = task.relatedObject?.id;
  if (!novelId) throw new Error("Task has no related novel");
  const novel = db
    .select()
    .from(novels)
    .where(and(eq(novels.projectId, task.projectId), eq(novels.id, novelId)))
    .get();
  if (!novel) throw new Error(`Novel not found: ${novelId}`);
  const bible = db
    .select()
    .from(storyBible)
    .where(and(eq(storyBible.projectId, task.projectId), eq(storyBible.novelId, novelId)))
    .get();
  if (!bible) throw new Error("Generate the story bible before the chapter outline");

  const existing = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, task.projectId), eq(chapters.novelId, novelId)))
    .all();
  const append = !!task.payload?.append;
  const setup = (novel.setup ?? {}) as Record<string, unknown>;

  if (!append) {
    // Fresh outline only runs when nothing has been written yet; it replaces
    // empty/idle outline rows but never touches chapters that carry text
    // (so an imported manuscript is safe).
    if (existing.some((c) => c.writeState === "succeeded" || c.writeState === "generating")) {
      throw new Error(
        "Some chapters are already written — use Extend to add more, or clear them first",
      );
    }
  }

  const requested = Number(task.payload?.count) || Number(setup.targetChapters) || 12;
  const target = Math.max(1, Math.min(200, requested));
  const baseIndex = append ? existing.reduce((max, c) => Math.max(max, c.index + 1), 0) : 0;

  const model = task.model ?? defaultTextModelName(db, task.projectId);
  const llm = buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
  const system = composeSystem(
    "novel-chapter-outline",
    OUTLINE_FALLBACK_SYSTEM,
    novelPromptStyleIds(db, novel.projectId, novel.styleId),
  );
  const maxOutputTokens = chapterOutlineOutputTokenBudget(target);
  const continuation = append
    ? `\n\n已写到的章节（请在其之后继续，不要重复）：\n${chapterContextSoFar(db, task.projectId, novelId)}\n\n请从第 ${
        baseIndex + 1
      } 章开始，新增 ${target} 章的大纲。`
    : `\n\n目标章节数：${target}，每章约 ${setup.chapterTargetWords || 2000} 字。`;
  const streamKey = generationStreamKey.outline(novelId);
  generationStream.begin(task.projectId, streamKey);
  try {
    const response = await streamGeneration(
      llm,
      {
        system,
        messages: [
          {
            role: "user",
            content: `故事设定圣经：\n${JSON.stringify(bible.structured)}${continuation}\n\n请产出分章大纲 JSON 数组。`,
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_generation",
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        abortSignal: signal,
      },
      generationHandlers(
        generationStream,
        task.projectId,
        streamKey,
        createJsonArrayStreamer(ChapterOutlineItemSchema),
      ),
    );

    let outlines: ReturnType<typeof ChapterOutlineSchema.parse>;
    try {
      outlines = parseJsonArrayWithSchema(response.text, ChapterOutlineSchema, "chapter outline");
    } catch (err) {
      const repaired = await llm.call({
        system,
        messages: [
          {
            role: "user",
            content: [
              "上一版分章大纲不是合法 JSON 数组或字段不完整。",
              `错误：${err instanceof Error ? err.message : String(err)}`,
              "请只返回符合原 schema 的合法 JSON 数组，不要解释、不要 markdown。",
              "上一版输出：",
              repairResponseExcerpt(response.text),
            ].join("\n\n"),
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_repair",
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        abortSignal: signal,
      });
      outlines = parseJsonArrayWithSchema(repaired.text, ChapterOutlineSchema, "chapter outline");
    }
    if (outlines.length === 0) throw new Error("Model returned no chapter outline");

    if (!append) {
      // Replace empty outline rows only — keep any chapter that has real text.
      deleteReplaceableChapters(
        db,
        { projectId: novel.projectId, actor: "worker", source: "task", operationId: newId("op") },
        novelId,
      );
    }
    appendChapters(
      db,
      { projectId: novel.projectId, actor: "worker", source: "task", operationId: newId("op") },
      novelId,
      outlines.map((row, i) => {
        const index = baseIndex + i;
        return {
          id: newId("chp"),
          novelId,
          index,
          title: String(row.title ?? `第${index + 1}章`),
          content: "",
          outline: String(row.outline ?? ""),
          wordCount: 0,
          writeState: "idle",
        };
      }),
    );
    // Appending to a finished novel reopens it; a fresh outline marks it outlined.
    updateNovel(
      db,
      { projectId: novel.projectId, actor: "worker", source: "task", operationId: newId("op") },
      novelId,
      { status: append && novel.status === "done" ? "writing" : "outlined" },
    );
    generationStream.finish(task.projectId, streamKey);
  } catch (err) {
    generationStream.fail(
      task.projectId,
      streamKey,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

/* ── novel authoring: chapter writing + memory (text LLM) ─────────────── */

const WRITER_FALLBACK_SYSTEM = `你是专业小说写手。依据"故事设定圣经"、本章大纲、以及"前情记忆"，写出本章正文。
要求：
- 严格遵守设定圣经与关键事实记忆，不得与既有设定/已发生情节矛盾。
- 推进本章大纲指定的情节；自然衔接上一章结尾的语感。
- 只输出本章正文（可含分段），不要标题、不要旁白说明、不要 JSON。
- 禁止输出思考过程、草稿、自检、计划或 <think> 内容；不要继续写下一章，完成本章最后一段后立即停止。`;

const MEMORY_DELTA_SYSTEM = `你是小说连续性记录员。读完本章正文后，输出一个 JSON 对象（不要解释/代码块）记录其对全书记忆的更新：
{
  "summary": string,             // 本章一段话梗概
  "characters": { "名字": "最新状态" },
  "openThreads": string[],       // 本章新引入、尚未解决的悬念/线索
  "resolvedThreads": string[],   // 本章解决掉的旧悬念（须与已知悬念措辞一致）
  "foreshadow": string[],        // 本章新埋下的铺垫
  "paidOff": string[],           // 本章兑现的旧铺垫
  "timeline": string[],          // 新的时间线锚点
  "canon": string[]              // 本章确立、后文须遵守的新设定
}
没有的字段给空数组/空对象。`;

async function runChapterWriting(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const chapterId = task.relatedObject?.id;
  if (!chapterId) throw new Error("Task has no related chapter");
  const chapter = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, task.projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) throw new Error(`Chapter not found: ${chapterId}`);
  const novel = db
    .select()
    .from(novels)
    .where(and(eq(novels.projectId, task.projectId), eq(novels.id, chapter.novelId)))
    .get();
  if (!novel) throw new Error("Novel not found for chapter");
  const bible = db
    .select()
    .from(storyBible)
    .where(and(eq(storyBible.projectId, task.projectId), eq(storyBible.novelId, chapter.novelId)))
    .get();

  updateChapter(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    chapterId,
    { writeState: "generating" },
  );

  try {
    const model = task.model ?? defaultTextModelName(db, task.projectId);
    const llm = buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
    const memory = loadMemory(db, chapter.novelId);
    const setup = (novel.setup ?? {}) as Record<string, unknown>;
    const targetWords = Number(setup.chapterTargetWords) || 2000;
    const instruction = String(task.payload?.instruction ?? "").trim();
    // Memory only advances on forward progress. Reworking/rewriting an already
    // captured chapter replaces its text but must NOT re-append to the synopsis
    // (which would duplicate it) — so we skip the memory pass in that case.
    const isForward = chapter.index > memory.lastChapterIndex;

    // Stable layer (bible) is sent every chapter — provider prompt cache absorbs
    // the cost; the running-memory layer is what keeps continuity bounded.
    const bibleBlock = bible
      ? `## 故事设定圣经（全程不可违背）\n${JSON.stringify(bible.structured)}`
      : "";
    const memoryBlock = formatMemoryForPrompt(memory);
    // When reworking, anchor the model to the previous version + the user's note.
    const reworkBlock =
      instruction && chapter.content
        ? `## 返工要求（按此修改本章）\n${instruction}\n\n## 本章上一版本正文\n${chapter.content}`
        : instruction
          ? `## 返工要求\n${instruction}`
          : "";
    const writerSystem = composeSystem(
      "novel-chapter-writing",
      WRITER_FALLBACK_SYSTEM,
      novelPromptStyleIds(db, novel.projectId, novel.styleId),
    );
    const maxOutputTokens = chapterOutputTokenBudget(targetWords);
    const chapterPrompt = [
      bibleBlock,
      memoryBlock,
      `## 本章任务\n第${chapter.index + 1}章《${chapter.title}》\n大纲：${chapter.outline}`,
      reworkBlock,
      buildChapterLengthInstruction(targetWords),
    ]
      .filter(Boolean)
      .join("\n\n");
    const streamKey = generationStreamKey.chapter(chapterId);
    generationStream.begin(task.projectId, streamKey);
    const writeResp = await streamGeneration(
      llm,
      {
        system: writerSystem,
        messages: [
          {
            role: "user",
            content: chapterPrompt,
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "worker_text",
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        abortSignal: signal,
      },
      generationHandlers(generationStream, task.projectId, streamKey),
    );
    let content = writeResp.text.trim();
    if (content && isChapterLengthOutsideTarget(content, targetWords)) {
      // Length rework re-streams from scratch, so reset the live buffer first.
      generationStream.begin(task.projectId, streamKey);
      const rewriteResp = await streamGeneration(
        llm,
        {
          system: writerSystem,
          messages: [
            {
              role: "user",
              content: [
                chapterPrompt,
                `## 长度返修\n${buildChapterRewriteInstruction(content, targetWords)}`,
                `## 上一版正文样本\n${chapterRewriteSourceExcerpt(content, targetWords)}`,
              ].join("\n\n"),
            },
          ],
          tools: [],
          model: model ?? undefined,
          purpose: "worker_text",
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          abortSignal: signal,
        },
        generationHandlers(generationStream, task.projectId, streamKey),
      );
      content = rewriteResp.text.trim();
    }
    if (!content) throw new Error("Model returned empty chapter content");
    // Structured memory delta — only for a forward (new) chapter.
    let summary = chapter.summary;
    if (isForward) {
      const memoryMaxOutputTokens = memoryDeltaOutputTokenBudget();
      const deltaResp = await llm.call({
        system: MEMORY_DELTA_SYSTEM,
        messages: [
          {
            role: "user",
            content: `已知未解决悬念：${JSON.stringify(memory.keyFacts.openThreads)}\n已知未兑现铺垫：${JSON.stringify(
              memory.keyFacts.foreshadow,
            )}\n\n本章正文：\n${content}`,
          },
        ],
        tools: [],
        model: model ?? undefined,
        purpose: "structured_generation",
        ...(memoryMaxOutputTokens ? { maxOutputTokens: memoryMaxOutputTokens } : {}),
        abortSignal: signal,
      });
      const delta = parseMemoryDelta(deltaResp.text);
      summary = delta.summary ?? "";

      let next = reduceMemory(memory, {
        index: chapter.index,
        title: chapter.title,
        content,
        delta,
      });
      // Compress the synopsis when it outgrows the budget (Insert-then-Compress).
      if (synopsisNeedsCompression(next.rollingSynopsis)) {
        next = {
          ...next,
          rollingSynopsis: await compressSynopsis(llm, model, next.rollingSynopsis, signal),
        };
      }
      saveMemory(db, task.projectId, chapter.novelId, next);
    }

    updateChapter(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      chapterId,
      {
        content,
        wordCount: content.length,
        summary,
        writeState: "succeeded",
        writeError: null,
      },
    );

    // Mark the novel done once every chapter is written, else "writing".
    const remaining = db
      .select({ id: chapters.id })
      .from(chapters)
      .where(
        and(
          eq(chapters.novelId, chapter.novelId),
          inArray(chapters.writeState, ["idle", "failed", "generating"]),
        ),
      )
      .all();
    updateNovel(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      chapter.novelId,
      { status: remaining.length === 0 ? "done" : "writing" },
    );

    // Settle only after the chapter and derived memory state are durable, so
    // a later persistence failure is still observable as a stream error.
    generationStream.finish(task.projectId, streamKey);

    // "Write all": chain the next idle chapter so each sees the prior memory.
    if (task.payload?.chain) {
      const nextChapter = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.novelId, chapter.novelId), eq(chapters.writeState, "idle")))
        .orderBy(asc(chapters.index))
        .get();
      if (nextChapter) {
        assertTaskEntrypoint("chapter_writing", "worker_internal");
        taskCenter.createOrReuseActive({
          projectId: task.projectId,
          type: "chapter_writing",
          relatedObject: { kind: "chapter", id: nextChapter.id },
          model: defaultModelRefForKind(db, task.projectId, "text"),
          description: `Write chapter ${nextChapter.index + 1}: ${nextChapter.title}`,
          payload: {
            desc: {
              key: "chapter_writing",
              params: { index: nextChapter.index + 1, title: nextChapter.title },
            },
            chain: true,
            novelId: chapter.novelId,
          },
        });
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    updateChapter(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      chapterId,
      { writeState: "failed", writeError: reason },
    );
    generationStream.fail(task.projectId, generationStreamKey.chapter(chapterId), reason);
    throw err;
  }
}

async function compressSynopsis(
  llm: ReturnType<typeof buildRecordingLlmClient>,
  model: string | undefined,
  synopsis: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const resp = await llm.call({
      system:
        "你是小说梗概压缩器。把以下逐章梗概压缩为更精炼、保留所有关键因果与伏笔的连续梗概，只输出压缩后的梗概文本。",
      messages: [{ role: "user", content: synopsis }],
      tools: [],
      model: model ?? undefined,
      purpose: "compression",
      abortSignal: signal,
    });
    const text = resp.text.trim();
    return text || synopsis;
  } catch {
    // Compression is best-effort; never fail a written chapter over it.
    return synopsis;
  }
}

/* ── novel authoring helpers ──────────────────────────────────────────── */

/** Skill instructions + optional genre/style packs, falling back to inline text. */
function composeSystem(skillName: string, fallback: string, styleIds: string | string[]): string {
  let base = fallback;
  try {
    const skill = skillSource().find(skillName);
    if (skill?.instructions) base = skill.instructions;
  } catch {
    /* skill source unavailable — keep fallback */
  }
  for (const styleId of Array.isArray(styleIds) ? styleIds : [styleIds]) {
    if (!styleId) continue;
    try {
      const pack = skillSource().find(styleId);
      if (pack?.instructions) base = `${base}\n\n## 题材/文风风格包\n${pack.instructions}`;
    } catch {
      /* ignore missing style pack */
    }
  }
  return base;
}

function novelPromptStyleIds(
  db: MarkArtLandDb,
  projectId: string,
  legacyNovelStyleId = "",
): string[] {
  const project = db
    .select({ genre: projects.genre })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return novelNarrativePromptStyleIds(project?.genre, legacyNovelStyleId);
}

function projectNovelParameters(db: MarkArtLandDb, projectId: string): Record<string, string> {
  const project = db
    .select({
      projectName: projects.name,
      projectIntro: projects.intro,
      projectGenre: projects.genre,
      projectArtStyle: projects.artStyle,
      directorStyleId: projects.directorStyleId,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return project
    ? {
        projectName: project.projectName,
        projectIntro: project.projectIntro,
        projectGenre: project.projectGenre,
        projectArtStyle: project.projectArtStyle,
        directorStyleId: project.directorStyleId ?? "",
      }
    : {};
}

function upsertBible(
  db: MarkArtLandDb,
  projectId: string,
  novelId: string,
  patch: Partial<typeof storyBible.$inferInsert>,
): void {
  const result = upsertStoryBible(
    db,
    { projectId, actor: "worker", source: "task", operationId: newId("op") },
    { novelId, ...patch },
  );
  if (!result.ok) throw new Error(result.code);
}

/** A bounded sample of a novel's existing chapters, for reverse-engineering a
 * bible or for giving the outline worker continuity context. */
function sampleChapters(
  db: MarkArtLandDb,
  projectId: string,
  novelId: string,
  limitChars = 12_000,
): string {
  const rows = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.novelId, novelId)))
    .orderBy(asc(chapters.index))
    .all();
  const parts: string[] = [];
  let used = 0;
  for (const c of rows) {
    const body = (c.content || c.outline || c.summary || "").trim();
    if (!body) continue;
    const chunk = `第${c.index + 1}章 ${c.title}\n${body.slice(0, 2000)}`;
    if (used + chunk.length > limitChars) break;
    parts.push(chunk);
    used += chunk.length;
  }
  return parts.join("\n\n");
}

/** Compact "what has happened so far" context (title + outline/summary per
 * chapter) used when appending new chapter outlines to an existing novel. */
function chapterContextSoFar(db: MarkArtLandDb, projectId: string, novelId: string): string {
  const rows = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.novelId, novelId)))
    .orderBy(asc(chapters.index))
    .all();
  return rows
    .map((c) => `第${c.index + 1}章 ${c.title}：${(c.summary || c.outline || "").slice(0, 200)}`)
    .join("\n");
}

function loadMemory(db: MarkArtLandDb, novelId: string): NovelMemoryState {
  const row = db.select().from(novelMemory).where(eq(novelMemory.novelId, novelId)).get();
  if (!row) return emptyMemory();
  return {
    rollingSynopsis: row.rollingSynopsis,
    keyFacts: normalizeKeyFacts(row.keyFacts),
    lastChapterIndex: row.lastChapterIndex,
    tail: row.tail,
  };
}

function saveMemory(
  db: MarkArtLandDb,
  projectId: string,
  novelId: string,
  state: NovelMemoryState,
): void {
  const result = upsertNovelMemory(
    db,
    { projectId, actor: "worker", source: "task", operationId: newId("op") },
    {
      novelId,
      rollingSynopsis: state.rollingSynopsis,
      keyFacts: state.keyFacts as unknown as Record<string, unknown>,
      lastChapterIndex: state.lastChapterIndex,
      tail: state.tail,
    },
  );
  if (!result.ok) throw new Error(result.code);
}

function bibleToMarkdown(structured: Record<string, unknown>): string {
  const sections: [string, string][] = [
    ["类型", "genre"],
    ["核心设定", "premise"],
    ["主题", "theme"],
    ["世界观", "world"],
    ["背景设定", "lore"],
    ["力量体系", "powerSystem"],
    ["核心冲突", "conflict"],
    ["主线", "mainPlot"],
    ["整体梗概", "synopsis"],
    ["文风", "styleNotes"],
  ];
  const out: string[] = [];
  for (const [label, key] of sections) {
    const v = structured[key];
    if (typeof v === "string" && v.trim()) out.push(`## ${label}\n${v.trim()}`);
  }
  const factions = structured.factions;
  if (Array.isArray(factions) && factions.length) {
    out.push(`## 势力\n${factions.map((f) => `- ${String(f)}`).join("\n")}`);
  }
  const characters = structured.characters;
  if (Array.isArray(characters) && characters.length) {
    const lines = characters.map((c) => {
      const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
      return `- **${String(o.name ?? "")}**（${String(o.role ?? "")}）：${String(o.bio ?? "")}${
        o.arc ? ` 弧光：${String(o.arc)}` : ""
      }`;
    });
    out.push(`## 人物\n${lines.join("\n")}`);
  }
  const arcs = structured.characterArcs;
  if (Array.isArray(arcs) && arcs.length) {
    out.push(`## 人物弧光\n${arcs.map((a) => `- ${String(a)}`).join("\n")}`);
  }
  return out.join("\n\n");
}

const ASSET_FEATURE_MODEL_OUTPUT_SCHEMA = AssetFeatureCardSchema.pick({
  subjectType: true,
  silhouette: true,
  palette: true,
  costumeDetails: true,
  props: true,
  signatureMarks: true,
  negativeTraits: true,
  recommendedShotSizes: true,
  lightingNotes: true,
  confidence: true,
});

const ASSET_FEATURE_EXTRACTION_SYSTEM =
  "Read the supplied game asset reference image and return only one JSON object. " +
  "Describe stable visual identity rather than a complete generation prompt. Use these fields: " +
  "subjectType, silhouette, palette, costumeDetails, props, signatureMarks, negativeTraits, " +
  "recommendedShotSizes, lightingNotes, confidence. confidence must be high, medium, or low. " +
  "Arrays must contain concise strings. Do not invent text, logos, or gameplay facts.";

type AssetFeatureCardCall = (input: LlmCallInput) => Promise<LlmResponse>;

export function featureCardImageReference(asset: {
  generatedImagePath: string | null;
  referenceImagePath: string | null;
}): string {
  const reference = asset.generatedImagePath || asset.referenceImagePath;
  if (!reference) throw new Error("feature_image_missing");
  return reference;
}

export async function extractAssetFeatureCard(input: {
  assetName: string;
  assetDescription: string;
  imageUrl: string;
  model: string;
  imageSha256: string;
  promptVersion: string;
  call: AssetFeatureCardCall;
}): Promise<z.infer<typeof AssetFeatureCardSchema>> {
  let response: LlmResponse;
  try {
    response = await input.call({
      system: ASSET_FEATURE_EXTRACTION_SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Asset name: ${input.assetName}\nAsset description: ${input.assetDescription || "(none)"}`,
            },
            { type: "image_url", image_url: { url: input.imageUrl } },
          ],
        },
      ],
      tools: [],
      model: input.model,
      purpose: "structured_generation",
    });
  } catch (error) {
    throw new Error(
      `vision_model_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const modelOutput = parseJsonObjectWithSchema(
    response.text,
    ASSET_FEATURE_MODEL_OUTPUT_SCHEMA,
    "asset feature card",
  );
  return AssetFeatureCardSchema.parse({
    ...modelOutput,
    source: "vision",
    modelId: input.model,
    imageSha256: input.imageSha256,
    promptVersion: input.promptVersion,
  });
}

function imageMimeType(reference: string): string {
  const path = reference.split("?", 1)[0]?.toLowerCase() ?? reference.toLowerCase();
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".avif")) return "image/avif";
  return "image/png";
}

async function materializeFeatureCardImage(
  reference: string,
  providedSha256?: string,
): Promise<{ imageUrl: string; imageSha256: string }> {
  if (/^(https?:|data:|blob:)/i.test(reference)) {
    return {
      imageUrl: reference,
      imageSha256: providedSha256 ?? createHash("sha256").update(reference, "utf8").digest("hex"),
    };
  }
  let bytes: Buffer;
  try {
    bytes = await readFile(materializeForProvider(reference));
  } catch {
    throw new Error("feature_image_missing");
  }
  return {
    imageUrl: `data:${imageMimeType(reference)};base64,${bytes.toString("base64")}`,
    imageSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function runAssetFeatureExtraction(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const assetId = task.relatedObject?.kind === "asset" ? task.relatedObject.id : undefined;
  if (!assetId) throw new Error("Task has no related asset");
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, task.projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) throw new Error(`Asset not found: ${assetId}`);
  const payload = task.payload ?? {};
  const featurePromptVersion =
    typeof payload.promptVersion === "string" && payload.promptVersion.trim()
      ? payload.promptVersion
      : "feature-card-v1";
  const fallback = (imageSha256: string, visionModelId: string) =>
    buildTextFallbackCard({
      assetName: asset.name,
      assetDescription: asset.description,
      imageSha256,
      visionModelId,
      featurePromptVersion,
    });
  const suppliedImageSha256 = typeof payload.imageSha256 === "string" ? payload.imageSha256 : "";
  let reference: string;
  try {
    reference = featureCardImageReference(asset);
  } catch {
    persistFeatureCard(db, asset, fallback(suppliedImageSha256, "vision-unavailable"));
    return;
  }

  let materialized: { imageUrl: string; imageSha256: string };
  try {
    materialized = await materializeFeatureCardImage(reference, suppliedImageSha256 || undefined);
  } catch {
    persistFeatureCard(db, asset, fallback(suppliedImageSha256, "vision-unavailable"));
    return;
  }

  const model = task.model ?? defaultTextModelName(db, task.projectId);
  if (!model) {
    persistFeatureCard(db, asset, fallback(materialized.imageSha256, "vision-unavailable"));
    return;
  }
  await getOrCreateFeatureCard({
    db,
    asset,
    key: {
      imageSha256: materialized.imageSha256,
      visionModelId: model,
      featurePromptVersion,
    },
    create: (key) =>
      extractAssetFeatureCard({
        assetName: asset.name,
        assetDescription: asset.description,
        imageUrl: materialized.imageUrl,
        model: key.visionModelId,
        imageSha256: key.imageSha256,
        promptVersion: key.featurePromptVersion,
        call: (input) =>
          buildRecordingLlmClient(db, task.projectId, `task:${task.type}`).call({
            ...input,
            abortSignal: signal,
          }),
      }),
    fallback: (key) => fallback(key.imageSha256, key.visionModelId),
  });
}

/* ── asset extraction (text LLM) ──────────────────────────────────────── */

const ASSET_EXTRACTION_SYSTEM = `You extract durable production assets from bounded story-source chunks.

Rules:
- Base every field strictly on the supplied chunks. Never invent.
- Use the exact chunkId values that support the asset; do not fabricate source ids or hashes.
- canonicalName is the stable identity. Put alternate names in aliases.
- visualSpec must be a version-1 character, scene, or prop specification matching type.
- episodes contains only explicitly supported episode numbers. Project-level sources alone do not imply every episode.
- Respond with ONLY a JSON array. Each element:
{
  "type": "character" | "scene" | "prop",
  "canonicalName": string,
  "aliases": string[],
  "description": string,
  "prompt": string,
  "episodes": number[],
  "sourceChunkIds": string[],
  "visualSpec": AssetVisualSpec
}`;

const ExtractedAssetRowSchema = z
  .object({
    type: z.enum(["character", "scene", "prop"]),
    canonicalName: z.string().trim().min(1).max(200),
    aliases: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
    description: z.string().default(""),
    prompt: z.string().default(""),
    episodes: z.array(z.number().int().positive()).max(1_000).default([]),
    sourceChunkIds: z.array(z.string().min(1)).min(1).max(256),
    visualSpec: AssetVisualSpecSchema,
  })
  .strict()
  .superRefine((row, context) => {
    if (row.visualSpec.kind !== row.type) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["visualSpec", "kind"],
        message: "visualSpec.kind must match type",
      });
    }
    if (row.visualSpec.canonicalName !== row.canonicalName) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["visualSpec", "canonicalName"],
        message: "visualSpec.canonicalName must match canonicalName",
      });
    }
  });

type ExtractedAssetRow = z.infer<typeof ExtractedAssetRowSchema>;

export interface AssetExtractionWorkerOptions {
  llm?: LlmClient;
  enqueuePrompts?: boolean;
  streamRegistry?: GenerationStreamRegistry;
  sourceLimits?: { maxChunkChars?: number; maxBatchChars?: number; contextChars?: number };
}

interface AssetExtractionWorkerDiagnostics {
  coverage: ReturnType<typeof assembleAssetExtractionSources>["diagnostics"];
  batchesProcessed: number;
  extractedRows: number;
  enrichedAssetIds: string[];
  usageUnresolved: Array<{ canonicalName: string; sourceChunkIds: string[] }>;
  ambiguous: Array<{ canonicalName: string; candidateAssetIds: string[] }>;
}

function compareExtractionRows(
  left: { row: ExtractedAssetRow; chunks: AssetExtractionChunk[] },
  right: { row: ExtractedAssetRow; chunks: AssetExtractionChunk[] },
): number {
  const leftPriority = Math.min(...left.chunks.map((chunk) => chunk.priority));
  const rightPriority = Math.min(...right.chunks.map((chunk) => chunk.priority));
  return (
    leftPriority - rightPriority ||
    left.row.type.localeCompare(right.row.type) ||
    left.row.canonicalName.localeCompare(right.row.canonicalName) ||
    left.row.sourceChunkIds.join("\u0000").localeCompare(right.row.sourceChunkIds.join("\u0000"))
  );
}

function extractionPrompt(chunks: readonly AssetExtractionChunk[]): string {
  return JSON.stringify(
    chunks.map((chunk) => ({
      chunkId: chunk.chunkId,
      sourceType: chunk.sourceType,
      sourceLabel: chunk.sourceLabel,
      episodeNumber: chunk.episodeNumber,
      contextSummary: chunk.contextSummary,
      content: chunk.content,
    })),
  );
}

/**
 * Extract base assets from one or more script episodes. Assets stay
 * project-scoped and deduplicated by name; per-episode usage is recorded in
 * the script_episode_assets join. Without any episode scripts the worker
 * falls back to the chapter-event digest (pre-script projects).
 */
export async function runAssetExtraction(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  signal?: AbortSignal,
  options: AssetExtractionWorkerOptions = {},
): Promise<void> {
  const requestedIds = Array.isArray(task.payload.scriptEpisodeIds)
    ? (task.payload.scriptEpisodeIds as string[])
    : task.relatedObject?.kind === "script_episode"
      ? [task.relatedObject.id]
      : [];
  const episodes =
    requestedIds.length > 0
      ? db
          .select()
          .from(scriptEpisodes)
          .where(
            and(
              eq(scriptEpisodes.projectId, task.projectId),
              inArray(scriptEpisodes.id, requestedIds),
            ),
          )
          .orderBy(asc(scriptEpisodes.episode))
          .all()
      : db
          .select()
          .from(scriptEpisodes)
          .where(eq(scriptEpisodes.projectId, task.projectId))
          .orderBy(asc(scriptEpisodes.episode))
          .all();

  const episodeIds = episodes.map((episode) => episode.id);
  const workspaces =
    episodeIds.length > 0
      ? db
          .select()
          .from(episodeProductionWorkspaces)
          .where(
            and(
              eq(episodeProductionWorkspaces.projectId, task.projectId),
              inArray(episodeProductionWorkspaces.scriptEpisodeId, episodeIds),
            ),
          )
          .orderBy(
            asc(episodeProductionWorkspaces.scriptEpisodeId),
            asc(episodeProductionWorkspaces.kind),
          )
          .all()
      : [];
  const workspacesByEpisode = new Map<string, typeof workspaces>();
  for (const workspace of workspaces) {
    const current = workspacesByEpisode.get(workspace.scriptEpisodeId) ?? [];
    current.push(workspace);
    workspacesByEpisode.set(workspace.scriptEpisodeId, current);
  }
  const bible = db.select().from(storyBible).where(eq(storyBible.projectId, task.projectId)).get();
  const characters = db
    .select()
    .from(characterBios)
    .where(eq(characterBios.projectId, task.projectId))
    .orderBy(asc(characterBios.id))
    .all();
  const worlds = db
    .select()
    .from(worldbuilding)
    .where(eq(worldbuilding.projectId, task.projectId))
    .orderBy(asc(worldbuilding.id))
    .all();
  const events = selectChapterEventsInStoryOrder(db, task.projectId);
  const assembly = assembleAssetExtractionSources(
    {
      storyBible: bible
        ? { id: bible.id, content: bible.content, structured: bible.structured }
        : undefined,
      characterSettings: characters.map((character) => ({
        id: character.id,
        name: character.name,
        appearance: character.appearance,
        bio: character.bio,
      })),
      worldSettings: worlds.map((world) => ({
        id: world.id,
        title: world.title,
        category: world.category,
        content: world.content,
      })),
      episodes: episodes.map((episode) => ({
        id: episode.id,
        episode: episode.episode,
        name: episode.name,
        content: episode.content,
        structured: episode.structured,
        workspaces: (workspacesByEpisode.get(episode.id) ?? []).map((workspace) => ({
          id: workspace.id,
          kind: workspace.kind,
          content: workspace.content,
          structured: workspace.structured,
        })),
      })),
      events: events.map((event) => ({
        id: event.id,
        chapterTitle: event.chapterTitle,
        order: event.eventIndex,
        coreEvent: event.coreEvent,
        characters: event.characters,
      })),
    },
    options.sourceLimits,
  );
  if (assembly.chunks.length === 0) {
    throw new Error(
      "Nothing to extract assets from — write story settings, episode scripts, or chapter events first",
    );
  }

  const episodeByNumber = new Map(episodes.map((ep) => [ep.episode, ep]));
  const markExtract = (state: string, error?: string | null) => {
    for (const ep of episodes) {
      updateScriptEpisodeState(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        ep.id,
        { extractState: state, ...(error !== undefined ? { errorReason: error } : {}) },
      );
    }
  };
  markExtract("generating");

  const streamRegistry = options.streamRegistry ?? generationStream;
  const streamKey = generationStreamKey.assets(task.projectId);
  streamRegistry.begin(task.projectId, streamKey);
  const diagnostics: AssetExtractionWorkerDiagnostics = {
    coverage: assembly.diagnostics,
    batchesProcessed: 0,
    extractedRows: 0,
    enrichedAssetIds: [],
    usageUnresolved: [],
    ambiguous: [],
  };
  streamRegistry.pushItem(task.projectId, streamKey, {
    type: "asset_extraction_coverage",
    ...assembly.diagnostics,
  });
  const persistDiagnostics = () => {
    db.update(tasks)
      .set({ payload: { ...task.payload, assetExtractionDiagnostics: diagnostics } })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .run();
  };
  try {
    const model = task.model ?? defaultTextModelName(db, task.projectId);
    const llm = options.llm ?? buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
    const createdAssetIds: string[] = [];
    for (const batch of assembly.batches) {
      const response = await streamGeneration(
        llm,
        {
          system: ASSET_EXTRACTION_SYSTEM,
          messages: [{ role: "user", content: extractionPrompt(batch.chunks) }],
          tools: [],
          model: model ?? undefined,
          purpose: "asset_extract",
          abortSignal: signal,
        },
        generationHandlers(
          streamRegistry,
          task.projectId,
          streamKey,
          createJsonArrayStreamer(AssetStreamRowSchema),
        ),
      );
      const chunkById = new Map(batch.chunks.map((chunk) => [chunk.chunkId, chunk]));
      const parsedRows = parseJsonArray(response.text).map((raw) => {
        const row = ExtractedAssetRowSchema.parse(raw);
        const sourceChunks = row.sourceChunkIds.map((chunkId) => {
          const chunk = chunkById.get(chunkId);
          if (!chunk) throw new Error(`asset_extract_unknown_source_chunk:${chunkId}`);
          return chunk;
        });
        return { row, chunks: sourceChunks };
      });
      parsedRows.sort(compareExtractionRows);
      diagnostics.batchesProcessed += 1;
      diagnostics.extractedRows += parsedRows.length;

      for (const { row, chunks: sourceChunks } of parsedRows) {
        const sourceRefs = sourceChunks.map((chunk) => chunk.sourceRef);
        const aliases = [...new Set([...row.visualSpec.aliases, ...row.aliases])].sort();
        const visualSpec = AssetVisualSpecSchema.parse({
          ...row.visualSpec,
          aliases,
          sourceRefs,
        });
        const supportedEpisodes = new Set([
          ...row.episodes,
          ...sourceChunks
            .map((chunk) => chunk.episodeNumber)
            .filter((episode): episode is number => episode !== null),
        ]);
        const scriptEpisodeIds = [...supportedEpisodes]
          .sort((left, right) => left - right)
          .map((episode) => episodeByNumber.get(episode)?.id)
          .filter((id): id is string => Boolean(id));
        if (scriptEpisodeIds.length === 0) {
          diagnostics.usageUnresolved.push({
            canonicalName: row.canonicalName,
            sourceChunkIds: [...row.sourceChunkIds].sort(),
          });
          streamRegistry.pushItem(task.projectId, streamKey, {
            type: "asset_usage_unresolved",
            canonicalName: row.canonicalName,
            sourceChunkIds: row.sourceChunkIds,
          });
        }
        const enrichment = enrichAssetVisualSpec(
          db,
          {
            projectId: task.projectId,
            actor: "worker",
            source: "task",
            operationId: `asset-extract:${task.id}:${row.type}:${row.canonicalName}`,
          },
          {
            type: row.type,
            visualSpec,
            sourceRefs,
            description: row.description,
            prompt: compileAssetImagePrompt(
              row.type,
              row.prompt.trim() || row.description.trim() || row.canonicalName,
            ),
            scriptEpisodeIds,
          },
        );
        if (!enrichment.ok) {
          if (enrichment.code === "ambiguous_identity") {
            const candidateAssetIds =
              enrichment.details &&
              typeof enrichment.details === "object" &&
              "candidateAssetIds" in enrichment.details &&
              Array.isArray(enrichment.details.candidateAssetIds)
                ? enrichment.details.candidateAssetIds.filter(
                    (id): id is string => typeof id === "string",
                  )
                : [];
            diagnostics.ambiguous.push({
              canonicalName: row.canonicalName,
              candidateAssetIds,
            });
            streamRegistry.pushItem(task.projectId, streamKey, {
              type: "asset_identity_ambiguous",
              canonicalName: row.canonicalName,
              candidateAssetIds,
            });
          }
          persistDiagnostics();
          throw new Error(enrichment.code);
        }
        diagnostics.enrichedAssetIds.push(enrichment.value.assetId);
        if (enrichment.value.created) createdAssetIds.push(enrichment.value.assetId);
      }
    }
    // First-creation injection (design gap #2): the deterministic
    // compileAssetImagePrompt above only scaffolds structure — it carries no
    // project style section. Route every newly extracted asset through the
    // standard service so its stored prompt gets the style section, model
    // profile and validation. Best-effort: a missing style skill must not fail
    // the extraction (the assets still exist; the user can regenerate later).
    if (options.enqueuePrompts !== false) {
      for (const assetId of [...new Set(createdAssetIds)]) {
        autoEnqueueObjectPrompt(
          db,
          taskCenter,
          task.projectId,
          { kind: "asset", id: assetId },
          { hasPrompt: true },
        );
      }
    }
    diagnostics.enrichedAssetIds = [...new Set(diagnostics.enrichedAssetIds)].sort();
    persistDiagnostics();
    markExtract("succeeded", null);
    streamRegistry.finish(task.projectId, streamKey);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    persistDiagnostics();
    markExtract("failed", reason);
    streamRegistry.fail(task.projectId, streamKey, reason);
    throw err;
  }
}

/** Permissive element schema so partial asset rows reveal as they stream in. */
const AssetStreamRowSchema = z
  .object({ type: z.string().optional(), canonicalName: z.string() })
  .passthrough();

/* ── image generation (async-job providers) ───────────────────────────── */

export interface ResolvedJobProvider {
  /** A built-in definition or one the owning user registered themselves. */
  def: ProviderDef;
  config: typeof providerConfigs.$inferSelect;
  modelName: string;
  /** for the comfyui provider: the specific workflow file the user selected */
  workflowFileId?: string;
}

/** `resolved.def` is already specialized for `modelName`, but its `models`
 * array is untouched by specialization — this pulls back out the specific
 * model def, so per-model endpoint overrides (e.g. ref2va's dedicated
 * ComfyUI instance) can be honored when resolving the job's base URL. */
function resolvedModel(resolved: ResolvedJobProvider) {
  return resolved.def.models.find((candidate) => candidate.modelName === resolved.modelName);
}

/**
 * Parse a stored model reference into its parts. Handles the three forms the
 * UI can produce:
 *   "seedance-2-0"                        → a plain model name
 *   "comfyui::comfyui-image:cwf_1"        → a provider-prefixed ref (project default)
 *   "comfyui-image:cwf_1"                 → a ComfyUI workflow ref (binding row)
 *   "comfyui-minimax-h3-configa-i2v:cwf_1" → a NAMED ComfyUI model pinned to one
 *                                            registered workflow (not just the two
 *                                            generic "comfyui-image"/"comfyui-video"
 *                                            placeholders — any declared comfyui
 *                                            model can carry a workflow-id suffix)
 * For ComfyUI it pulls out the workflow file id and the canonical model name.
 */
function parseModelSelection(raw?: string | null): {
  providerId?: string;
  modelName?: string;
  workflowFileId?: string;
} {
  if (!raw) return {};
  let providerId: string | undefined;
  let rest = raw;
  const sep = raw.indexOf("::");
  if (sep !== -1) {
    providerId = raw.slice(0, sep) || undefined;
    rest = raw.slice(sep + 2);
  }
  const comfy = COMFY_MODEL_WORKFLOW_RE.exec(rest);
  if (comfy) {
    return { providerId: "comfyui", modelName: comfy[1], workflowFileId: comfy[2] };
  }
  return { providerId, modelName: rest };
}

/** `comfyui-<model>:<workflowId>` — the model name carries its workflow pin. */
const COMFY_MODEL_WORKFLOW_RE = /^(comfyui-[a-z0-9-]+):(.+)$/;

/**
 * Resolve an enabled provider serving `kind`: explicit model → global default
 * binding → first enabled. Credential tier is scoped to projectId's owner
 * (personal connection → system fallback — see
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md) so one user's generation
 * never runs on another user's key.
 */
export function resolveJobProvider(
  db: MarkArtLandDb,
  projectId: string,
  kind: "image" | "video" | "tts",
  modelRef?: string | null,
): ResolvedJobProvider {
  return resolveJobProviderForOwner(db, resolveOwnerIdForProject(db, projectId), kind, modelRef);
}

/**
 * Same resolution as {@link resolveJobProvider}, for callers that already
 * have the owner id (e.g. a private creation-home scope has no project row to
 * derive it from — see `runCreationGeneration`).
 */
export function resolveJobProviderForOwner(
  db: MarkArtLandDb,
  ownerId: string | null,
  kind: "image" | "video" | "tts",
  modelRef?: string | null,
): ResolvedJobProvider {
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) =>
    hydrateProviderConfig(entry.config),
  );
  const enabled = new Map(configs.map((c) => [c.providerId, c]));

  // The owner's explicit default outranks everything below. When its source
  // connection went away we must fail with a stable error rather than
  // silently draining the paid official source (D-004).
  const explicit = ownerDefaultModelSource(db, ownerId, kind);
  if (explicit?.unavailable) {
    throw new Error(
      `connection_unavailable: the connection for your default ${kind} model is disabled or deleted — re-enable it or pick another default in Settings`,
    );
  }

  const candidates: ResolvedJobProvider[] = [];
  // Definitions are resolved per owner (D-005): a connection the user
  // registered themselves serves image/video/tts generation exactly like a
  // built-in one, and another user's definition is never visible here.
  for (const def of visibleProviderDefinitions(db, ownerId)) {
    const config = enabled.get(def.id);
    if (!config) continue;
    for (const m of def.models) {
      // Specialize transport/endpoints to this model so a multimodal provider
      // routes each modality to its own API while sharing one credential set.
      if (m.kind === kind)
        candidates.push({
          def: specializeDefForModel(def, m.modelName),
          config,
          modelName: m.modelName,
        });
    }
  }
  if (candidates.length === 0) {
    throw new Error(
      `No enabled ${kind} provider. Open Settings → Model Connections and enable one first.`,
    );
  }

  if (explicit) {
    const exact = candidates.find(
      (c) => c.def.id === explicit.default.providerId && c.modelName === explicit.default.modelName,
    );
    if (exact) return { ...exact, workflowFileId: undefined };
    throw new Error(
      `connection_unavailable: your default ${kind} model is no longer served by its connection — pick another default in Settings`,
    );
  }

  const sel = parseModelSelection(modelRef);
  if (sel.modelName) {
    const match = candidates.find(
      (c) => c.modelName === sel.modelName && (!sel.providerId || c.def.id === sel.providerId),
    );
    if (match) return { ...match, workflowFileId: sel.workflowFileId };
  }
  const binding = db
    .select()
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, "default"),
        isNull(modelBindings.projectId),
      ),
    )
    .get();
  if (binding) {
    const bsel = parseModelSelection(binding.modelName);
    const match = candidates.find(
      (c) => c.def.id === binding.providerId && c.modelName === bsel.modelName,
    );
    if (match) return { ...match, workflowFileId: bsel.workflowFileId };
  }
  const first = candidates[0];
  if (!first) throw new Error(`No ${kind} model available`);
  return first;
}

async function submitAndPoll(
  resolved: ResolvedJobProvider,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
): Promise<string> {
  if (resolved.def.transport === "comfyui") {
    throw new Error(
      "ComfyUI workflow execution is not wired into the task worker yet — use a Generic Image/Video API provider, or generate via the image-flow editor.",
    );
  }
  if (resolved.def.transport !== "generic_async_job") {
    throw new Error(`Provider ${resolved.def.id} cannot run generation jobs`);
  }
  const transport = createAsyncJobTransport(
    resolved.def,
    {
      ...resolved.config,
      lastTestAt: null,
      lastTestOk: null,
    },
    providerPolicyFetch,
  );
  return runAsyncJobTransport(transport, payload, { signal, onSubmitted: onProviderSubmitted });
}

/**
 * Run one SYNCHRONOUS image generation (OpenAI Images / Ark Seedream) and
 * return the vendor's own image URL for the caller to mirror into local
 * storage. There is no poll loop and no remote job id: these hosts answer the
 * POST with the finished image, so the `onProviderSubmitted` observer is
 * invoked with the returned URL to keep the caller's existing bookkeeping
 * shape (it records "we handed this off to the provider") without pretending a
 * resumable remote job exists.
 */
async function runOpenAiImageJob(
  resolved: ResolvedJobProvider,
  kind: "image" | "video",
  intent: GenerationIntent,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
): Promise<string> {
  if (kind !== "image") {
    throw new Error(`Provider ${resolved.def.id} serves images only`);
  }
  const model = resolved.def.models.find(
    (m): m is Extract<ModelDef, { kind: "image" }> =>
      m.kind === "image" && m.modelName === resolved.modelName,
  );
  if (!model) throw new Error(`Image model ${resolved.modelName} not found on ${resolved.def.id}`);

  // The intent carries the aspect ratio and the resolution tier the user
  // chose; Ark takes a size token or an explicit pixel pair rather than an
  // aspect string, so translate rather than forward verbatim.
  const size = imageSizeForAspect(
    intent.aspect ?? undefined,
    intent.resolution ?? undefined,
    model.aspectRatios,
  );

  // Reference images ride the vendor's `image` parameter (Ark Seedream 4.0+
  // i2i: a single URL or an array). Local material refs are inlined as data
  // URIs — the same mechanism the vendor video transports use; remote URLs
  // pass through untouched.
  const referenceImages: string[] = [];
  for (const item of intent.material) {
    if (item.role !== "first_frame" && item.role !== "identity_ref") continue;
    referenceImages.push(await imageToInlineUrl(item.value));
  }

  const result = await runOpenAiImage(
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    {
      model: resolved.modelName,
      prompt: intent.content.text,
      ...(size ? { size } : {}),
      ...(referenceImages.length === 1
        ? { image: referenceImages[0] }
        : referenceImages.length > 1
          ? { image: referenceImages }
          : {}),
      response_format: "url",
      ...(intent.content.negative && model.supportsNegativePrompt
        ? { negative_prompt: intent.content.negative }
        : {}),
    },
    { signal },
  );

  const url = result.urls[0];
  if (!url) {
    // b64-only responses cannot be handed to `storeRemoteAsset`, which mirrors
    // a URL. Fail loudly instead of writing a broken asset row.
    throw new Error(
      `Provider ${resolved.def.id} returned an inline base64 image, which this path cannot store yet`,
    );
  }
  onProviderSubmitted?.(url);
  return url;
}

/**
 * Map the recipe's aspect ratio + resolution tier onto a vendor size token.
 * Ark's Seedream accepts `1K`/`2K`/`4K` tokens (composition follows the
 * prompt/references) AND explicit `WxH` pixel pairs; OpenAI accepts explicit
 * `WxH`. A fixed aspect on a K-ladder model is converted to an explicit pixel
 * pair at the tier's max edge (rounded to 16 px) so the composer's ratio
 * choice is really sent — never a silently dropped control. Everything else
 * falls back to a declared token; never invent a size the model never
 * declared.
 */
const IMAGE_TIER_MAX_EDGE: ReadonlyMap<string, number> = new Map([
  ["1K", 1024],
  ["2K", 2048],
  ["4K", 4096],
]);

function imageSizeForAspect(
  aspect: string | undefined,
  resolution: string | undefined,
  declared: readonly string[],
): string | undefined {
  const pixelLike = declared.find((candidate) => /^\d+x\d+$/.test(candidate));
  if (pixelLike) return pixelLike;
  if (aspect && /^\d+x\d+$/.test(aspect)) return aspect;
  const maxEdge = resolution ? IMAGE_TIER_MAX_EDGE.get(resolution) : undefined;
  const [rawWidth, rawHeight] = (aspect ?? "")
    .split(":")
    .map((value) => Number.parseInt(value, 10));
  const widthRatio = rawWidth !== undefined && Number.isFinite(rawWidth) ? rawWidth : 0;
  const heightRatio = rawHeight !== undefined && Number.isFinite(rawHeight) ? rawHeight : 0;
  if (maxEdge && widthRatio > 0 && heightRatio > 0) {
    // Fixed ratio on a K-ladder model: explicit pixel pair whose long edge is
    // the tier's max and whose short edge keeps the ratio on a 16 px grid —
    // inside Ark's documented [512, 4096] per-edge window. Degenerate ratios
    // below the window fall through to the tier token.
    const longPx = maxEdge;
    const shortPx =
      Math.round(
        (maxEdge * Math.min(widthRatio, heightRatio)) / Math.max(widthRatio, heightRatio) / 16,
      ) * 16;
    const sizePair = widthRatio > heightRatio ? `${longPx}x${shortPx}` : `${shortPx}x${longPx}`;
    if (shortPx >= 512) return sizePair;
  }
  // Adaptive (or unrecognized): the tier the user chose when the model
  // declares it, else the model's largest K tier — never a tier it doesn't.
  if (resolution && declared.includes(resolution)) return resolution;
  const kTiers = declared.filter((candidate) => /K$/i.test(candidate));
  return kTiers[kTiers.length - 1] ?? "1K";
}

/**
 * Shape the outgoing job payload through the adaptation engine: derive the
 * model's input contract, project the gathered intent onto it (role mapping,
 * capability-correct capping, user-request ceiling), and prepend the model id.
 * A missing required input fails fast with a plain-language reason — never a
 * raw diagnostic dump.
 */
function buildJobPayload(
  resolved: ResolvedJobProvider,
  kind: "image" | "video",
  intent: GenerationIntent,
): Record<string, unknown> {
  const model = resolved.def.models.find(
    (m): m is Extract<ModelDef, { kind: typeof kind }> =>
      m.kind === kind && m.modelName === resolved.modelName,
  );
  if (!model)
    throw new Error(`Model ${resolved.modelName} not found on provider ${resolved.def.id}`);

  const projection = project(intent, inputContractFromModel(model));
  if (!projection.feasible) {
    throw new Error(
      `This model can't make that yet — it still needs ${projection.gaps.join(", ")}.`,
    );
  }
  return { model: resolved.modelName, ...projection.payload };
}

/**
 * Resolve the ComfyUI workflow to run: the one the user selected (`fileId`) if
 * given and present, otherwise the most recently registered workflow of `kind`.
 * D-004: a SPECIFIED id that no longer resolves is a typed failure — the
 * frozen reference is dead and the caller must re-select; silently swapping in
 * the latest workflow would execute something the request never chose.
 */
function resolveComfyWorkflow(
  db: MarkArtLandDb,
  kind: "image" | "video",
  fileId?: string,
): { json: string } {
  if (fileId) {
    const selected = db
      .select({ json: comfyApiFiles.json })
      .from(comfyApiFiles)
      .where(eq(comfyApiFiles.id, fileId))
      .get();
    if (selected) return selected;
    throw new Error(
      `workflow_binding_missing: the selected workflow (${fileId}) no longer exists — re-register it or pick another workflow in Settings → ComfyUI`,
    );
  }
  const file = db
    .select({ json: comfyApiFiles.json })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.kind, kind))
    .orderBy(desc(comfyApiFiles.createdAt))
    .get();
  if (!file) {
    throw new Error(
      `No ComfyUI ${kind} workflow registered. Add an API-format workflow in Settings → ComfyUI first.`,
    );
  }
  return file;
}

/**
 * Run one generation against whichever transport the resolved provider uses:
 * a local ComfyUI workflow, or a generic async-job HTTP API. Both go through
 * the adaptation engine; only the execution differs.
 */
/** Resolve a stored image reference to an inline base64 data URL (vendors that
 * accept base64/URL inputs); already-remote URLs pass through unchanged. */
async function imageToInlineUrl(value: string): Promise<string> {
  if (/^(https?:|data:)/i.test(value)) return value;
  const buf = await readFile(value);
  const ext = value.split(".").pop()?.toLowerCase();
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  return `data:${mime};base64,${buf.toString("base64")}`;
}

/** Run a video job against a first-party per-vendor transport (Seedance/Hailuo/
 * Vidu/Wan): map the intent to that vendor's params and inline image refs. */
/**
 * The duration actually sent to the provider for one video dispatch: the
 * intent's explicit value, else the model's declared default duration — never
 * a zero-second free call (D-007).
 */
function effectiveVideoDurationSec(
  resolved: ResolvedJobProvider,
  intent: Pick<GenerationIntent, "durationSec">,
): number {
  const model = resolved.def.models.find(
    (m): m is Extract<ModelDef, { kind: "video" }> =>
      m.kind === "video" && m.modelName === resolved.modelName,
  );
  const durationSec = intent.durationSec ?? model?.durations[0] ?? 5;
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("video_duration_unknown: refusing a zero-usage free video call");
  }
  return durationSec;
}

/**
 * Official-credit billing around one media dispatch (D-007/D-008): the quote
 * (max units) is reserved before any provider traffic, success settles from
 * the actual units, unknown outcomes keep the reservation pending for admin
 * reconciliation, and only confirmed provider rejections release it. Personal
 * connections and unlimited admins run uncharged. The request reference is
 * stable per logical request (task + shot index), so a retried or recovered
 * dispatch can never pay for the same work twice.
 */
async function billedMediaDispatch<T>(
  db: MarkArtLandDb,
  task: TaskRow,
  resolved: ResolvedJobProvider,
  kind: "image" | "video" | "tts",
  input: { requestRef: string; maxUnits: number; actualUnits: () => number | null },
  execute: () => Promise<T>,
): Promise<T> {
  return withCreditCharge(
    db,
    {
      projectId: task.projectId,
      providerId: resolved.def.id,
      model: resolved.modelName,
      kind,
      personal: !!resolved.config.userId,
      requestId: input.requestRef,
      maxUnits: input.maxUnits,
      taskId: task.id,
      configFingerprint: resolved.config.id,
    },
    execute,
    input.actualUnits,
  );
}

async function dispatchVendorVideo(
  resolved: ResolvedJobProvider,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
): Promise<string> {
  const model = resolved.def.models.find(
    (m): m is Extract<ModelDef, { kind: "video" }> =>
      m.kind === "video" && m.modelName === resolved.modelName,
  );
  if (!model) throw new Error(`Video model ${resolved.modelName} not found on ${resolved.def.id}`);

  const firstValue = intent.material.find((item) => item.role === "first_frame")?.value;
  const explicitLast = intent.material.find((item) => item.role === "last_frame")?.value;
  const firstFrame = firstValue ? await imageToInlineUrl(firstValue) : undefined;
  const inlinedLastFrame = explicitLast ? await imageToInlineUrl(explicitLast) : undefined;

  // D-020: a negative prompt embedded in the free-text field (joinNegativeSegment)
  // is split back out here so the sent prompt stays clean. The embedded value
  // takes precedence over the envelope's negative template.
  const { main: promptText, negative: embeddedNegative } = splitNegativeSegment(
    intent.content.text,
  );
  const negativeText = embeddedNegative || intent.content.negative;

  const params: VideoJobParams = {
    modelName: resolved.modelName,
    prompt: promptText,
    // D-018: forward the negative prompt only when the model actually declares
    // the capability — otherwise the user's input would be silently dropped.
    ...(model.supportsNegativePrompt && negativeText ? { negativePrompt: negativeText } : {}),
    firstFrame,
    lastFrame: inlinedLastFrame,
    durationSec: intent.durationSec ?? model.durations[0] ?? 5,
    resolution: intent.resolution ?? model.resolutions[0] ?? DEFAULT_RESOLUTION,
    aspect: intent.aspect ?? DEFAULT_VIDEO_RATIO,
    generateAudio: !!model.supportsAudio,
  };
  return runVendorVideoJob(
    resolved.def.transport as VendorVideoTransport,
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    params,
    { signal, onSubmitted: onProviderSubmitted, fetchImpl: providerPolicyFetch },
  );
}

interface CompiledVideoDispatch {
  compiled: CompiledRequest;
  profile: CapabilityProfile;
  materialLocations: Readonly<Record<string, string>>;
}

async function inlineVendorVideoParams(params: VideoJobParams): Promise<VideoJobParams> {
  return {
    ...params,
    ...(params.firstFrame ? { firstFrame: await imageToInlineUrl(params.firstFrame) } : {}),
    ...(params.lastFrame ? { lastFrame: await imageToInlineUrl(params.lastFrame) } : {}),
    ...(params.referenceImages
      ? {
          referenceImages: await Promise.all(
            params.referenceImages.map(async (reference) => ({
              ...reference,
              url: await imageToInlineUrl(reference.url),
            })),
          ),
        }
      : {}),
  };
}

async function dispatchCompiledVendorVideo(
  resolved: ResolvedJobProvider,
  dispatch: CompiledVideoDispatch,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
): Promise<string> {
  if (!isVendorVideoTransport(resolved.def.transport)) {
    throw new Error(`Provider ${resolved.def.id} is not a vendor video transport`);
  }
  const snapshot = dispatch.compiled.snapshot;
  const params = mapCompiledVideoRequestToParams({
    transport: resolved.def.transport,
    compiled: dispatch.compiled,
    profile: dispatch.profile,
    materialLocations: dispatch.materialLocations,
    params: {
      durationSec: snapshot.parameters.providerDurationSec ?? 5,
      resolution: snapshot.parameters.resolution ?? DEFAULT_RESOLUTION,
      aspect: snapshot.parameters.aspectRatio ?? DEFAULT_VIDEO_RATIO,
      generateAudio: snapshot.parameters.generateAudio,
    },
  } satisfies CompiledVideoJobInput);
  return runVendorVideoJob(
    resolved.def.transport,
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    await inlineVendorVideoParams(params),
    { signal, onSubmitted: onProviderSubmitted, fetchImpl: providerPolicyFetch },
  );
}

/**
 * Run one generation against whichever transport the resolved provider uses
 * (local ComfyUI workflow, vendor REST poll, or generic async-job HTTP API)
 * and materialize the result into local object storage. Exported so any
 * caller with its own request/attempt bookkeeping (e.g. the creation-home
 * worker below) can dispatch through the exact same connection the legacy
 * project pages use, instead of re-implementing per-transport submission.
 */
export async function dispatchJob(
  db: MarkArtLandDb,
  resolved: ResolvedJobProvider,
  kind: "image" | "video",
  intent: GenerationIntent,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
  compiledVideo?: CompiledVideoDispatch,
): Promise<string> {
  const providerIntent = materializeIntentForProvider(intent);
  if (isVendorVideoTransport(resolved.def.transport)) {
    const url = compiledVideo
      ? await dispatchCompiledVendorVideo(resolved, compiledVideo, signal, onProviderSubmitted)
      : await dispatchVendorVideo(resolved, providerIntent, signal, onProviderSubmitted);
    return storeRemoteAsset(db, url, "videos", signal, [
      new URL(providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved))).origin,
    ]);
  }
  const remoteUrl =
    resolved.def.transport === "comfyui"
      ? await runComfyJob(
          providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved)),
          resolveComfyWorkflow(db, kind, resolved.workflowFileId).json,
          providerIntent,
          signal,
          onProviderSubmitted,
        )
      : resolved.def.transport === "openai_image"
        ? await runOpenAiImageJob(resolved, kind, providerIntent, signal, onProviderSubmitted)
        : await submitAndPoll(
            resolved,
            buildJobPayload(
              resolved,
              kind,
              kind === "video"
                ? {
                    ...providerIntent,
                    material: providerIntent.material.map((item) =>
                      item.role === "first_frame" || item.role === "last_frame"
                        ? { ...item, role: "identity_ref" as const }
                        : item,
                    ),
                  }
                : providerIntent,
            ),
            signal,
            onProviderSubmitted,
          );
  // Pull the result off the remote server into local object storage so previews
  // never depend on the provider staying up. Already-local paths pass through.
  return storeRemoteAsset(db, remoteUrl, kind === "video" ? "videos" : "images", signal, [
    new URL(providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved))).origin,
  ]);
}

function materializeIntentForProvider(intent: GenerationIntent): GenerationIntent {
  return {
    ...intent,
    material: intent.material.map((item) => ({
      ...item,
      value: materializeForProvider(item.value),
    })),
  };
}

type ImageTargetKind = GenerationTargetKind;

function imageCapabilityProfile(
  resolved: ResolvedJobProvider,
  resolution: string | null,
  aspect: string | null,
): CapabilityProfile {
  const model = resolved.def.models.find(
    (candidate): candidate is Extract<ModelDef, { kind: "image" }> =>
      candidate.kind === "image" && candidate.modelName === resolved.modelName,
  );
  if (!model) throw new Error(`Image model ${resolved.modelName} not found on ${resolved.def.id}`);
  const maxImages = model.modes.includes("multi_reference")
    ? 8
    : model.modes.includes("single_image")
      ? 1
      : 0;
  return {
    profileId: `image:${resolved.def.id}:${resolved.modelName}`,
    profileVersion: 1,
    provider: resolved.def.id,
    service: `image_${resolved.def.transport}`,
    modelId: resolved.modelName,
    modes: maxImages > 0 ? ["text", "reference"] : ["text"],
    promptStage: "creative_instruction",
    constraints: {
      minDurationMs: 1,
      maxDurationMs: 1,
      maxImages,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: maxImages,
      audio: "none",
      resolutions: [resolution ?? "auto"],
      aspectRatios: [aspect ?? model.aspectRatios[0] ?? "1:1"],
    },
    exclusiveModePairs: [],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 0 },
  };
}

/**
 * Production service families (`packages/providers/src/productionProfiles.ts`)
 * a worker-resolved video deployment binds to. H3 rides the same
 * `minimax_video` transport as the legacy Hailuo v1 family, so the control
 * model id — not the transport — names the service.
 */
const VIDEO_PRODUCTION_SERVICE_BY_MODEL: Readonly<Record<string, ProductionServiceFamily>> = {
  [MINIMAX_H3_MODEL]: "minimax_h3_v2",
};

/**
 * The modes this worker's video transports actually implement, per production
 * service. Declared from the transport's own evidence rather than inferred from
 * `promptFormat`, which names a prompt SHAPE: the H3 v2 body builder emits
 * `first_frame` / `last_frame` / `reference_image` slots and the validator
 * admits either carrier alone while rejecting the mixture
 * (`packages/providers/src/vendorVideo.ts` `buildHailuoV2Body` /
 * `validateVendorVideoParams`, D-018).
 */
const VIDEO_IMPLEMENTED_MODES: Partial<
  Readonly<Record<ProductionServiceFamily, readonly GenerationMode[]>>
> = {
  minimax_h3_v2: ["text", "first", "last", "first_last", "reference"],
};

/**
 * The authoritative mode contract for a resolved deployment, taken from the
 * production admission resolver when the model is bound to a declared service.
 * Returns `undefined` for deployments production does not declare (generic /
 * ComfyUI / Vidu / Wan catalog entries), which keep the `promptFormat`
 * derivation below.
 *
 * Account and health are the same claims this profile already makes for the
 * dispatch that follows: `resolveJobProvider` resolved a configured provider
 * and the worker has no health probe of its own (the transport re-checks the
 * real connection). The resolver is used for its declared contract — modes and
 * `exclusiveModePairs` — not as a second admission gate.
 */
function productionVideoContract(
  resolved: ResolvedJobProvider,
): Pick<CapabilityProfile, "modes" | "exclusiveModePairs"> | undefined {
  const service = VIDEO_PRODUCTION_SERVICE_BY_MODEL[resolved.modelName];
  const implementedModes = service ? VIDEO_IMPLEMENTED_MODES[service] : undefined;
  if (!service || !implementedModes) return undefined;
  const admitted = resolveCapabilityProfile({
    service,
    modelName: resolved.modelName,
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 0 },
    implementedModes,
  });
  if (admitted.status !== "available" || admitted.profile === null) return undefined;
  return {
    modes: [...admitted.profile.modes],
    exclusiveModePairs: [...admitted.profile.exclusiveModePairs],
  };
}

function videoCapabilityProfile(
  db: MarkArtLandDb,
  resolved: ResolvedJobProvider,
): CapabilityProfile {
  const model = resolved.def.models.find(
    (candidate): candidate is Extract<ModelDef, { kind: "video" }> =>
      candidate.kind === "video" && candidate.modelName === resolved.modelName,
  );
  if (!model) throw new Error(`Video model ${resolved.modelName} not found on ${resolved.def.id}`);

  const derivedModes: GenerationMode[] = ["text"];
  if (
    model.promptFormat === "multi_reference" ||
    model.promptFormat === "seedance_2" ||
    model.promptFormat === "minimax_h3_reference"
  ) {
    derivedModes.push("reference");
  } else if (model.promptFormat === "first_last_frame") {
    derivedModes.push("first", "last", "first_last");
  } else {
    derivedModes.push("first");
  }
  if (model.supportsMultiKeyframe && !derivedModes.includes("first_last")) {
    derivedModes.push("last", "first_last");
  }

  // `minimax_h3_reference` names the Ref2VA prompt shape, not a reference-only
  // capability: H3 declares FL2VA first/last frames as well, mutually exclusive
  // with Ref2VA references (D-009/D-018). Without the authoritative contract a
  // gate-passed keyframe could never be planned onto a frame carrier here, so
  // the declared modes and exclusions come from production admission whenever a
  // binding exists.
  const production = productionVideoContract(resolved);
  const modes = production?.modes ?? derivedModes;

  let workflow: CapabilityProfile["workflow"];
  if (resolved.def.transport === "comfyui") {
    const selected = resolveComfyWorkflow(db, "video", resolved.workflowFileId);
    workflow = {
      workflowId: resolved.workflowFileId ?? "latest-video-workflow",
      workflowHash: createHash("sha256").update(selected.json, "utf8").digest("hex"),
      nodeMappingVersion: "workers-video-compiled-v1",
    };
  }
  const durations = (model.durations ?? []).filter(
    (duration) => Number.isFinite(duration) && duration > 0,
  );
  const minDurationSec =
    resolved.def.transport === "generic_async_job"
      ? 1
      : Math.min(...(durations.length > 0 ? durations : [5]));
  const maxDurationSec = Math.max(...(durations.length > 0 ? durations : [5]));
  const maxImages = Math.max(0, model.maxReferenceImages ?? 0);
  return {
    profileId: `video:${resolved.def.id}:${resolved.modelName}${workflow ? `:${workflow.workflowHash.slice(0, 12)}` : ""}`,
    profileVersion: 1,
    provider: resolved.def.id,
    service:
      resolved.def.transport === "comfyui" ? "comfyui_local" : `video_${resolved.def.transport}`,
    modelId: resolved.modelName,
    modes,
    promptStage:
      model.promptFormat === "minimax_h3_reference" ? "h3_rewrite" : "creative_instruction",
    constraints: {
      minDurationMs: Math.round(minDurationSec * 1000),
      maxDurationMs: Math.round(maxDurationSec * 1000),
      maxImages,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: maxImages,
      audio: model.supportsAudio ? "optional" : "none",
      resolutions: (model.resolutions?.length ?? 0) > 0 ? model.resolutions : [DEFAULT_RESOLUTION],
      aspectRatios:
        (model.aspectRatios?.length ?? 0) > 0
          ? model.aspectRatios
          : ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    },
    exclusiveModePairs: production?.exclusiveModePairs ?? [],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: 0 },
    ...(workflow ? { workflow } : {}),
  };
}

function selectedVideoIntent(
  compiled: CompiledRequest,
  locations: Readonly<Record<string, string>>,
): GenerationIntent {
  const material = compiled.references.flatMap((reference): GenerationIntent["material"] => {
    const value = locations[reference.materialId];
    if (!value) return [];
    if (reference.providerRole === "first_frame" || reference.providerRole === "last_frame") {
      return [{ role: reference.providerRole, value }];
    }
    if (reference.providerRole !== "reference_image") return [];
    return [
      { role: "identity_ref", value, label: `${reference.semanticRole}:${reference.materialId}` },
    ];
  });
  return GenerationIntentSchema.parse({
    modality: "video",
    content: {
      text: compiled.prompt,
      ...(compiled.negative ? { negative: compiled.negative } : {}),
    },
    material,
    durationSec: compiled.snapshot.parameters.providerDurationSec,
    aspect: compiled.snapshot.parameters.aspectRatio ?? undefined,
    resolution: compiled.snapshot.parameters.resolution ?? undefined,
  });
}

function qualifiedTrackKeyframe(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
  continuity: CompiledContinuityMaterials,
) {
  const frame = continuity.manifest.materials.find(
    (material) => material.semanticRole === "first_frame",
  );
  if (!frame?.contentHash) return undefined;
  const location = continuity.locations[frame.materialId];
  if (!location) return undefined;
  const trackRef = db
    .select({ storyboardId: videoTrackReferences.sourceId })
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.projectId, projectId),
        eq(videoTrackReferences.videoTrackId, trackId),
        eq(videoTrackReferences.sourceKind, "storyboard_image"),
        eq(videoTrackReferences.role, "first_frame"),
      ),
    )
    .orderBy(asc(videoTrackReferences.order))
    .get();
  if (!trackRef) return undefined;
  const candidate = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, trackRef.storyboardId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.state, "succeeded"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .get();
  if (!candidate) return undefined;
  const gate = db
    .select({ id: deliveryGateRuns.id })
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.candidateKind, "media_candidate"),
        eq(deliveryGateRuns.candidateId, candidate.id),
        eq(deliveryGateRuns.status, "pass"),
      ),
    )
    .orderBy(desc(deliveryGateRuns.updatedAt))
    .get();
  if (!gate) return undefined;
  return {
    storyboardId: trackRef.storyboardId,
    contentHash: frame.contentHash,
    imagePath: location,
    subjectIds: frame.subjectIds,
    gatePassed: true,
  };
}

function selectedImageIntentMaterial(
  compiled: CompiledRequest,
  continuity: NonNullable<ReturnType<typeof compileImageGenerationRequest>["continuity"]>,
  labels: GenerationIntent["material"],
): GenerationIntent["material"] {
  return compiled.references.flatMap((reference) => {
    const value = continuity.locations[reference.materialId];
    if (!value) return [];
    const role =
      reference.providerRole === "first_frame"
        ? "first_frame"
        : reference.providerRole === "last_frame"
          ? "last_frame"
          : "identity_ref";
    const label = labels.find((item) => item.value === value)?.label;
    return [{ role, value, ...(label ? { label } : {}) }];
  });
}

function frozenImageSnapshot(
  snapshot: Record<string, unknown>,
  projectionDiagnostics: ReturnType<typeof compileImageGenerationRequest>["projectionDiagnostics"],
): string {
  // Diagnostics explain the legacy transport projection but are deliberately
  // outside snapshot.canonicalHash: they are not request identity.
  return JSON.stringify({ ...snapshot, projectionDiagnostics });
}

/**
 * Injectable continuity-quality seam. Production wiring resolves the project's
 * text model and lets the T028 evaluator call it; tests inject a deterministic
 * analyzer so no provider or vision request ever leaves the process.
 */
export interface ContinuityQualityWiring {
  analyzeFrame?: ContinuityVisionAnalyzer;
  visionModelId?: string | null;
  runCommand?: FfmpegCommandRunner;
  extractVideoFrames?: ContinuityQualityEvaluatorDependencies["extractVideoFrames"];
}

function continuityQualityDependencies(
  db: MarkArtLandDb,
  projectId: string,
  wiring: ContinuityQualityWiring | undefined,
): {
  dependencies: ContinuityQualityEvaluatorDependencies;
  visionModelId: string | null;
} {
  const optional = {
    ...(wiring?.runCommand ? { runCommand: wiring.runCommand } : {}),
    ...(wiring?.extractVideoFrames ? { extractVideoFrames: wiring.extractVideoFrames } : {}),
  };
  if (wiring?.analyzeFrame) {
    return {
      dependencies: { analyzeFrame: wiring.analyzeFrame, ...optional },
      visionModelId: wiring.visionModelId ?? null,
    };
  }
  const model = defaultTextModelName(db, projectId);
  if (!model) return { dependencies: optional, visionModelId: null };
  const client = buildRecordingLlmClient(db, projectId, "continuity-quality-gate");
  return {
    dependencies: {
      ...optional,
      analyzeFrame: createContinuityVisionAnalyzer({
        model,
        call: (input) => client.call(input),
      }),
    },
    visionModelId: wiring?.visionModelId ?? model,
  };
}

const CONTINUITY_SUBJECT_KINDS = {
  identity: "character",
  scene: "scene",
  prop: "prop",
} as const;

function subjectVisualSpec(
  db: MarkArtLandDb,
  projectId: string,
  subjectId: string,
): ContinuityQualitySubject["visualSpec"] | null {
  const asset = db
    .select({ structured: assets.structured })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, subjectId)))
    .get();
  if (asset) {
    const read = readAssetVisualSpec(asset.structured);
    if (read.status === "available") return read.value;
  }
  const derived = db
    .select({ baseAssetId: derivedAssets.baseAssetId })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, subjectId)))
    .get();
  if (!derived) return null;
  const base = db
    .select({ structured: assets.structured })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, derived.baseAssetId)))
    .get();
  if (!base) return null;
  const read = readAssetVisualSpec(base.structured);
  return read.status === "available" ? read.value : null;
}

/**
 * Subjects the post-generation gate must verify: every subject the frozen
 * manifest made responsible for a visual material when a canonical visualSpec
 * exists to compare against. Subjects without normalized evidence are skipped
 * (their material stays a text constraint, never a silent pass).
 */
export function continuityQualitySubjects(
  db: MarkArtLandDb,
  projectId: string,
  manifest: MaterialManifest,
): ContinuityQualitySubject[] {
  const subjects = new Map<string, ContinuityQualitySubject>();
  for (const material of manifest.materials) {
    const kind =
      CONTINUITY_SUBJECT_KINDS[material.semanticRole as keyof typeof CONTINUITY_SUBJECT_KINDS];
    if (!kind) continue;
    if (material.modality !== "image" && material.modality !== "text") continue;
    const ids =
      material.subjectIds.length > 0
        ? material.subjectIds
        : material.assetId
          ? [material.assetId]
          : [];
    for (const subjectId of ids) {
      if (subjects.has(subjectId)) continue;
      const visualSpec = subjectVisualSpec(db, projectId, subjectId);
      if (!visualSpec) continue;
      subjects.set(subjectId, {
        subjectId,
        kind,
        referenceHash:
          material.contentHash ??
          createHash("sha256").update(JSON.stringify(visualSpec), "utf8").digest("hex"),
        visualSpec,
      });
    }
  }
  return [...subjects.values()];
}

/**
 * Post-generation selection contract (D-010/D-011/D-014): generation success
 * only produces evidence. `select` is true only when the gate itself permits
 * selection, and `provisional` keeps a brand-new object usable while its first
 * image waits for the gate decision the worker cannot give.
 */
interface GeneratedCandidateSelection {
  selectable: boolean;
  provisional: boolean;
  gate: MediaCandidateGateEvidence | null;
  evaluationStatus: ContinuityQualityStatus | null;
}

async function assessGeneratedCandidate(
  db: MarkArtLandDb,
  input: {
    projectId: string;
    candidateKind: "media_candidate" | "video_candidate";
    candidateId: string;
    mediaKind: "image" | "video";
    mediaPath: string;
    durationSec?: number;
    generationSnapshotRef: string | null;
    inputFingerprint: string | null;
    subjects: readonly ContinuityQualitySubject[];
    wiring: ContinuityQualityWiring | undefined;
  },
): Promise<GeneratedCandidateSelection> {
  const { dependencies, visionModelId } = continuityQualityDependencies(
    db,
    input.projectId,
    input.wiring,
  );
  const assessment = await assessGeneratedCandidateContinuity(
    db,
    {
      projectId: input.projectId,
      candidateKind: input.candidateKind,
      candidateId: input.candidateId,
      mediaKind: input.mediaKind,
      mediaPath: input.mediaPath,
      ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
      generationSnapshotRef: input.generationSnapshotRef,
      inputFingerprint: input.inputFingerprint,
      subjects: input.subjects,
      visionModelId,
    },
    dependencies,
  );
  return {
    selectable: assessment.selectable,
    provisional: assessment.gate.status !== "fail",
    gate: assessment.gate,
    evaluationStatus: assessment.evaluation.status,
  };
}

function recordContinuitySelectionAudit(input: {
  candidateId: string;
  targetKind: string;
  gateStatus: string | null;
  evaluationStatus: string | null;
  stale: boolean;
  selectable: boolean;
}): void {
  auditOwner.event("provider_reference", {
    phase: "continuity_quality_gate",
    candidateId: input.candidateId,
    targetKind: input.targetKind,
    gateStatus: input.gateStatus,
    evaluationStatus: input.evaluationStatus,
    stale: input.stale,
    selectable: input.selectable,
  });
}

/** One worker drives all four image targets — same job, different state rows. */
export async function runImageGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  targetKind: ImageTargetKind,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
  continuityWiring?: ContinuityQualityWiring,
): Promise<void> {
  const id = task.relatedObject?.id;
  if (!id) throw new Error("Task has no related object");

  const target = imageTarget(db, task.projectId, targetKind, id);

  // Merged regenerate-then-dispatch (docs/designs/2026-09-05-提示词生成与媒体生成原子化.md):
  // when the caller asked to regenerate, author a fresh, standard-service-
  // validated prompt BEFORE reading it for dispatch below — this closes the
  // race where the standard service's own async, best-effort authoring
  // (autoEnqueueObjectPrompt) might not have landed yet, which used to let a
  // raw/unauthored prompt reach the image model unchanged. Scoped to the
  // three kinds this flow covers; image_flow keeps its existing "reuse
  // whatever is stored" behavior.
  if (
    task.payload.promptMode === "regenerate" &&
    (targetKind === "asset" || targetKind === "derived_asset" || targetKind === "storyboard")
  ) {
    try {
      await authorObjectPrompt(
        db,
        task.projectId,
        { kind: targetKind, id },
        { traceOperationId: task.id },
      );
    } catch (error) {
      if (signal?.aborted) {
        target.setState("idle");
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      markPromptAuthoringFailed(db, task.projectId, { kind: targetKind, id });
      target.setState("failed", `提示词生成失败：${reason}`);
      throw error;
    }
  }

  // An edit instruction turns this into an image-to-image refinement: the
  // current result becomes the leading reference and the instruction is folded
  // into the prompt, leaving the stored prompt untouched.
  const instruction =
    typeof task.payload.instruction === "string" ? task.payload.instruction.trim() : "";
  let prompt = "";
  let snapshotRef: string | null = null;
  let inputFingerprint: string | null = null;
  let continuityManifest: MaterialManifest | null = null;
  try {
    const resolved = resolveJobProvider(db, task.projectId, "image", task.model);
    const request = compileImageGenerationRequest(db, {
      projectId: task.projectId,
      targetKind,
      targetId: id,
      instruction,
      ...(task.payload.assetGenerationPlan
        ? { generationPlan: task.payload.assetGenerationPlan as AssetGenerationPlan }
        : {}),
      strictContinuity: targetKind !== "image_flow",
    });
    let intent = request.intent;
    if (request.continuity) {
      const profile = imageCapabilityProfile(resolved, intent.resolution, intent.aspect);
      const carrier = planContinuityCarriers({
        manifest: request.continuity.manifest,
        profile,
      });
      if (!carrier.ok) throw new Error(carrier.code);
      const compiled = compileProductionRequest({
        planRef: { planId: request.continuity.manifest.manifestId, revision: 0 },
        groupId: request.continuity.slice.groupIds[0] ?? `image:${targetKind}:${id}`,
        slice: { ...request.continuity.slice, goal: intent.content.text },
        manifest: request.continuity.manifest,
        profile,
        carrierPlan: carrier.value,
        options: {
          targetDurationMs: 1,
          aspectRatio: intent.aspect,
          resolution: intent.resolution,
          negative: intent.content.negative,
        },
      });
      if (!compiled.ok) throw new Error(compiled.code);
      intent = {
        ...intent,
        content: {
          text: compiled.value.prompt,
          ...(compiled.value.negative ? { negative: compiled.value.negative } : {}),
        },
        material: selectedImageIntentMaterial(
          compiled.value,
          request.continuity,
          request.intent.material,
        ),
        mode: compiled.value.mode,
      };
      snapshotRef = frozenImageSnapshot(
        compiled.value.snapshot as unknown as Record<string, unknown>,
        request.projectionDiagnostics,
      );
      inputFingerprint = compiled.value.snapshot.canonicalHash;
      continuityManifest = request.continuity.manifest;
    }
    prompt = intent.content.text;
    if (!prompt.trim()) throw new Error("Target has no image prompt yet");

    target.setState("generating");
    const releaseSchedulingSlot = shouldReleaseSchedulingSlotAfterProviderSubmission(
      resolved.def.id,
    )
      ? onProviderSubmitted
      : undefined;
    // One image per dispatch — the actual count settles the bill (D-007).
    const resultUrl = await billedMediaDispatch(
      db,
      task,
      resolved,
      "image",
      { requestRef: `image:${task.id}`, maxUnits: 1, actualUnits: () => 1 },
      () => dispatchJob(db, resolved, "image", intent, signal, releaseSchedulingSlot),
    );
    const select = target.currentImage === null;
    // D-011/D-014: generation success is not selection. A candidate carrying a
    // frozen snapshot is recorded unverified, its continuity evidence is
    // evaluated and persisted through the delivery gate, and only a gate
    // decision may promote it. A first image without a previous canonical stays
    // usable for its object while it waits for the confirmation a worker cannot
    // give; a failed gate replaces nothing.
    const managed = snapshotRef !== null;
    const candidate = recordMediaCandidate(db, {
      projectId: task.projectId,
      targetKind,
      targetId: id,
      mediaKind: "image",
      filePath: resultUrl,
      state: "succeeded",
      prompt,
      model: resolved.modelName,
      generationSnapshotRef: snapshotRef,
      inputFingerprint,
      // Rows without continuity evidence keep the unconditional legacy path.
      select: select && !managed,
    });
    if (managed) {
      const assessed = await assessGeneratedCandidate(db, {
        projectId: task.projectId,
        candidateKind: "media_candidate",
        candidateId: candidate.id,
        mediaKind: "image",
        mediaPath: resultUrl,
        generationSnapshotRef: snapshotRef,
        inputFingerprint,
        subjects: continuityManifest
          ? continuityQualitySubjects(db, task.projectId, continuityManifest)
          : [],
        wiring: continuityWiring,
      });
      recordContinuitySelectionAudit({
        candidateId: candidate.id,
        targetKind,
        gateStatus: assessed.gate?.status ?? null,
        evaluationStatus: assessed.evaluationStatus,
        stale: assessed.gate?.stale ?? false,
        selectable: assessed.selectable,
      });
      target.finish(resultUrl, assessed.selectable || (select && assessed.provisional));
      if (assessed.selectable) {
        const selected = selectMediaCandidate(db, {
          projectId: task.projectId,
          candidateId: candidate.id,
        });
        if ("error" in selected) {
          // A concurrent writer can make the authorization stale between the
          // assessment and the write; that must not fail a finished generation.
          recordContinuitySelectionAudit({
            candidateId: candidate.id,
            targetKind,
            gateStatus: selected.gate?.status ?? null,
            evaluationStatus: assessed.evaluationStatus,
            stale: selected.gate?.stale ?? false,
            selectable: false,
          });
        }
      }
    } else {
      target.finish(resultUrl, select);
    }
    recordUnitUsage(db, {
      projectId: task.projectId,
      source: `task:${task.type}`,
      serviceKind: "image",
      providerId: resolved.def.id,
      model: resolved.modelName,
      units: 1,
    });
  } catch (err) {
    if (signal?.aborted) {
      target.setState("idle");
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    target.setState("failed", reason);
    recordMediaCandidate(db, {
      projectId: task.projectId,
      targetKind,
      targetId: id,
      mediaKind: "image",
      filePath: null,
      state: "failed",
      errorReason: reason,
      prompt,
      model: task.model ?? null,
    });
    throw err;
  }
}

interface ImageTargetHandle {
  setState: (state: string, error?: string | null) => unknown;
  finish: (url: string, select: boolean) => unknown;
  currentImage: string | null;
}

/** Uniform access to the four image-bearing tables' state/result columns. */
function imageTarget(
  db: MarkArtLandDb,
  projectId: string,
  kind: ImageTargetKind,
  id: string,
): ImageTargetHandle {
  switch (kind) {
    case "asset": {
      const row = db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get();
      if (!row) throw new Error(`Asset not found: ${id}`);
      return {
        currentImage: row.generatedImagePath ?? row.referenceImagePath ?? row.filePath,
        setState: (state: string, error?: string | null) =>
          transitionAssetGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            { kind: "asset", id },
            state === "generating" ? "start" : state === "failed" ? "fail" : "interrupt",
            { errorReason: error },
          ),
        finish: (url: string, select: boolean) =>
          transitionAssetGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            { kind: "asset", id },
            "succeed",
            select ? { generatedImagePath: url } : {},
          ),
      };
    }
    case "derived_asset": {
      const row = db
        .select()
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
        .get();
      if (!row) throw new Error(`Derived asset not found: ${id}`);
      return {
        currentImage: row.generatedImagePath ?? row.referenceImagePath,
        setState: (state: string, error?: string | null) =>
          transitionAssetGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            { kind: "derived_asset", id },
            state === "generating" ? "start" : state === "failed" ? "fail" : "interrupt",
            { errorReason: error },
          ),
        finish: (url: string, select: boolean) =>
          transitionAssetGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            { kind: "derived_asset", id },
            "succeed",
            select ? { generatedImagePath: url } : {},
          ),
      };
    }
    case "storyboard": {
      const row = db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
        .get();
      if (!row) throw new Error(`Storyboard not found: ${id}`);
      return {
        currentImage: row.imagePath,
        setState: (state: string, error?: string | null) =>
          transitionStoryboardGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            id,
            state === "generating" ? "start" : state === "failed" ? "fail" : "interrupt",
            { failureReason: error },
          ),
        finish: (url: string, select: boolean) => {
          transitionStoryboardGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            id,
            "succeed",
            select ? { imagePath: url } : {},
          );
          if (!select) return;
          // Keep the downstream video track's first-frame snapshot in sync so the
          // Video tracks tab doesn't show a stale frame after a repaint. Any
          // already-generated video stays put; the panel flags it as stale by
          // comparing the storyboard's updatedAt to the chosen take's createdAt.
          for (const track of db
            .select({ id: videoTracks.id, projectId: videoTracks.projectId })
            .from(videoTracks)
            .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.storyboardId, id)))
            .all()) {
            updateTrack(
              db,
              {
                projectId: track.projectId,
                actor: "worker",
                source: "task",
                operationId: newId("op"),
              },
              track.id,
              { storyboardImagePath: url },
            );
          }
        },
      };
    }
    case "image_flow": {
      const row = db
        .select()
        .from(imageFlows)
        .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
        .get();
      if (!row) throw new Error(`Image flow not found: ${id}`);
      return {
        currentImage: row.resultImagePath,
        setState: (state: string, error?: string | null) =>
          transitionImageFlowGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            id,
            state === "generating" ? "start" : state === "failed" ? "fail" : "interrupt",
            { errorReason: error },
          ),
        finish: (url: string, select: boolean) =>
          transitionImageFlowGeneration(
            db,
            { projectId, actor: "worker", source: "task", operationId: newId("op") },
            id,
            "succeed",
            select ? { resultImagePath: url } : {},
          ),
      };
    }
  }
}

/** Shared storyboard asset catalog used by video prompts and reference material. */
function assetMentionCatalog(db: MarkArtLandDb, projectId: string): AssetMentionCatalogItem[] {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

function storyboardReferenceMaterial(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
): { refs: StoryboardAssetRef[]; material: { value: string; label?: string }[] } {
  const links = db
    .select()
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all();
  const refs: StoryboardAssetRef[] = [];
  const material: { value: string; label?: string }[] = [];
  for (const link of links) {
    if (link.assetKind === "derived_asset") {
      const row = db
        .select({
          generated: derivedAssets.generatedImagePath,
          reference: derivedAssets.referenceImagePath,
          name: derivedAssets.name,
        })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, link.assetId)))
        .get();
      const path = row?.generated ?? row?.reference;
      refs.push({ assetId: link.assetId, assetKind: "derived_asset", order: link.order });
      if (path) material.push({ value: path, label: row?.name });
    } else {
      const row = db
        .select({
          generated: assets.generatedImagePath,
          reference: assets.referenceImagePath,
          name: assets.name,
        })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, link.assetId)))
        .get();
      const path = row?.generated ?? row?.reference;
      refs.push({ assetId: link.assetId, assetKind: "asset", order: link.order });
      if (path) material.push({ value: path, label: row?.name });
    }
  }
  return { refs, material };
}

/* ── video generation ─────────────────────────────────────────────────── */

export async function runVideoGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
  continuityWiring?: ContinuityQualityWiring,
): Promise<void> {
  const trackId = task.relatedObject?.id;
  if (!trackId) throw new Error("Task has no related video track");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error(`Video track not found: ${trackId}`);
  if (!track.prompt.trim())
    throw new Error("Track has no video prompt — generate the prompt first");
  const resolved = resolveJobProvider(db, task.projectId, "video", task.model ?? track.model);
  const modelRef = task.model ?? track.model ?? resolved.modelName;
  const selectedVideoModel = resolved.def.models.find(
    (model): model is Extract<ModelDef, { kind: "video" }> =>
      model.kind === "video" && model.modelName === resolved.modelName,
  );
  if (!selectedVideoModel) {
    throw new Error(`Video model ${resolved.modelName} not found on ${resolved.def.id}`);
  }
  const profile = videoCapabilityProfile(db, resolved);
  const continuity = compileContinuityMaterials(db, {
    projectId: task.projectId,
    target: { kind: "video_track", id: trackId },
  });
  if (!continuity.ok) throw new Error(`${continuity.code}:${continuity.message}`);
  const carrierPlan = planContinuityCarriers({
    manifest: continuity.value.manifest,
    profile,
    keyframe: qualifiedTrackKeyframe(db, task.projectId, trackId, continuity.value),
  });
  if (!carrierPlan.ok) throw new Error(`${carrierPlan.code}:${carrierPlan.message}`);

  const shotPlan = decodePerShotPromptDocument(track.prompt, track.durationSec);
  const succeededCandidates = db
    .select({ id: videoCandidates.id, filePath: videoCandidates.filePath })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.taskId, task.id),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.state, "succeeded"),
      ),
    )
    .orderBy(asc(videoCandidates.createdAt))
    .all();
  const pendingShots = pendingPromoShots(shotPlan, succeededCandidates.length);
  const envelope = buildGenerationEnvelope(db, task.projectId, "video");
  const activeStyleFragment = directorStyleFragment(db, task.projectId);
  const resolution = track.resolution ?? profile.constraints.resolutions[0] ?? DEFAULT_RESOLUTION;
  const aspectRatio =
    track.aspectRatio ??
    (profile.constraints.aspectRatios.includes(envelope.aspect ?? DEFAULT_VIDEO_RATIO)
      ? (envelope.aspect ?? DEFAULT_VIDEO_RATIO)
      : profile.constraints.aspectRatios[0]) ??
    DEFAULT_VIDEO_RATIO;
  const negative = [
    envelope.negativeStyle ?? "",
    selectedVideoModel.promptFormat === "ltx_paragraph" ? LTX_ARTIFACT_NEGATIVE.join(", ") : "",
  ]
    .filter(Boolean)
    .join(", ");
  const compiledShots = pendingShots.map((shot) => {
    const compiled = compileProductionRequest({
      planRef: { planId: continuity.value.manifest.manifestId, revision: 0 },
      groupId: `${trackId}:shot:${shot.index}`,
      manifest: continuity.value.manifest,
      profile,
      slice: { ...continuity.value.slice, goal: shot.prompt },
      carrierPlan: carrierPlan.value,
      options: {
        targetDurationMs: Math.round(shot.durationSec * 1000),
        resolution,
        aspectRatio,
        generateAudio: selectedVideoModel.supportsAudio,
        ...(negative ? { negative } : {}),
      },
    });
    if (!compiled.ok) throw new Error(`${compiled.code}:${compiled.message}`);
    const snapshotRef = JSON.stringify(compiled.value.snapshot);
    const inputFingerprint = videoTrackInputFingerprint({
      prompt: compiled.value.prompt,
      durationSec: shot.durationSec,
      model: modelRef,
      referenceHashes: compiled.value.references.map((reference) => reference.contentHash),
      generateAudio: compiled.value.snapshot.parameters.generateAudio,
      mode: compiled.value.mode,
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      workflowHash: profile.workflow?.workflowHash,
    });
    return {
      shot,
      compiled: compiled.value,
      snapshotRef,
      inputFingerprint,
      intent: selectedVideoIntent(compiled.value, continuity.value.locations),
    };
  });

  // No track state, candidate, billing or provider side effect occurs until
  // every shot has passed continuity/profile/carrier/request compilation.
  const transitionContext = {
    projectId: task.projectId,
    actor: "worker" as const,
    source: "task" as const,
    operationId: newId("op"),
  };
  if (track.state === "failed") {
    const retry = transitionTrackGeneration(db, transitionContext, trackId, "retry");
    if (!retry.ok) throw new Error(`video_track_retry_transition_failed:${retry.code}`);
  }
  const start = transitionTrackGeneration(db, transitionContext, trackId, "start");
  if (!start.ok) throw new Error(`video_track_start_transition_failed:${start.code}`);

  let candidateId: string | null = null;
  let generatedCandidate: {
    id: string;
    filePath: string;
    durationSec: number;
    /** Only a single-shot result carries the whole track film. */
    singleShot: boolean;
  } | null = null;
  try {
    for (const prepared of compiledShots) {
      if (signal?.aborted) throw new Error("cancelled");
      const { shot, compiled, snapshotRef, inputFingerprint, intent } = prepared;
      candidateId = newId("cnd");
      const currentCandidateId = candidateId;
      const billingRef = `video:${task.id}:shot:${shot.index}`;
      createVideoGenerationCandidate(db, {
        id: currentCandidateId,
        trackId,
        projectId: task.projectId,
        taskId: task.id,
        durationSec: shot.durationSec,
        billingReference: billingRef,
        generationSnapshotRef: snapshotRef,
        inputFingerprint,
      });
      const snapshotUpdate = updateTrack(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        trackId,
        { generationSnapshotRef: snapshotRef },
      );
      if (!snapshotUpdate.ok) throw new Error("video_track_snapshot_update_failed");
      auditOwner.event("provider_reference", {
        phase: "video_generation_input",
        shotIndex: shot.index,
        model: modelRef,
        summary: summarizeVideoGenerationInput({
          prompt: compiled.prompt,
          styleFragment: activeStyleFragment,
          identityLockPresent: Boolean(activeStyleFragment),
          referenceRoles: compiled.references.map((reference) =>
            reference.providerRole === "first_frame" || reference.providerRole === "last_frame"
              ? reference.providerRole
              : "identity_ref",
          ),
          workflowCapacity: profile.constraints.maxImages,
        }),
      });
      let remoteSubmitted = false;
      const durationSec = effectiveVideoDurationSec(resolved, intent);
      const resultUrl = await billedMediaDispatch(
        db,
        task,
        resolved,
        "video",
        { requestRef: billingRef, maxUnits: durationSec, actualUnits: () => durationSec },
        () =>
          dispatchJob(
            db,
            resolved,
            "video",
            intent,
            signal,
            (remoteJobId) => {
              remoteSubmitted = true;
              markVideoRemoteSubmitted(db, {
                candidateId: currentCandidateId,
                taskId: task.id,
                providerId: resolved.def.id,
                model: modelRef,
                remoteJobId,
                inputFingerprint,
                generationSnapshotRef: snapshotRef,
              });
              const remoteJobUpdate = updateTrack(
                db,
                {
                  projectId: task.projectId,
                  actor: "worker",
                  source: "task",
                  operationId: newId("op"),
                },
                trackId,
                { remoteJobId, generationSnapshotRef: snapshotRef },
              );
              if (!remoteJobUpdate.ok) throw new Error("video_track_remote_job_update_failed");
              if (shouldReleaseSchedulingSlotAfterProviderSubmission(resolved.def.id)) {
                onProviderSubmitted?.(remoteJobId);
              }
            },
            { compiled, profile, materialLocations: continuity.value.locations },
          ),
      );
      completeVideoCandidate(db, currentCandidateId, { filePath: resultUrl, remoteSubmitted });
      generatedCandidate = {
        id: currentCandidateId,
        filePath: resultUrl,
        durationSec: shot.durationSec,
        singleShot: shotPlan.length === 1,
      };
      recordUnitUsage(db, {
        projectId: task.projectId,
        source: `task:${task.type}`,
        serviceKind: "video",
        providerId: resolved.def.id,
        model: resolved.modelName,
        units: durationSec,
      });
    }
    if (shotPlan.length > 1) {
      const shotCandidates = db
        .select({ id: videoCandidates.id, filePath: videoCandidates.filePath })
        .from(videoCandidates)
        .where(
          and(
            eq(videoCandidates.taskId, task.id),
            eq(videoCandidates.trackId, trackId),
            eq(videoCandidates.state, "succeeded"),
          ),
        )
        .orderBy(asc(videoCandidates.createdAt))
        .all()
        .slice(0, shotPlan.length);
      if (
        shotCandidates.length !== shotPlan.length ||
        shotCandidates.some((row) => !row.filePath)
      ) {
        throw new Error("promo_shot_candidates_incomplete");
      }
      const outputDirectory = join(storageRoot(db), "videos");
      mkdirSync(outputDirectory, { recursive: true, mode: 0o700 });
      const outputPath = join(outputDirectory, `${newId("promo")}.mp4`);
      candidateId = newId("cnd");
      createVideoGenerationCandidate(db, {
        id: candidateId,
        trackId,
        projectId: task.projectId,
        taskId: `${task.id}:composite`,
        durationSec: shotPlan.reduce((sum, shot) => sum + shot.durationSec, 0),
      });
      await runFfmpeg(
        buildCompositeFfmpegArgs({
          segments: shotCandidates.map((row) => ({
            path: materializeForProvider(row.filePath ?? ""),
            kind: "cg" as const,
          })),
          outputPath,
          transitionPreset: "hard_cut",
        }),
        {},
      );
      completeVideoCandidate(db, candidateId, {
        filePath: toDataRef(outputPath),
        remoteSubmitted: false,
      });
    }
    transitionTrackGeneration(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      trackId,
      "succeed",
    );
    // D-012/D-014: only a single-shot result can be assessed as the track film
    // here; a multi-shot composite is assembled locally from already dispatched
    // shots and carries no frozen provider snapshot to bind evidence to, so it
    // keeps waiting for the admission/selection owner. Track success never
    // implies a selected candidate.
    if (generatedCandidate?.singleShot) {
      const finalCandidate = generatedCandidate;
      const candidateRow = db
        .select({
          generationSnapshotRef: videoCandidates.generationSnapshotRef,
          inputFingerprint: videoCandidates.inputFingerprint,
        })
        .from(videoCandidates)
        .where(eq(videoCandidates.id, finalCandidate.id))
        .get();
      const assessed = await assessGeneratedCandidate(db, {
        projectId: task.projectId,
        candidateKind: "video_candidate",
        candidateId: finalCandidate.id,
        mediaKind: "video",
        mediaPath: finalCandidate.filePath,
        durationSec: finalCandidate.durationSec,
        generationSnapshotRef: candidateRow?.generationSnapshotRef ?? null,
        inputFingerprint: candidateRow?.inputFingerprint ?? null,
        subjects: continuityQualitySubjects(db, task.projectId, continuity.value.manifest),
        wiring: continuityWiring,
      });
      recordContinuitySelectionAudit({
        candidateId: finalCandidate.id,
        targetKind: "video_track",
        gateStatus: assessed.gate?.status ?? null,
        evaluationStatus: assessed.evaluationStatus,
        stale: assessed.gate?.stale ?? false,
        selectable: assessed.selectable,
      });
      if (assessed.selectable) {
        const updated = updateTrack(
          db,
          { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
          trackId,
          { selectedCandidateId: finalCandidate.id },
        );
        if (!updated.ok) {
          recordContinuitySelectionAudit({
            candidateId: finalCandidate.id,
            targetKind: "video_track",
            gateStatus: assessed.gate?.status ?? null,
            evaluationStatus: assessed.evaluationStatus,
            stale: assessed.gate?.stale ?? false,
            selectable: false,
          });
        }
      }
    }
  } catch (err) {
    const currentCandidate = candidateId
      ? db
          .select({ remoteJobId: videoCandidates.remoteJobId })
          .from(videoCandidates)
          .where(eq(videoCandidates.id, candidateId))
          .get()
      : null;
    if (signal?.aborted) {
      if (candidateId && currentCandidate?.remoteJobId) {
        markVideoRemoteAwaitingRecovery(db, {
          candidateId,
          state: "abandoned_pending",
          reason: "Local task was cancelled after the remote API accepted the video job.",
        });
      } else if (candidateId) {
        discardVideoCandidate(db, candidateId);
      }
      transitionTrackGeneration(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        trackId,
        "cancel",
      );
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    if (candidateId && currentCandidate?.remoteJobId && /timed out/i.test(reason)) {
      markVideoRemoteAwaitingRecovery(db, {
        candidateId,
        state: "remote_pending",
        reason,
      });
    } else if (candidateId) {
      failVideoCandidate(db, candidateId, reason);
    }
    transitionTrackGeneration(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      trackId,
      "fail",
      { failureReason: reason },
    );
    throw err;
  }
}

/* ── creation-home generation (首页会话式生成与项目选择 D-007/D-022/D-025) ─
 *
 * ONE worker type executes creation-home requests for BOTH scopes: the
 * request transaction (T021) already froze the recipe, every input media
 * version, the capability snapshot and the chosen provider profile, so this
 * worker never re-resolves a model from the task row and never reads a
 * client-supplied projectId — ownership is derived from the request's scope
 * row (D-022: creation_scopes is the only scope owner). Dispatch goes through
 * the same provider adapter registry and Data Root as every legacy worker;
 * there is no second dispatcher, recovery loop or billing owner here.
 *
 * Event projection (D-025): the state transitions below already append their
 * canonical events (dispatching/queued/running/failed/cancelled/completed) —
 * the worker only appends extra events for what has no transition of its own
 * (late_result). Every terminal task outcome is therefore reproducible from
 * the generation_events table alone.
 */

/** Adapter registry view: frozen profile providerId → vendor transport. */
const CREATION_VIDEO_TRANSPORT_BY_PROVIDER: Record<string, VendorVideoTransport | undefined> = {
  "hailuo-minimax": "minimax_video",
  "seedance-volcengine": "seedance_ark",
  vidu: "vidu_video",
  "wan-dashscope": "dashscope_video",
};

const CREATION_POLL_INTERVAL_MS = 5_000;
const CREATION_POLL_BUDGET_MS = 8 * 60_000;

export interface CreationGenerationWorkerOptions {
  /** Outbound transport fetch; tests inject a fake. Defaults to policy fetch. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Grace period between two poll rounds. */
  pollIntervalMs?: number;
  /** Wall-clock budget for the whole polling phase. */
  pollBudgetMs?: number;
  /** Invoked once the provider receipt is durable (frees the scheduling slot). */
  onProviderSubmitted?: (remoteJobId: string) => void;
}

/**
 * Failure the TaskCenter must never auto-retry: re-running could submit a
 * second PAID provider job (unknown submission outcome, terminal attempt,
 * unwired modality). D-025 makes a retry a NEW attempt row owned by the
 * generations API (C-005), not by TaskCenter's retry counter.
 */
class CreationGenerationPermanentError extends Error {
  readonly retry = { retry: false as const };

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CreationGenerationPermanentError";
  }
}

function videoMediaTypeForRef(ref: string): string {
  const lower = ref.toLowerCase();
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  return "video/mp4";
}

function imageMediaTypeForRef(ref: string): string {
  const lower = ref.toLowerCase();
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "image/png";
}

/** Creation recipe modes are wire modes except request-level lineage ones. */
const CREATION_WIRE_MODE: Record<GenerationRecipe["mode"], VideoJobParams["mode"] | undefined> = {
  text: "text",
  first: "first",
  last: "last",
  first_last: "first_last",
  reference: "reference",
  edit: "edit",
  extend: "extend",
  // Regenerate is request-level lineage (a fresh job for the same frozen
  // recipe), not a vendor wire mode: the inputs carry the generation.
  regenerate: undefined,
};

/** Recipe input roles (GenerationInputRole) → GenerationIntent material roles
 * (SlotRole) — the local ComfyUI dispatch path speaks SlotRole directly (see
 * comfyClient.ts), while the frozen recipe still speaks GenerationInputRole. */
const CREATION_INPUT_ROLE_TO_SLOT_ROLE: Record<GenerationRecipe["inputs"][number]["role"], string> =
  {
    first_frame: "first_frame",
    last_frame: "last_frame",
    reference_image: "identity_ref",
    reference_video: "motion_video",
    reference_audio: "audio_reference",
    // Edit/extend are not offered by the local ComfyUI profiles today (see
    // COMFYUI_LOCAL_GENERATION_PROFILES) — this mapping only exists so a
    // structurally valid recipe never throws on an unreached branch.
    edit_target: "identity_ref",
  };

/**
 * Compile the frozen recipe into a `GenerationIntent` for the LOCAL ComfyUI
 * dispatch path (resolveJobProviderForOwner + dispatchJob) — the same intent
 * shape and the same materialization the legacy project image/video workers
 * already use. Works for both modalities, unlike `compileCreationVideoParams`
 * (vendor-only).
 */
function compileCreationGenerationIntent(
  db: MarkArtLandDb,
  recipe: GenerationRecipe,
): GenerationIntent {
  const material: { role: string; value: string }[] = [];
  for (const input of recipe.inputs) {
    const version = db
      .select({ dataRef: mediaAssetVersions.dataRef })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    if (!version) {
      throw new CreationGenerationPermanentError(
        "input_version_missing",
        `generation input media version is gone: ${input.mediaVersionId}`,
      );
    }
    material.push({
      role: CREATION_INPUT_ROLE_TO_SLOT_ROLE[input.role],
      value: materializeForProvider(version.dataRef),
    });
  }
  const output = recipe.modality === "video" ? recipe.output.video : recipe.output.image;
  return GenerationIntentSchema.parse({
    modality: recipe.modality,
    content: { text: recipe.prompt.text, negative: recipe.prompt.negative },
    material,
    aspect: "aspect" in output && output.aspect !== "adaptive" ? output.aspect : null,
    durationSec: recipe.modality === "video" ? recipe.output.video.durationSec : null,
    resolution: output.resolution,
    // D-005: explicit controls ride the intent — the frozen seed reaches the
    // sampler inputs and the frame-rate policy reaches the graph injection,
    // instead of being dropped at compile time.
    seed: recipe.controls.seed ?? null,
    frameRatePolicy: recipe.modality === "video" ? recipe.output.video.frameRatePolicy : null,
  });
}

/**
 * Compile the frozen recipe into vendor params: mode passes through, inputs
 * are assembled strictly by role, and every reference goes through the Data
 * Root's provider-bound materialization (never a signed URL, never a raw
 * storage path). No provider-name branching — vendor differences stay in the
 * transport layer.
 */
function compileCreationVideoParams(
  db: MarkArtLandDb,
  recipe: GenerationRecipe,
  wireModelName: string,
  requestKey: string,
  supportsNegativePrompt: boolean,
): VideoJobParams {
  if (recipe.modality !== "video") {
    throw new CreationGenerationPermanentError(
      "modality_unsupported",
      `creation worker cannot compile a ${recipe.modality} recipe as video`,
    );
  }
  const output = recipe.output.video;
  let firstFrame: string | undefined;
  let lastFrame: string | undefined;
  let sourceVideo: string | undefined;
  const referenceImages: { url: string; role: string }[] = [];
  const referenceVideos: { url: string; role?: string }[] = [];
  const referenceAudios: { url: string; role?: string }[] = [];
  for (const input of recipe.inputs) {
    const version = db
      .select({ dataRef: mediaAssetVersions.dataRef, mediaKind: mediaAssetVersions.mediaKind })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    if (!version) {
      throw new CreationGenerationPermanentError(
        "input_version_missing",
        `generation input media version is gone: ${input.mediaVersionId}`,
      );
    }
    const ref = materializeForProvider(version.dataRef);
    switch (input.role) {
      case "first_frame":
        firstFrame = ref;
        break;
      case "last_frame":
        lastFrame = ref;
        break;
      case "reference_image":
        referenceImages.push({ url: ref, role: "reference_image" });
        break;
      case "reference_video":
        referenceVideos.push({ url: ref });
        break;
      case "reference_audio":
        referenceAudios.push({ url: ref });
        break;
      case "edit_target":
        // Edit/extend: the video being edited is the source video (distinct
        // from style/motion references); an image edit target rides the
        // first-frame slot as the image condition.
        if (version.mediaKind === "video") sourceVideo = ref;
        else firstFrame = firstFrame ?? ref;
        break;
    }
  }
  if (recipe.mode === "regenerate" && sourceVideo) {
    // Regenerate over a video source would silently drop the source at the
    // wire layer (edit/extend modes own source_video) — fail loudly instead;
    // the C-005/T028 recipe mapping decides the real wire mode.
    throw new CreationGenerationPermanentError(
      "regenerate_video_source_unwired",
      "regenerate over a video source needs the C-005 edit/extend recipe mapping (T028)",
    );
  }
  return {
    modelName: wireModelName,
    prompt: recipe.prompt.text,
    // D-016: forward the negative prompt only when the model declares the
    // capability — otherwise the user's input would be silently dropped.
    ...(recipe.prompt.negative && supportsNegativePrompt
      ? { negativePrompt: recipe.prompt.negative }
      : {}),
    ...(firstFrame ? { firstFrame } : {}),
    ...(lastFrame ? { lastFrame } : {}),
    ...(referenceImages.length > 0 ? { referenceImages } : {}),
    ...(referenceVideos.length > 0 ? { referenceVideos } : {}),
    ...(referenceAudios.length > 0 ? { referenceAudios } : {}),
    ...(sourceVideo ? { sourceVideo } : {}),
    mode: CREATION_WIRE_MODE[recipe.mode],
    // Idempotency key: recovery can query the provider by attempt id instead
    // of ever submitting the same paid job twice (D-025).
    requestKey,
    durationSec: output.durationSec,
    resolution: output.resolution,
    aspect: output.aspect,
    generateAudio: output.audioIntent === "native",
  };
}

/**
 * Execute one frozen creation-home generation request (C-005 worker side).
 * The task payload carries `{ requestId, attemptId }`; everything else —
 * scope, owner, recipe, provider — is read from the frozen request/attempt
 * rows. Billing is deliberately NOT wired here: `withCreditCharge` resolves
 * the ledger owner from the projects table, which a private scope does not
 * have — the billing assembly belongs to the generations API (C-005/T028).
 * The attempt still carries its stable `billingReference` so that assembly
 * and any reconciliation can settle without re-quoting.
 */
export async function runCreationGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
  options: CreationGenerationWorkerOptions = {},
): Promise<void> {
  const payload = task.payload as { requestId?: unknown; attemptId?: unknown } | undefined;
  if (!payload || typeof payload.requestId !== "string" || typeof payload.attemptId !== "string") {
    throw new CreationGenerationPermanentError(
      "payload_invalid",
      "creation_generation_payload_invalid: expected { requestId, attemptId }",
    );
  }
  const request = db
    .select()
    .from(generationRequests)
    .where(eq(generationRequests.id, payload.requestId))
    .get();
  if (!request) {
    throw new CreationGenerationPermanentError(
      "request_not_found",
      `generation_request_not_found: ${payload.requestId}`,
    );
  }
  const attempt = db
    .select()
    .from(generationAttempts)
    .where(
      and(
        eq(generationAttempts.id, payload.attemptId),
        eq(generationAttempts.requestId, request.id),
      ),
    )
    .get();
  if (!attempt) {
    throw new CreationGenerationPermanentError(
      "attempt_not_found",
      `generation_attempt_not_found: ${payload.attemptId}`,
    );
  }
  const scope = db
    .select()
    .from(creationScopes)
    .where(eq(creationScopes.id, request.scopeId))
    .get();
  if (!scope) {
    throw new CreationGenerationPermanentError(
      "scope_not_found",
      `creation_scope_not_found: ${request.scopeId}`,
    );
  }
  // Owner of the produced media versions and of the credential tier: the
  // private user, or the project owner resolved exactly like every other
  // project dispatch — never a client-supplied id (D-022).
  const ownerUserId =
    scope.kind === "private"
      ? scope.ownerUserId
      : resolveOwnerIdForProject(db, scope.projectId ?? "");
  if (!ownerUserId) {
    throw new CreationGenerationPermanentError(
      "owner_unresolvable",
      `creation_owner_unresolvable: ${scope.id}`,
    );
  }
  // Terminal attempts never re-enter the provider path: a retry is a NEW
  // attempt row created by the generations API (D-025).
  if (["succeeded", "failed", "cancelled"].includes(attempt.state)) {
    throw new CreationGenerationPermanentError(
      "attempt_terminal",
      `generation attempt ${attempt.id} already ${attempt.state}`,
    );
  }

  const outputs = db
    .select({ ordinal: generationRequestOutputs.ordinal })
    .from(generationRequestOutputs)
    .where(
      and(
        eq(generationRequestOutputs.requestId, request.id),
        eq(generationRequestOutputs.attemptId, attempt.id),
      ),
    )
    .all();
  const failAttempt = (errorCode: string, errorMessage: string) => {
    for (const output of outputs) {
      failGenerationOutput(db, {
        requestId: request.id,
        attemptId: attempt.id,
        ordinal: output.ordinal,
        reason: errorMessage,
      });
    }
    transitionGenerationAttempt(db, attempt.id, {
      state: "failed",
      errorCode,
      errorMessage,
    });
    settleGenerationRequestOutputs(db, request.id);
  };

  /** Download into the Data Root, then create the immutable version + output. */
  const materializeOutput = async (
    remoteUrl: string,
    allowedOrigins: string[],
    lateResult: boolean,
    hasNativeAudio: boolean,
    upscaleTo?: string,
  ): Promise<void> => {
    let storedRef = await storeRemoteAsset(db, remoteUrl, "videos", signal, allowedOrigins);
    if (upscaleTo) {
      // Local 2K 高清: native render + ffmpeg upscale (creationHdUpscale.ts).
      // A failed upscale never discards the finished render — the native
      // output is delivered and the reason is recorded for the timeline.
      try {
        storedRef = await upscaleCreationVideo(storedRef, upscaleTo);
      } catch (error) {
        appendGenerationEvent(db, request.id, "hd_upscale_failed", {
          attemptId: attempt.id,
          resolution: upscaleTo,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const bytes = await readFile(materializeForProvider(storedRef));
    const version = materializeMediaVersion(db, {
      ownerUserId,
      dataRef: storedRef,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      mediaKind: "video",
      mediaType: videoMediaTypeForRef(storedRef),
    });
    // A different task-center instance can cancel while download/read awaits,
    // without aborting this worker's signal. Read the persisted terminal state
    // at the point the bytes become a candidate (shared local/cloud path).
    const resultIsLate =
      lateResult ||
      signal?.aborted ||
      db
        .select({ state: generationAttempts.state })
        .from(generationAttempts)
        .where(eq(generationAttempts.id, attempt.id))
        .get()?.state === "cancelled";
    const complete = completeGenerationOutput(db, {
      requestId: request.id,
      attemptId: attempt.id,
      ordinal: 0,
      mediaVersionId: version.id,
      hasNativeAudio,
      lateResult: resultIsLate,
    });
    if (!complete.ok) {
      if (complete.kind === "output_terminal") {
        // Idempotent delivery: a previous execution already materialized this
        // output (crash between complete and settle). The result exists —
        // finalize the attempt instead of failing a delivered output, and
        // never append a duplicate candidate/late_result event.
        return;
      }
      throw new CreationGenerationPermanentError(
        "output_not_completable",
        `generation output could not be completed: ${complete.kind}`,
      );
    }
    if (resultIsLate) {
      // D-025: a late arrival is its own event; the request state machine is
      // never rewritten (cancelled stays cancelled, no re-settlement).
      appendGenerationEvent(db, request.id, "late_result", {
        attemptId: attempt.id,
        outputId: complete.outputId,
        ordinal: 0,
        mediaVersionId: complete.mediaVersionId,
      });
    }
  };

  const recipe: GenerationRecipe = GenerationRecipeSchema.parse(request.recipe);

  // Local ComfyUI dispatch (image AND video) and cloud image dispatch (the
  // openai_image surface — Ark Seedream, 20260926): the same connection
  // resolution the legacy project pages already use
  // (resolveJobProviderForOwner + dispatchJob, see workers.ts above) — not the
  // vendor REST poll machinery below, which only ever serves cloud VIDEO
  // providers and never supported image at all.
  if (attempt.providerId === "comfyui" || recipe.modality === "image") {
    if (signal?.aborted) {
      transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
      throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
    }
    transitionGenerationAttempt(db, attempt.id, { state: "dispatching" });
    try {
      const pinnedModelName =
        typeof attempt.wireSummary?.modelName === "string" ? attempt.wireSummary.modelName : null;
      if (attempt.providerId === "comfyui") {
        // D-004: verify the frozen workflow summary BEFORE any provider call —
        // a re-registered or swapped workflow must never silently execute
        // against a request frozen on the previous content. Legacy attempts
        // without a frozen hash are still pinned by their model name: a dead
        // binding is a typed failure, never a silent fallback to the latest row.
        const parsedPin = pinnedModelName ? COMFY_MODEL_WORKFLOW_RE.exec(pinnedModelName) : null;
        const frozenWorkflowHash =
          typeof attempt.wireSummary?.workflowHash === "string"
            ? attempt.wireSummary.workflowHash
            : null;
        const frozenWorkflowId =
          typeof attempt.wireSummary?.workflowId === "string"
            ? attempt.wireSummary.workflowId
            : null;
        const pinnedWorkflowId = frozenWorkflowId ?? parsedPin?.[2] ?? null;
        if (pinnedWorkflowId) {
          const pinned = db
            .select({ json: comfyApiFiles.json })
            .from(comfyApiFiles)
            .where(eq(comfyApiFiles.id, pinnedWorkflowId))
            .get();
          if (!pinned) {
            throw new CreationGenerationPermanentError(
              "workflow_binding_missing",
              `workflow_binding_missing: pinned workflow ${pinnedWorkflowId} no longer exists — re-register it or re-select in Settings → ComfyUI`,
            );
          }
          if (frozenWorkflowHash) {
            if (createHash("sha256").update(pinned.json).digest("hex") !== frozenWorkflowHash) {
              throw new CreationGenerationPermanentError(
                "workflow_binding_stale",
                `workflow_binding_stale: frozen workflow ${pinnedWorkflowId} changed since submission — re-select it in Settings → ComfyUI`,
              );
            }
          }
        }
      }
      const resolved = resolveJobProviderForOwner(
        db,
        ownerUserId,
        recipe.modality,
        pinnedModelName,
      );
      if (
        attempt.providerId !== "comfyui" &&
        pinnedModelName &&
        resolved.modelName !== pinnedModelName
      ) {
        // D-004 for cloud image: the frozen model must still be served by an
        // enabled connection — the resolver would otherwise fall back to the
        // first enabled image provider silently.
        throw new CreationGenerationPermanentError(
          "model_binding_missing",
          `model_binding_missing: frozen image model ${pinnedModelName} is no longer served by an enabled connection — re-select it in the composer`,
        );
      }
      const intent = compileCreationGenerationIntent(db, recipe);
      transitionGenerationAttempt(db, attempt.id, { state: "polling" });
      const slots = db
        .select()
        .from(generationRequestOutputs)
        .where(
          and(
            eq(generationRequestOutputs.requestId, request.id),
            eq(generationRequestOutputs.attemptId, attempt.id),
          ),
        )
        .orderBy(asc(generationRequestOutputs.ordinal))
        .all();
      if (attempt.state !== "created" && slots.every((slot) => slot.state === "placeholder")) {
        // Older workers did not persist per-slot submission boundaries. Their
        // polling state cannot prove that a remote job was never submitted.
        throw new CreationGenerationPermanentError(
          "submission_outcome_unknown",
          "Previous submission outcome is unknown; check the provider before retrying",
        );
      }
      for (const slot of slots) {
        const cancelled =
          signal?.aborted ||
          db
            .select({ state: generationAttempts.state })
            .from(generationAttempts)
            .where(eq(generationAttempts.id, attempt.id))
            .get()?.state === "cancelled";
        if (cancelled) {
          transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
          throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
        }
        if (["ready", "failed", "quarantined", "deleted"].includes(slot.state)) continue;
        if (slot.state === "materializing") {
          // This persisted boundary survived an interrupted execution. Without
          // a local provider receipt, redispatch could duplicate a remote job.
          failGenerationOutput(db, {
            requestId: request.id,
            attemptId: attempt.id,
            ordinal: slot.ordinal,
            reason: "Previous submission outcome is unknown; check the provider before retrying",
          });
          continue;
        }
        const outputKey = { requestId: request.id, attemptId: attempt.id, ordinal: slot.ordinal };
        if (!claimGenerationOutput(db, outputKey)) continue;
        try {
          const resultPath = await dispatchJob(
            db,
            resolved,
            recipe.modality,
            intent,
            signal,
            // A batch still has more submissions to make; retain capacity
            // until its final slot has been submitted.
            slot.ordinal === slots[slots.length - 1]?.ordinal
              ? options.onProviderSubmitted
              : undefined,
          );
          if (recipe.modality === "video") {
            await materializeOutput(
              resultPath,
              [],
              false,
              true,
              LOCAL_UPSCALED_TIERS.has(recipe.output.video.resolution)
                ? recipe.output.video.resolution
                : undefined,
            );
          } else {
            // 20260926 图片规格对齐即梦: every K tier (1.5K/2K/4K) is the
            // native ~1 MP render + ffmpeg still upscale to the tier's real
            // short edge. A failed upscale never discards the finished render
            // — the native output is delivered and the reason recorded.
            let imageDataRef = resultPath;
            const imageResolution =
              recipe.modality === "image" ? recipe.output.image.resolution : null;
            if (imageResolution && LOCAL_UPSCALED_IMAGE_TIERS.has(imageResolution)) {
              try {
                imageDataRef = await upscaleCreationImage(resultPath, imageResolution);
              } catch (error) {
                appendGenerationEvent(db, request.id, "hd_upscale_failed", {
                  attemptId: attempt.id,
                  resolution: imageResolution,
                  reason: error instanceof Error ? error.message : String(error),
                });
              }
            }
            const bytes = await readFile(materializeForProvider(imageDataRef));
            const version = materializeMediaVersion(db, {
              ownerUserId,
              dataRef: imageDataRef,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              byteLength: bytes.byteLength,
              mediaKind: "image",
              mediaType: imageMediaTypeForRef(imageDataRef),
            });
            const lateResult =
              signal?.aborted ||
              db
                .select({ state: generationAttempts.state })
                .from(generationAttempts)
                .where(eq(generationAttempts.id, attempt.id))
                .get()?.state === "cancelled";
            const complete = completeGenerationOutput(db, {
              ...outputKey,
              mediaVersionId: version.id,
              hasNativeAudio: false,
              lateResult,
            });
            if (!complete.ok && complete.kind !== "output_terminal") {
              throw new CreationGenerationPermanentError(
                "output_not_completable",
                `generation output could not be completed: ${complete.kind}`,
              );
            }
            if (lateResult && complete.ok)
              appendGenerationEvent(db, request.id, "late_result", {
                attemptId: attempt.id,
                outputId: complete.outputId,
                ordinal: slot.ordinal,
                mediaVersionId: version.id,
              });
          }
        } catch (error) {
          if (
            signal?.aborted ||
            db
              .select({ state: generationAttempts.state })
              .from(generationAttempts)
              .where(eq(generationAttempts.id, attempt.id))
              .get()?.state === "cancelled"
          ) {
            transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
            throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
          }
          failGenerationOutput(db, {
            ...outputKey,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (
        signal?.aborted ||
        db
          .select({ state: generationAttempts.state })
          .from(generationAttempts)
          .where(eq(generationAttempts.id, attempt.id))
          .get()?.state === "cancelled"
      ) {
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
      }
      const ready = db
        .select({ id: generationRequestOutputs.id })
        .from(generationRequestOutputs)
        .where(
          and(
            eq(generationRequestOutputs.attemptId, attempt.id),
            eq(generationRequestOutputs.state, "ready"),
          ),
        )
        .get();
      if (!ready) throw new Error("All generation outputs failed");
      transitionGenerationAttempt(db, attempt.id, { state: "succeeded" });
      settleGenerationRequestOutputs(db, request.id);
      return;
    } catch (error) {
      if (
        signal?.aborted ||
        db
          .select({ state: generationAttempts.state })
          .from(generationAttempts)
          .where(eq(generationAttempts.id, attempt.id))
          .get()?.state === "cancelled"
      ) {
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
      }
      const message = error instanceof Error ? error.message : String(error);
      failAttempt("local_dispatch_failed", message);
      throw new CreationGenerationPermanentError("local_dispatch_failed", message);
    }
  }

  // After the branch above every image attempt has returned or thrown: what
  // remains is video-only, dispatched through the vendor REST poll machinery.
  const transport = CREATION_VIDEO_TRANSPORT_BY_PROVIDER[attempt.providerId];
  // The definition is resolved for the attempt's OWN user (D-005), so a
  // personal connection that serves video runs here too. A definition the
  // attempt's user cannot see resolves to null and fails closed below.
  const def = findVisibleProviderDefinition(db, ownerUserId, attempt.providerId);
  if (!transport || !def) {
    const message = `creation_generation_provider_unsupported: ${attempt.providerId} has no vendor video transport`;
    failAttempt("provider_unsupported", message);
    throw new CreationGenerationPermanentError("provider_unsupported", message);
  }
  const tiered = resolveProviderConfigForOwner(db, def.id, ownerUserId);
  if (!tiered) {
    const message = `creation_generation_provider_disabled: enable ${def.id} in Settings → Model Connections`;
    failAttempt("provider_unavailable", message);
    throw new CreationGenerationPermanentError("provider_unavailable", message);
  }
  const config = hydrateProviderConfig(tiered.config);
  const modelDef = def.models.find(
    (candidate): candidate is Extract<ModelDef, { kind: "video" }> =>
      candidate.kind === "video" && candidate.modelName === attempt.wireSummary?.modelName,
  );
  const wireModelName =
    typeof attempt.wireSummary?.modelName === "string"
      ? attempt.wireSummary.modelName
      : (modelDef?.modelName ?? def.id);
  const allowedOrigins = [new URL(providerBaseUrl(def, config, modelDef)).origin];
  const fetchImpl = options.fetchImpl ?? providerPolicyFetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = options.pollIntervalMs ?? CREATION_POLL_INTERVAL_MS;
  const pollDeadline = Date.now() + (options.pollBudgetMs ?? CREATION_POLL_BUDGET_MS);

  const pollOnce = async (remoteJobId: string): Promise<VendorPollResult> =>
    pollVendorVideoJob(transport, def, config, remoteJobId, {
      fetchImpl,
      signal,
      modelName: wireModelName,
    });

  /** Poll an already-accepted remote job until a terminal outcome lands. */
  const pollPhase = async (remoteJobId: string): Promise<void> => {
    for (;;) {
      if (signal?.aborted) {
        // Local cancellation: the remote job keeps running (it is not reaped
        // here — recovery decides), but this attempt settles cancelled.
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        throw new Error("cancelled");
      }
      let result: VendorPollResult;
      try {
        result = await pollOnce(remoteJobId);
      } catch (error) {
        // Transient poll errors keep retrying within the budget: the job is
        // already submitted and paid — giving up early would strand it.
        if (Date.now() >= pollDeadline) throw error;
        await sleep(pollIntervalMs);
        continue;
      }
      if (result.state === "running") {
        if (Date.now() >= pollDeadline) {
          // The attempt stays non-terminal ("polling") and its provider
          // receipt stays resumable; only this execution gives up.
          throw new Error(
            `creation_poll_timeout: attempt ${attempt.id} remote job ${remoteJobId} still running`,
          );
        }
        await sleep(pollIntervalMs);
        continue;
      }
      if (result.state === "succeeded") {
        if (!result.resultUrl) {
          failAttempt("poll_missing_url", "provider reported success without a result URL");
          throw new CreationGenerationPermanentError(
            "poll_missing_url",
            `remote job ${remoteJobId} succeeded without a result URL`,
          );
        }
        await materializeOutput(
          result.resultUrl,
          allowedOrigins,
          false,
          result.hasNativeAudio ?? false,
        );
        transitionGenerationAttempt(db, attempt.id, { state: "succeeded" });
        settleGenerationRequestOutputs(db, request.id);
        return;
      }
      if (result.state === "cancelled") {
        // Vendor-side cancellation. A completion can race past the cancel
        // marker (upload already finished), so confirm once before finalizing
        // — a late success is materialized as an unselected candidate with
        // lateResult (D-025) and NEVER moves the request out of cancelled.
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        await sleep(pollIntervalMs);
        const confirm = await pollOnce(remoteJobId);
        if (confirm.state === "succeeded" && confirm.resultUrl) {
          await materializeOutput(
            confirm.resultUrl,
            allowedOrigins,
            true,
            confirm.hasNativeAudio ?? false,
          );
          return;
        }
        throw new CreationGenerationPermanentError(
          "vendor_cancelled",
          `remote job ${remoteJobId} was cancelled by the provider`,
        );
      }
      // failed / expired
      const reason = result.error ?? `provider reported ${result.state}`;
      failAttempt(`provider_${result.state}`, reason);
      throw new CreationGenerationPermanentError(
        `provider_${result.state}`,
        `remote job ${remoteJobId} failed: ${reason}`,
      );
    }
  };

  // A provider receipt means the job is ALREADY submitted (resumed task or
  // recovered execution): resume polling, never dispatch again.
  if (attempt.remoteJobId) {
    transitionGenerationAttempt(db, attempt.id, { state: "polling" });
    await pollPhase(attempt.remoteJobId);
    return;
  }
  if (attempt.state !== "created") {
    // dispatching/acceptance_unknown without a receipt: the vendor may have
    // accepted the request. Automatic re-dispatch is forbidden (duplicate
    // charge risk) — recovery is an explicit provider lookup (C-005/T028).
    throw new CreationGenerationPermanentError(
      "submission_outcome_unknown",
      `generation attempt ${attempt.id} is ${attempt.state} without a provider receipt; recover via provider lookup before any retry`,
    );
  }

  const params = compileCreationVideoParams(
    db,
    recipe,
    wireModelName,
    attempt.id,
    modelDef?.supportsNegativePrompt ?? false,
  );
  transitionGenerationAttempt(db, attempt.id, { state: "dispatching" });

  // Billing is intentionally NOT wrapped here: withCreditCharge resolves the
  // ledger owner from the projects table, which a private scope does not
  // have. The stable billingReference is still persisted on acceptance so the
  // C-005 assembly can reserve/settle without re-quoting (see test note).
  const billingReference = `creation:${request.id}:${attempt.id}`;
  const outcome = await submitVendorVideoJob(transport, def, config, params, {
    fetchImpl,
    signal,
  });
  if (outcome.state === "accepted") {
    transitionGenerationAttempt(db, attempt.id, {
      state: "accepted",
      remoteJobId: outcome.jobId,
      billingReference,
    });
    if (shouldReleaseSchedulingSlotAfterProviderSubmission(def.id)) {
      options.onProviderSubmitted?.(outcome.jobId);
    }
    transitionGenerationAttempt(db, attempt.id, { state: "polling" });
    await pollPhase(outcome.jobId);
    return;
  }
  if (outcome.state === "submission_unknown") {
    // The vendor may have accepted: record the unknown boundary and stop.
    // Never re-submit from here — recovery queries the provider first.
    transitionGenerationAttempt(db, attempt.id, { state: "acceptance_unknown" });
    throw new CreationGenerationPermanentError(
      "vendor_submission_unknown",
      `video submission outcome is unknown (attempt ${attempt.id}); recover with provider lookup before retrying`,
    );
  }
  failAttempt(outcome.code, outcome.message);
  throw new CreationGenerationPermanentError(
    outcome.code,
    `provider rejected the submission: ${outcome.message}`,
  );
}

async function runVideoLipsync(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
): Promise<void> {
  const trackId = task.relatedObject?.id;
  if (!trackId) throw new Error("Task has no related video track");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error(`Video track not found: ${trackId}`);
  const audioAssetId =
    typeof task.payload.audioAssetId === "string" ? task.payload.audioAssetId : "";
  const audio = db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.projectId, task.projectId),
        eq(assets.id, audioAssetId),
        eq(assets.type, "audio"),
      ),
    )
    .get();
  if (!audio?.filePath) throw new Error("Lip sync audio asset is missing a file");
  const selectedId = track.selectedCandidateId;
  if (!selectedId) throw new Error("Select a succeeded video candidate before lip sync");
  if (
    typeof task.payload.expectedSelectedCandidateId === "string" &&
    task.payload.expectedSelectedCandidateId !== selectedId
  )
    throw new Error("Selected candidate changed; submit lip sync again");
  const source = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, task.projectId),
        eq(videoCandidates.id, selectedId),
        eq(videoCandidates.trackId, trackId),
      ),
    )
    .get();
  if (source?.state !== "succeeded" || !source.filePath)
    throw new Error("Selected video candidate is not ready for lip sync");

  const resolved = resolveJobProvider(db, task.projectId, "video", task.model ?? track.model);
  const model = resolved.def.models.find(
    (candidate): candidate is Extract<ModelDef, { kind: "video" }> =>
      candidate.kind === "video" && candidate.modelName === resolved.modelName,
  );
  if (!model?.supportsLipsync) throw new Error("Selected video model does not support lipsync");
  const maxDuration = Math.max(...model.durations, 0);
  if (track.durationSec > maxDuration)
    throw new Error(`Lip sync duration exceeds model limit of ${maxDuration} seconds`);

  const envelope = buildGenerationEnvelope(db, task.projectId, "video");
  const intent = GenerationIntentSchema.parse({
    modality: "video",
    content: { text: track.prompt, negative: envelope.negativeStyle ?? "" },
    material: [
      { role: "identity_ref", value: source.filePath },
      { role: "audio_follow", value: audio.filePath },
    ],
    request: { maxByRole: { identity_ref: 1, audio_follow: 1 } },
    durationSec: track.durationSec > 0 ? track.durationSec : null,
    aspect: envelope.aspect,
    resolution: envelope.resolution,
  });
  const durationSec = effectiveVideoDurationSec(resolved, intent);
  const resultUrl = await billedMediaDispatch(
    db,
    task,
    resolved,
    "video",
    { requestRef: `lipsync:${task.id}`, maxUnits: durationSec, actualUnits: () => durationSec },
    () => dispatchJob(db, resolved, "video", intent, signal, onProviderSubmitted),
  );
  recordVideoLipsyncCandidate(db, {
    projectId: task.projectId,
    trackId,
    taskId: task.id,
    filePath: resultUrl,
    durationSec: track.durationSec,
  });
  recordUnitUsage(db, {
    projectId: task.projectId,
    source: `task:${task.type}`,
    serviceKind: "video",
    providerId: resolved.def.id,
    model: resolved.modelName,
    units: durationSec,
  });
}

/* ── video prompt generation (pure reformat, no LLM) ──────────────────── */

async function runVideoPromptGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  videoAspectInstruction?: string | null,
): Promise<string | undefined> {
  const trackId = task.relatedObject?.id;
  if (!trackId) throw new Error("Task has no related video track");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error(`Video track not found: ${trackId}`);
  const reviewMode = task.payload.reviewMode === true;

  // Building the prompt makes the track busy; the enqueueing route sets
  // "queued", so clear the state back to "idle" once the prompt is ready (or
  // "failed" on error) — otherwise the track would stay busy forever and the
  // video-generation step could never start. reviewMode touches no track state.
  if (!reviewMode) {
    transitionTrackGeneration(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      trackId,
      "start",
    );
  }
  try {
    const prompt = await buildTrackVideoPrompt(db, task, track, videoAspectInstruction);
    if (!reviewMode) {
      transitionTrackGeneration(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        trackId,
        "interrupt",
        { failureReason: null },
      );
    }
    return prompt;
  } catch (err) {
    if (!reviewMode) {
      transitionTrackGeneration(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        trackId,
        "fail",
        { failureReason: err instanceof Error ? err.message : String(err) },
      );
    }
    throw err;
  }
}

type TrackShotFact = {
  desc: ReturnType<typeof VideoDescSchema.parse>;
  assetNames: string[];
  durationSec: number;
};

/** Formats that consume the LLM narrative layer. Every format is on by default;
 * list a format here only to opt it out of narrative synthesis (none today). */
function formatRequiresNarrative(_format: VideoPromptFormat): boolean {
  return true;
}

/** Compact, story-relevant facts for one shot — structured fields only, never
 * raw dialogue lines (no on-screen dialogue text leaks into the prompt). */
function shotFactLine(index: number, fact: TrackShotFact): string {
  const d = fact.desc;
  const parts = [
    fact.assetNames.length ? `subjects: ${fact.assetNames.join(", ")}` : "",
    d.scene ? `scene: ${d.scene}` : "",
    d.visual ? `visual: ${d.visual}` : "",
    d.shotSize ? `shot: ${d.shotSize}` : "",
    d.cameraMovement ? `camera: ${d.cameraMovement}` : "",
    d.characterAction ? `action: ${d.characterAction}` : "",
    d.emotion ? `emotion: ${d.emotion}` : "",
    d.lighting ? `lighting: ${d.lighting}` : "",
    d.soundEffects.length ? `sfx: ${d.soundEffects.join(", ")}` : "",
  ].filter(Boolean);
  return `Shot ${index + 1} (${fact.durationSec}s): ${parts.join("; ")}`;
}

/** Synthesize a coherent, fact-faithful narrative across a track's ordered
 * shots, anchored to the project's video visual style. Uses the project text
 * model; throws (does not degrade) when no text model is available or the model
 * returns nothing — the deterministic format layer alone is the regression we
 * are fixing, so a missing narrative must surface as a task failure. */
async function synthesizeTrackNarrative(
  db: MarkArtLandDb,
  projectId: string,
  input: { shots: TrackShotFact[]; styleText: string | null; totalDurationSec: number },
): Promise<string> {
  if (input.shots.length === 0) throw new Error("视频叙事合成缺少有序分镜事实");
  const model = defaultTextModelName(db, projectId);
  if (!model) throw new Error("视频叙事合成缺少可用文本模型，请先配置文本模型");

  const system = [
    "你是视频分镜叙事合成器。基于按顺序给出的分镜结构化事实，合成一段连贯、忠于事实的视频画面叙事，用于驱动视频模型。",
    "硬规则：严格按分镜顺序串联；只使用所给事实，不得新增分镜没有的角色、道具或情节；不得输出对白/字幕正文、水印、音乐或解释；输出纯文本叙事，不要 Markdown 围栏。",
  ].join("\n");
  const facts = input.shots.map((shot, i) => shotFactLine(i, shot)).join("\n");
  const messages: LlmCallInput["messages"] = [];
  if (input.styleText)
    messages.push({ role: "assistant", content: `视频视觉风格约束：${input.styleText}` });
  messages.push({
    role: "user",
    content: `总时长约 ${input.totalDurationSec}s。按顺序合成连贯画面叙事：\n${facts}`,
  });

  const llm = buildRecordingLlmClient(db, projectId, "task:video_prompt:narrative");
  const response = await llm.call({ system, messages, tools: [], model, purpose: "worker_text" });
  const text = response.text
    .trim()
    .replace(/^```[^\n]*\n?|\n?```$/g, "")
    .trim();
  if (!text) throw new Error("视频叙事合成返回空文本");
  return text;
}

/** Build a track's model-specific video prompt and persist gathered references.
 * Two layers: (1) an LLM narrative-synthesis pass turns the ordered storyboard
 * facts + project video style into a coherent, story-aware description (so the
 * video carries the plot the script/storyboard produced — design gap #5); then
 * (2) the deterministic per-row {@link buildVideoPrompt} format layer (the five
 * VideoPromptFormat contracts) is preserved verbatim. The caller owns the
 * track's busy/idle/failed state. */
async function buildTrackVideoPrompt(
  db: MarkArtLandDb,
  task: TaskRow,
  track: typeof videoTracks.$inferSelect,
  videoAspectInstruction?: string | null,
): Promise<string | undefined> {
  const trackId = track.id;
  // D-005: in reviewMode the formatter is read-only — compute the canonical
  // prompt, skip the track/reference writes, and hand the text to the caller
  // for the generation stream instead.
  const reviewMode = task.payload.reviewMode === true;

  // A track aggregates the ordered storyboard rows of its group; tracks
  // created before the join table existed fall back to the legacy 1:1 link.
  const memberIds = db
    .select({ storyboardId: videoTrackStoryboards.storyboardId })
    .from(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, trackId))
    .orderBy(asc(videoTrackStoryboards.order))
    .all()
    .map((m) => m.storyboardId);
  if (memberIds.length === 0 && track.storyboardId) memberIds.push(track.storyboardId);
  if (memberIds.length === 0) throw new Error("Track is not linked to any storyboard");

  const rows = memberIds.map((id) => {
    const row = db
      .select()
      .from(storyboards)
      .where(and(eq(storyboards.projectId, task.projectId), eq(storyboards.id, id)))
      .get();
    if (!row) throw new Error(`Storyboard not found: ${id}`);
    return row;
  });

  const resolved = resolveJobProvider(db, task.projectId, "video", task.model ?? track.model);
  const videoModel = resolved.def.models.find(
    (m) => m.kind === "video" && m.modelName === resolved.modelName,
  );
  const format = (
    videoModel && "promptFormat" in videoModel ? videoModel.promptFormat : "first_frame"
  ) as VideoPromptFormat;

  const totalDuration = rows.reduce((sum, row) => sum + (row.durationSec || 0), 0);
  const durationSec = totalDuration > 0 ? totalDuration : track.durationSec;
  const firstRow = rows[0];
  const lastRow = rows[rows.length - 1];
  const firstFramePath = firstRow?.imagePath ?? track.storyboardImagePath;
  const lastFramePath = (rows.length > 1 ? lastRow?.imagePath : null) ?? track.lastFrameImagePath;

  // Visual-style fragment prepended to each segment so video prompts carry the
  // project's look. Two layers, both optional: the art style's MANDATORY video
  // visual-style tags (the visual bible — Seedance's Chinese tags for that
  // format, otherwise the universal-English tags) anchor the medium (live-action
  // vs cel anime, etc.); the bound director style adds optional flavour on top.
  const videoTags = artStyleVideoTags(db, task.projectId);
  const artTags = format === "seedance_2" ? videoTags.seedanceCn : videoTags.english;
  const styleFragment =
    [artTags, directorStyleFragment(db, task.projectId), videoAspectInstruction]
      .filter(Boolean)
      .join(", ") || undefined;

  // One prompt segment per storyboard row, in track order; identity
  // references come from each row's ordered storyboard_assets join.
  const segments: string[] = [];
  const referenceImagePaths: string[] = [];
  const referencedAssetIds: string[] = [];
  const shotFacts: TrackShotFact[] = [];
  for (const row of rows) {
    const desc = VideoDescSchema.parse(row.videoDesc);
    const linkedAssetRefs =
      db
        .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
        .from(storyboardAssets)
        .where(eq(storyboardAssets.storyboardId, row.id))
        .orderBy(asc(storyboardAssets.order))
        .all() ?? [];
    const assetIds =
      linkedAssetRefs.length > 0 ? linkedAssetRefs.map((ref) => ref.assetId) : desc.assetIds;
    const catalog = assetMentionCatalog(db, row.projectId);
    const assetNames = assetIds.map(
      (id) => catalog.find((item) => item.assetId === id)?.name ?? id,
    );
    for (const id of assetIds) {
      if (!referencedAssetIds.includes(id)) referencedAssetIds.push(id);
    }
    for (const ref of storyboardReferenceMaterial(db, task.projectId, row.id).material) {
      if (!referenceImagePaths.includes(ref.value)) referenceImagePaths.push(ref.value);
    }
    shotFacts.push({ desc, assetNames, durationSec: row.durationSec || durationSec });
    const built = buildVideoPrompt(format, {
      desc,
      assetNames,
      durationSec: row.durationSec || durationSec,
      styleFragment,
      firstFramePath,
      lastFramePath,
      referenceImagePaths,
    });
    segments.push(built.prompt);
  }

  // Layer 1: LLM narrative synthesis — give the video the plot the storyboard
  // produced. On by default for every format (formatRequiresNarrative can opt a
  // format out). A configuration ABSENCE (no text model) cleanly falls back to
  // the deterministic format layer — video-only projects keep working. But once
  // a text model IS configured, a synthesis FAILURE throws: we do not silently
  // degrade a working setup back to plotless concatenation (design gap #5).
  const narrative =
    formatRequiresNarrative(format) && defaultTextModelName(db, task.projectId)
      ? await synthesizeTrackNarrative(db, task.projectId, {
          shots: shotFacts,
          styleText: styleFragment ?? null,
          totalDurationSec: durationSec,
        })
      : null;
  const prompt = encodePerShotPromptDocument({
    narrative,
    shots: segments.map((segment, index) => ({
      durationSec: rows[index]?.durationSec || durationSec,
      prompt: segment,
    })),
  });

  if (reviewMode) return prompt;

  updateTrack(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    trackId,
    {
      prompt,
      model: resolved.modelName,
      durationSec,
      storyboardImagePath: firstFramePath ?? track.storyboardImagePath,
      lastFrameImagePath: lastFramePath ?? track.lastFrameImagePath,
      referenceAssetIds: referencedAssetIds,
    },
  );

  // Persist the gathered inputs as normalized track references (audio
  // bindings are preserved — only visual references are rebuilt here).
  const refs = db
    .select()
    .from(videoTrackReferences)
    .where(
      and(
        eq(videoTrackReferences.videoTrackId, trackId),
        eq(videoTrackReferences.sourceKind, "audio"),
      ),
    )
    .orderBy(videoTrackReferences.order)
    .all()
    .map((ref) => ({ sourceKind: ref.sourceKind, sourceId: ref.sourceId, role: ref.role }));
  for (const [i, row] of rows.entries()) {
    if (!row.imagePath) continue;
    const role = i === 0 ? "first_frame" : i === rows.length - 1 ? "last_frame" : "reference_image";
    refs.push({ sourceKind: "storyboard_image", sourceId: row.id, role });
  }
  for (const assetId of referencedAssetIds) {
    refs.push({ sourceKind: "asset", sourceId: assetId, role: "reference_image" });
  }
  const replaced = replaceTrackReferences(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    trackId,
    refs,
  );
  if (!replaced.ok) throw new Error(replaced.code);
}

/* ── voice binding (deterministic matching, no LLM) ───────────────────── */

async function runVoiceBinding(db: MarkArtLandDb, task: TaskRow): Promise<void> {
  const assetId = task.relatedObject?.id;
  if (!assetId) throw new Error("Task has no related character asset");
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, task.projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) throw new Error(`Asset not found: ${assetId}`);

  updateAsset(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    assetId,
    { voiceBindState: "generating" },
  );
  try {
    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    const ttsModel = resolved.def.models.find(
      (m) => m.kind === "tts" && m.modelName === resolved.modelName,
    );
    const voices = ttsModel && "voices" in ttsModel ? ttsModel.voices : [];

    const bio = db
      .select()
      .from(characterBios)
      .where(and(eq(characterBios.projectId, task.projectId), eq(characterBios.name, asset.name)))
      .get();
    const voice = matchVoice(
      {
        name: asset.name,
        gender: bio?.gender ?? "",
        age: bio?.age ?? "",
        personality: bio?.personality ?? "",
        identity: bio?.identity ?? "",
        description: asset.description,
      },
      voices,
    );
    if (!voice) throw new Error("No suitable voice found in the enabled TTS provider");

    updateAsset(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      assetId,
      { voiceId: voice.voiceId, voiceBindState: "succeeded" },
    );
    createAudioBinding(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      {
        characterAssetId: assetId,
        ttsModel: resolved.modelName,
        voiceId: voice.voiceId,
        matchedOn: { gender: bio?.gender ?? "", age: bio?.age ?? "" },
        state: "succeeded",
      },
    );
  } catch (err) {
    updateAsset(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      assetId,
      { voiceBindState: "failed" },
    );
    throw err;
  }
}

/* ── dialogue TTS generation (synchronous speech provider) ────────────── */

/**
 * Synthesize a storyboard's `subtitle` line into a dialogue audio clip. The
 * voice is the bound voice of the storyboard's linked character (set by
 * voice_binding), falling back to a bio match and then the provider's first
 * voice. The result is stored locally and the storyboard's audio state machine
 * is driven generating → succeeded/failed.
 */
export async function runTtsGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  const storyboardId = task.relatedObject?.id;
  if (!storyboardId) throw new Error("Task has no related storyboard");
  const board = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, task.projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!board) throw new Error(`Storyboard not found: ${storyboardId}`);
  const text = board.subtitle.trim();
  if (!text) throw new Error("Storyboard has no subtitle line to voice");

  transitionStoryboardAudio(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    storyboardId,
    "start",
  );

  try {
    if (signal?.aborted) throw new Error("cancelled");
    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    if (resolved.def.transport !== "generic_tts") {
      throw new Error(
        `Provider ${resolved.def.id} cannot synthesize speech — enable a Generic TTS provider.`,
      );
    }
    const ttsModel = resolved.def.models.find(
      (m) => m.kind === "tts" && m.modelName === resolved.modelName,
    );
    const voices = ttsModel && "voices" in ttsModel ? ttsModel.voices : [];
    const voiceId = resolveStoryboardVoice(db, task.projectId, storyboardId, voices);
    if (!voiceId) throw new Error("No voice available — bind a voice or enable a TTS provider");

    const transport = createTtsTransport(
      resolved.def,
      {
        ...resolved.config,
        lastTestAt: null,
        lastTestOk: null,
      },
      providerPolicyFetch,
    );
    // Billed per character of the actually synthesized text; the local store
    // stays inside the billing boundary so a failed write keeps the
    // reservation pending instead of charging for lost audio.
    const { bytes, contentType } = await billedMediaDispatch(
      db,
      task,
      resolved,
      "tts",
      {
        requestRef: `tts:${task.id}:${storyboardId}`,
        maxUnits: text.length,
        actualUnits: () => text.length,
      },
      async () => {
        const synthesized = await transport.synthesize({
          text,
          voiceId,
          model: resolved.modelName,
        });
        if (signal?.aborted) throw new Error("cancelled");
        return synthesized;
      },
    );
    const filePath = storeBytes(db, bytes, "audio", contentType);

    transitionStoryboardAudio(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      storyboardId,
      "succeed",
      { audioPath: filePath },
    );
    recordMediaCandidate(db, {
      projectId: task.projectId,
      targetKind: "storyboard",
      targetId: storyboardId,
      mediaKind: "audio",
      filePath,
      state: "succeeded",
      prompt: text,
      model: resolved.modelName,
      select: true,
    });
    recordUnitUsage(db, {
      projectId: task.projectId,
      source: `task:${task.type}`,
      serviceKind: "tts",
      providerId: resolved.def.id,
      model: resolved.modelName,
      units: text.length,
    });
  } catch (err) {
    if (signal?.aborted) {
      transitionStoryboardAudio(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        storyboardId,
        "cancel",
      );
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    transitionStoryboardAudio(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      storyboardId,
      "fail",
      { audioError: reason },
    );
    recordMediaCandidate(db, {
      projectId: task.projectId,
      targetKind: "storyboard",
      targetId: storyboardId,
      mediaKind: "audio",
      filePath: null,
      state: "failed",
      errorReason: reason,
      prompt: text,
      model: task.model ?? null,
    });
    throw err;
  }
}

/**
 * Pick the voice id for a storyboard's dialogue: the bound voice of the first
 * linked character asset, then a deterministic bio match, then the first voice.
 */
function resolveStoryboardVoice(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
  voices: Parameters<typeof matchVoice>[1],
): string | undefined {
  const linkedAssetIds = db
    .select({ assetId: storyboardAssets.assetId })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
        eq(storyboardAssets.assetKind, "asset"),
      ),
    )
    .orderBy(asc(storyboardAssets.order))
    .all()
    .map((l) => l.assetId);
  const characters = linkedAssetIds
    .map((id) =>
      db
        .select()
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get(),
    )
    .filter((a): a is NonNullable<typeof a> => !!a && a.type === "character");

  for (const c of characters) {
    if (c.voiceId) return c.voiceId;
  }
  if (voices.length === 0) return undefined;
  const first = characters[0];
  if (first) {
    const bio = db
      .select()
      .from(characterBios)
      .where(and(eq(characterBios.projectId, projectId), eq(characterBios.name, first.name)))
      .get();
    const matched = matchVoice(
      {
        name: first.name,
        gender: bio?.gender ?? "",
        age: bio?.age ?? "",
        personality: bio?.personality ?? "",
        identity: bio?.identity ?? "",
        description: first.description,
      },
      voices,
    );
    if (matched) return matched.voiceId;
  }
  return voices[0]?.voiceId;
}

/* ── shared parsing helpers ───────────────────────────────────────────── */

/** Parse a JSON array out of model text, tolerating fences and surrounding prose. */
function parseJsonArray(text: string): Record<string, unknown>[] {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) {
    throw new Error(`Model response contained no JSON array: ${truncate(cleaned, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new Error(`Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) throw new Error("Result is not a JSON array");
  return parsed.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
}

function parseJsonObject(text: string): Record<string, unknown> {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new Error(`Model response contained no JSON object: ${truncate(cleaned, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new Error(`Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Result is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === "string" && value.trim()) return value.split(/[,、，]/).map((s) => s.trim());
  return [];
}

function clampScore(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(10, Math.max(0, n));
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Keep repair prompts bounded even when the original model ran to its limit. */
function repairResponseExcerpt(text: string): string {
  const maxChars = 24_000;
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.75));
  const tail = text.slice(-Math.floor(maxChars * 0.25));
  return `${head}\n\n[...truncated for bounded repair...]\n\n${tail}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
