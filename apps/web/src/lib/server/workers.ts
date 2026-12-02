/**
 * 任务中心的 worker 注册表：把 `tasks` 表里的异步任务真正跑起来，驱动关联对象的状态机并把结果落库。
 *
 * 数据通道：route / agent 工具 / worker 内部链式调用 → `TaskCenter.createOrReuseActive` 写任务行 →
 * 本文件注册的 worker 执行 → `taskTerminalEffects` 兜底终态副作用 → 任务中心 SSE 与页面。
 * 任务类型总览（按族）：
 *   长文本：`creative_document_generation`、`story_bible_generation`、
 *     `chapter_outline_generation`、`chapter_writing`、`chapter_event_extraction`、
 *     `prompt_generation`；
 *   资产：`asset_extraction`、`asset_feature_extraction`；
 *   媒体：`asset_image_generation`、`derived_asset_generation`、`storyboard_image_generation`、
 *     `image_flow_generation`、`video_generation`、`video_lipsync`、
 *     `tts_generation`、`voice_binding`、`creation_generation`；
 *   合成与交付：`video_composite`、`delivery_gate_check`、`export`、`production_operation`。
 * 并发模型：TaskCenter 按 provider 池限并发与速率；`schedulerPolicy.serialKey` 让同一媒体目标
 *   （`media:<媒体种类>:<projectId>:<目标类型>:<id>`）、同一提示词目标、同一部小说的章节写作、
 *   同一份创作文档同时只有一个写者。worker 不写任务状态、也不自行重试：失败直接抛错，由 TaskCenter
 *   按 `maxRetries`（默认 2）决定；带 `retry: { retry: false }` 的错误不重试（`export`、
 *   `creation_generation`、交付时间线这类会重复付费或不可重放的操作）。
 * 不变量：
 *   1. 每个 `TaskType` 都有 worker；未实现的场景类型注册抛错 worker，
 *      把无人消费的静默挂起变成可读失败；
 *   2. 媒体生成任务（图片 / 视频 / 对口型 / TTS）的 provider 调用都经 `billedMediaDispatch`，
 *      `withCreditCharge` 是唯一扣分边界；首页生成刻意不在 worker 里计费（见 `runCreationGeneration`）。
 *      模型与凭证按项目 owner 解析（个人连接 → 系统连接），不跨用户；
 *   3. 已提交到远端的作业以 attempt / candidate 上的远端回执为准，
 *      重跑只恢复轮询，不重复提交付费作业；
 *   4. 被 `workerCoverage.test.ts`、`scenarios/registry.test.ts`、`taskCreationPolicy.test.ts`、
 *      `promptEntryPolicy.test.ts`、`mediaMutationArchitecture.test.ts`、
 *      `agentHistoryPersistence.test.ts`、`diagnosticCodeRegistry.test.ts` 按源码文本扫描：注册调用、`autoEnqueueObjectPrompt`、
 *      取消守卫的写法是这些测试的输入，改注释时不要动这些语句的形态。
 * 性能/时序：异步云端 provider 在提交成功后立即释放 provider 槽位
 *   （`shouldReleaseSchedulingSlotAfterProviderSubmission`）；本地 ComfyUI 占 GPU，作业结束才释放。
 * 历史：2026-08-06 九类场景任务标为可创建却没有 worker，任务行停在 pending 且永不失败 → 已为它们
 *   注册抛错 worker；见 docs/fixlog/20260806-全系统流程与逻辑缺陷清查修复.md。
 */
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
} from "node:fs";
import { copyFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LlmCallInput, LlmClient, LlmResponse, LlmStreamHandlers } from "@muvka/agent";
import {
  type MuvkaDb,
  assets,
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
  referenceBreakdowns,
  resolveDataPath,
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
  type voiceProfiles,
  worldbuilding,
} from "@muvka/db";
import {
  AsyncJobGenerationFailedError,
  AsyncJobPendingError,
  BUILTIN_PROVIDERS,
  COMFYUI_DRAMA3_TTS_MODEL,
  COMFYUI_LOCAL_WORKFLOW_IDS,
  type CompiledRequest,
  LTX_ARTIFACT_NEGATIVE,
  MINIMAX_H3_MODEL,
  type ProductionServiceFamily,
  type TtsResult,
  type TtsSynthesizeInput,
  assignProjectVoices,
  buildVideoPrompt,
  compileProductionRequest,
  createAsyncJobTransport,
  createTtsTransport,
  inputContractFromModel,
  isAsyncJobSubmissionRejected,
  isVendorVideoTransport,
  mapCompiledVideoRequestToParams,
  planContinuityCarriers,
  pollVendorVideoJob,
  probeComfyWorkflow,
  project,
  providerBaseUrl,
  resolveCapabilityProfile,
  runAsyncJobTransport,
  runOpenAiImage,
  runVendorVideoJob,
  specializeDefForModel,
  submitVendorVideoJob,
} from "@muvka/providers";
import type {
  CompiledVideoJobInput,
  ContinuityCarrierPlanFailure,
  VendorPollResult,
  VendorVideoTransport,
  VideoJobParams,
} from "@muvka/providers";
import {
  AppliedModelParameterSchema,
  AssetFeatureCardSchema,
  type AssetMentionCatalogItem,
  AssetStructuredSchema,
  type AssetVisualSourceRef,
  AssetVisualSpecSchema,
  BreakdownDialogueSchema,
  type CapabilityProfile,
  ChapterEventSchema,
  ChapterOutlineItemSchema,
  ChapterOutlineSchema,
  DEFAULT_NOVEL_CHAPTER_TARGET_WORDS,
  DEFAULT_NOVEL_TARGET_CHAPTERS,
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  type GenerationIntent,
  GenerationIntentSchema,
  type GenerationMode,
  type GenerationRecipe,
  GenerationRecipeSchema,
  MAX_GENERATED_MEDIA_BYTES,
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
  type VoiceProfileQa,
  computeSnapshotCanonicalHash,
  newId,
  now,
  readAssetVisualSpec,
  readHostRecoveryMarker,
  splitNegativeSegment,
  taskCapability,
  truncatedVisualListPaths,
} from "@muvka/shared";
import { type TaskCenter, type TaskRow, recordTaskOutputDiagnostic } from "@muvka/tasks";
import { and, asc, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  type AssetExtractionChunk,
  assembleAssetExtractionSources,
} from "./assetExtractionSources";
import type { AssetGenerationPlan } from "./assetGenerationPolicy";
import { assetMentionCatalog } from "./assetMentionCatalog";
import { compileAssetImagePrompt, isArtManualAssetType } from "./assetPrompt";
import { runAudioCandidateEdit } from "./audioEditWorker";
import { auditOwner } from "./audit/auditOwner";
import { autoConfirmCharacterSheetIfEligible } from "./automationSheetConfirmation";
import {
  comfyProvidedReferenceImages,
  comfyRequiredReferenceImages,
  type reconcileComfySubmission,
  runComfyDrama3Tts,
  runComfyJob,
} from "./comfyClient";
import { waitForComfyReachable } from "./comfyReachability";
import { ensureBuiltinStudioWorkflows } from "./comfyStudioWorkflowSeed";
import {
  ComfySubmissionError,
  comfySubmissionClass,
  markComfySubmissionRetryPolicy,
} from "./comfySubmissionError";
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
  enrichAssetVisualSpec,
  linkEpisodeAsset,
  updateAsset,
} from "./dataObjects/assetCommands";
import type { DomainResult } from "./dataObjects/contracts";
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
  clearGenerationAttemptRemoteJob,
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
import {
  recordTranscriptChunk,
  setBreakdownDialogue,
} from "./dataObjects/referenceBreakdownCommands";
import { updateScriptEpisodeState } from "./dataObjects/scriptEpisodeCommands";
import { replaceTrackReferences, updateTrack } from "./dataObjects/trackCommands";
import {
  createVoiceProfile,
  getVoiceProfile,
  listVoiceProfiles,
} from "./dataObjects/voiceProfileCommands";
import { allowsImplicitModelDefault, defaultModelRefForKind } from "./defaultModels";
import { runDeliveryAssembly } from "./deliveryAssembly";
import {
  ExportTargetError,
  type ResolvedExportTarget,
  resolveExportTarget,
} from "./deliveryExportTarget";
import { DeliveryGateAssertionError, assertProjectDeliveryGate } from "./deliveryGateAssertion";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  cancelDeliveryTimeline,
  completeDeliveryTimeline,
  failDeliveryTimeline,
  markDeliveryTimelineRunning,
  readDeliveryTimelineForWorker,
} from "./deliveryTimeline";
import { planDialogueVideoRoute } from "./dialogueVideoRoute";
import { buildTextFallbackCard, getOrCreateFeatureCard, persistFeatureCard } from "./featureCards";
import {
  type CompositeSegment,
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
import { runImageGridSplit } from "./imageGridSplitWorker";
import { type ImageRefinementDeps, runImageRefinement } from "./imageRefinementWorker";
import {
  imageTaskFailure,
  imageTaskRetryBlock,
  recordImageTaskProgress,
} from "./imageTaskRecovery";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import {
  type MediaCandidateGateEvidence,
  assessGeneratedCandidateContinuity,
  autoAdoptMediaCandidate,
  autoAdoptVideoCandidateGate,
  mediaCandidateBodyHash,
  recordMediaCandidate,
  resolveMediaCandidateGateEvidence,
  selectMediaCandidate,
} from "./mediaCandidates";
import { runMediaCompatPreview } from "./mediaCompat";
import { matchesDeclaredMediaType } from "./mediaSignature";
import { parseMediaModelRef } from "./modelRef";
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
import {
  claimProductionOperationSubmission,
  clearRejectedProductionSubmission,
} from "./operationRuns";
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
import { runProjectArchiveImport } from "./projectArchive/importArchive";
import { ensureProjectProductionMediaVersions } from "./projectMediaSync";
import {
  decodePerShotPromptDocument,
  encodePerShotPromptDocument,
  pendingPromoShots,
} from "./promoShotGeneration";
import {
  authorObjectPrompt,
  autoEnqueueObjectPrompt,
  buildVoiceDescriptionPrompt,
  markPromptAuthoringFailed,
  recordPromptGenerationFailure,
  runObjectPromptGeneration,
  validateVoiceDescription,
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
import { runProviderTrial } from "./providerTrialWorker";
import { createBreakdownShotAnalyzer } from "./referenceBreakdownVision";
import { type ReferenceBreakdownDeps, runReferenceBreakdown } from "./referenceBreakdownWorker";
import { ResourceBudgetError } from "./resourceBudget";
import { shouldReleaseSchedulingSlotAfterProviderSubmission } from "./schedulerPolicy";
import { hydrateProviderConfig } from "./secrets";
import type { ShotAudioLine } from "./shotAudioPlan";
import { withContinuityOutfits } from "./shotCastContinuity";
import { buildDialoguePremixFfmpegArgs, layoutDialogueLines } from "./shotDialoguePremix";
import {
  encodeTtsLineFingerprint,
  encodeTtsPremix,
  loadShotDialogueLines,
} from "./shotDialogueTimeline";
import { buildShotCast } from "./shotRoster";
import { resolveRosterGender } from "./shotRoster";
import { assertSkeletonSourceUnlocked } from "./skeletonSourceLock";
import { skillSource } from "./skills";
import { type RecipeInstallerDeps, installBuiltinRecipes } from "./soundLibrary/recipeInstaller";
import {
  type SpeechTranscriptionDeps,
  type SpeechTranscriptionStore,
  runSpeechTranscription,
} from "./speechTranscriptionWorker";
import { storageRoot, storeBytes, storeRemoteAsset } from "./storage";
import { dialogueSourceHash } from "./storyboardDialogueAudio";
import { storyboardImagePromptDialect } from "./storyboardImageModelRouting";
import { createJsonArrayStreamer } from "./streamingJsonArray";
import { artManualForProject, artStyleVideoTags, directorStyleFragment } from "./styleManual";
import { assertTaskEntrypoint } from "./taskCreationPolicy";
import { applyTaskTerminalEffects, hasOtherActiveChapterTask } from "./taskTerminalEffects";
import {
  candidateStripsModelAudio,
  loadStoryboardAudioPlan,
  trackStripsModelAudio,
} from "./trackAudioPlan";
import {
  type DecodeGrayImage,
  KeyframeConfirmationRequiredError,
  assessKeyframe,
} from "./trackKeyframeGate";
import { computeTrackReferences } from "./trackReferenceSync";
import { recordUnitUsage } from "./usage";
import { finalizeVideoForIngest } from "./videoAudioPolicy";
import { defaultVideoResolution } from "./videoDefaultResolution";
import {
  completeVideoCandidate,
  createVideoGenerationCandidate,
  discardVideoCandidate,
  failVideoCandidate,
  markVideoRemoteAwaitingRecovery,
  markVideoRemoteSubmissionStarted,
  markVideoRemoteSubmissionUnconfirmed,
  markVideoRemoteSubmitted,
  markVideoRemoteUnknownReceipt,
  reconcileUnconfirmedSubmissionForResume,
  recordVideoLipsyncCandidate,
  recoverVideoCandidateForTask,
  videoTrackInputFingerprint,
} from "./videoRemoteRecovery";
import {
  composeShotEnglishDescription,
  h3PromptNeedsRegeneration,
  inspectShotActionChain,
} from "./videoShotEnglish";
import {
  ANCHOR_MAX_MS,
  ANCHOR_MIN_MS,
  VOICE_AUDITION_SCRIPT,
  anchorQaViolation,
  confirmVoiceProfileAnchor,
  measureAnchorQa,
  recordAnchorCandidate,
} from "./voiceProfileRuntime";

// ── 任务注册表 ──────────────────────────────────────────────────────────────

/**
 * 注册一个带审计轨迹的 worker：每次任务执行开一个 `traceId`，把该次执行的模型调用
 * （由 `llm.ts` 的异步上下文记录）、状态变化与终态都挂到同一条链上，审计粒度与聊天轮次一致。
 * 每次重试是独立执行，因此也是独立 trace。包装不改 worker 行为、也不吞异常（重试与取消仍由
 * 任务中心负责）。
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

/**
 * 注册全部 worker；由 server context 在启动时调用一次。
 *
 * 必须在 TaskCenter `start()` 之前完成：调度时找不到 worker 的类型会被直接跳过，任务停在 pending。
 * `registerAuditedWorker` 的调用形态是 `workerCoverage.test.ts` / `registry.test.ts` 的判定输入，
 * 新增 `TaskType` 时同步补一条注册。
 */
export function registerWorkers(db: MuvkaDb, taskCenter: TaskCenter): void {
  registerAuditedWorker(taskCenter, "creative_document_generation", (task, signal) =>
    runCreativeDocumentGeneration(db, task, signal, async (input) => {
      // 动态 import：避免 serverContext → workers → agent → serverContext 的模块初始化环。
      // 任务只在 context 单例与 worker 注册表都初始化完之后才会执行。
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
  // `chapter_writing` 会链式派发下一章，因此需要 taskCenter 句柄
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
  registerAuditedWorker(taskCenter, "image_refinement", (task, signal, controls) =>
    runImageRefinement(
      db,
      task,
      signal,
      () => controls.releaseSchedulingSlot(),
      imageRefinementDeps(db, task, signal),
    ),
  );
  registerAuditedWorker(taskCenter, "image_grid_split", (task, signal) =>
    runImageGridSplit(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "reference_breakdown", (task, signal) =>
    runReferenceBreakdown(db, task, signal, referenceBreakdownDeps(db, taskCenter, task)),
  );
  registerAuditedWorker(taskCenter, "speech_transcription", (task, signal) =>
    runSpeechTranscription(task, signal, speechTranscriptionDeps(db, task)),
  );
  registerAuditedWorker(taskCenter, "audio_candidate_edit", (task, signal) =>
    runAudioCandidateEdit(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "provider_trial", (task, signal) =>
    runProviderTrial(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "project_archive_import", (task, signal) =>
    runProjectArchiveImport(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "media_compat_preview", (task, signal) =>
    runMediaCompatPreview(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "video_generation", (task, signal, controls) =>
    runVideoGeneration(db, task, signal, () => controls.releaseSchedulingSlot()),
  );
  // 首页会话式生成与项目选择（D-007/D-022）：私有创建域与项目创建域共用上面这同一条队列。
  // 请求事务（T021）已冻结 provider 与 recipe 的事实，本 worker 只执行它；任务输入由
  // `creationGenerationTaskInput` 提供。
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
  // Legacy: 只用于排空旧任务——已无代码创建 `video_prompt_generation`：`tracks/prompt`
  // route 的单轨与批量入口都走带守卫的标准 `prompt_generation` 服务。保留注册只为让旧版本落库的任务
  // 在重启后仍能收敛。不得再入队该类型：新入口用 `enqueueObjectPromptGeneration`，依赖闭包、
  // 指纹防覆盖与技能启用校验才会生效（`promptEntryPolicy` tripwire 已断言 route 不再创建它）。
  // 满足「旧库不再有该类型的非终态行」后删除本注册与 `schedulerPolicy.ts` 里对应的池映射。
  registerAuditedWorker(taskCenter, "video_prompt_generation", async (task) => {
    await runVideoPromptGeneration(db, task);
  });
  registerAuditedWorker(taskCenter, "voice_binding", (task) => runVoiceBinding(db, task));
  registerAuditedWorker(taskCenter, "voice_design", (task, signal) =>
    runVoiceDesign(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "voice_clone_prepare", (task, signal) =>
    runVoiceClonePrepare(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "sound_recipe_render", (task, signal) =>
    runSoundRecipeRender(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "tts_generation", (task, signal) =>
    runTtsGeneration(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "delivery_assembly", (task, signal) =>
    runDeliveryAssembly(db, task, signal),
  );
  registerAuditedWorker(taskCenter, "export", (task, signal) => runExport(db, task, signal));
  // 尚未实现的场景阶段：能力表把它们标成 `disabled`，正常入口创建不出来。但没有注册 worker 的类型
  // 对调度器不可见，一旦真有行存在（旧版本落库、绕过入口直接建行）就会一直停在 pending。注册一个
  // 直接抛错的 worker，把静默挂起变成立刻可见的失败，抛错文案取能力表的 `disabledReason`。
  for (const type of SCENARIO_TASK_TYPES_WITHOUT_WORKER) {
    // production_operation 在下面有真实 worker，跳过占位。
    if (type === "production_operation") continue;
    registerAuditedWorker(taskCenter, type, async () => {
      throw new Error(
        taskCapability(type).disabledReason ?? `${type} has no worker in this build.`,
      );
    });
  }

  // production_operation（E-06）：所有 production run 操作统一走这一个入口。payload 只带操作身份，
  // handler 自行加载完整操作记录与冻结快照，再交给 `executeProductionOperation` 按操作类型路由到
  // 对应的 C/D/F/B/E/G/H 服务端口。
  registerAuditedWorker(taskCenter, "production_operation", (task, signal) =>
    runProductionOperationTask(db, task, signal),
  );
}

/**
 * 执行一次 `production_operation` 任务：解析快照、走类型化端口，最后按 D-003 完成提交
 * （产物先经完成 owner 落库，任务才允许报成功）。导出是为了让恢复路径与测试能直接驱动注册表里的
 * 真实 worker 体。
 */
export async function runProductionOperationTask(
  db: MuvkaDb,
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
  if (operationRow.state === "succeeded") return;

  // D-006：带远端回执的操作说明 provider 已接受这次提交——在这里重跑会再付一次费。
  // 恢复要走回执（远端恢复或人工对账），绝不盲目重提。
  if (operationRow.remoteHandle && operationRow.state !== "succeeded") {
    throw new AsyncJobPendingError(
      operationRow.remoteHandle,
      `remote_receipt_exists: operation ${payload.operationKey} attempt ${payload.attempt} was already accepted by the provider (${operationRow.remoteHandle}) — recover via the receipt instead of re-submitting`,
    );
  }

  // operationKey 在这里只用于路由：`<runId>::<planRevision>::<operationType>::<targetId>::
  // <inputHash>` 的第三段是操作类型，端口名才用 camelCase。
  const operationType = operationRow.operationKey.split("::")[2];
  if (!operationType || !isProductionOperation(operationType)) {
    throw new Error(`production_operation_unknown_type: ${operationType}`);
  }

  // 调任何端口之前先解析不可变快照。snapshotRef 可能是 JSON 本体（新的 run 命令），
  // 也可能是 `version_snapshots` 的行 id（较早或较大的负载）；两条路都不允许回落到实时计划状态。
  // 拿不到冻结快照时，执行快照由已持久化的权威上游产物拼出（D-003），不读任务 payload、
  // 也不读实时计划状态。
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

  // 这里的每个端口都由现有 C/D/F/B/G/H 实现支撑。缺 provider 凭证、媒体或计划引用时，
  // 适配层返回类型化失败，没有端口被换成「成功」桩。执行上下文携带中止信号，并在提交被接受的
  // 那一刻持久化远端回执（D-006）。
  const services: ProductionServices =
    servicesOverride ??
    buildProductionServices(db, operationRow.projectId, {
      signal,
      onSubmitting: () => {
        const claimed = claimProductionOperationSubmission(db, {
          operationId: operationRow.id,
          projectId: operationRow.projectId,
          taskId: operationRow.taskId,
        });
        if (!claimed)
          throw new AsyncJobPendingError(
            operationRow.id,
            "remote_receipt_exists: submission was already started or operation is terminal",
          );
      },
      onSubmissionRejected: () => {
        clearRejectedProductionSubmission(db, {
          operationId: operationRow.id,
          projectId: operationRow.projectId,
          taskId: operationRow.taskId,
        });
      },
      onSubmitted: (remoteHandle) => {
        const recorded = recordProductionOperationReceipt(db, {
          runId: operationRow.runId,
          projectId: operationRow.projectId,
          operationKey: operationRow.operationKey,
          attempt: operationRow.attempt,
          remoteHandle,
        });
        if (!recorded)
          throw new AsyncJobPendingError(remoteHandle, "Remote receipt persistence failed");
      },
    });

  // 组装操作记录时附上冻结快照，`executeProductionOperation` 才能把它交给目标服务。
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
    const receipt = db
      .select({ remoteHandle: productionOperations.remoteHandle })
      .from(productionOperations)
      .where(eq(productionOperations.id, operationRow.id))
      .get();
    if (receipt?.remoteHandle)
      throw new AsyncJobPendingError(
        receipt.remoteHandle,
        `production_operation_failed: ${result.code} — ${result.message}`,
      );
    throw new Error(
      `production_operation_failed: ${result.code ?? "unknown"} — ${result.message ?? String(result)}`,
    );
  }

  // D-003：类型化产物与终态事实都要先经完成 owner 落库，任务才允许报成功。之后 reconciler
  // 从这份已持久化的真相推进 run——production 任务「报成功却没有落库完成」是错误，
  // 不能靠 payload 反推结果。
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

/**
 * 为完成行准备的持久化引用字符串，从类型化产物里取 candidate / media、artifact、manifest 的 id。
 * 信息性字段：`operation_succeeded` 的事件 payload 才是权威正文。
 */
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
 * 组装当前进度的 production 服务注册表：每个端口在启动时从 server context 解析一次，
 * 得到的整包在所有 `production_operation` 任务执行间复用。`execution`（D-006）把中止信号与
 * 远端回执接收器送进会阻塞的 provider 端口。
 */
export function buildProductionServices(
  db: MuvkaDb,
  projectId: string,
  execution?: ProductionExecutionContext,
): ProductionServices {
  return createProductionWorkerServices(db, projectId, execution);
}

// ── 交付门禁定义 ────────────────────────────────────────────────────────────

/** 交付门禁的六项固定检查；顺序即结果数组顺序，缺项按 `uncertain` 补齐。 */
export const DELIVERY_GATE_CHECK_IDS = [
  "anatomy",
  "temporal_consistency",
  "object_continuity",
  "text_integrity",
  "material_integrity",
  "physics",
] as const;

/** 六项固定检查之一的 id（`DELIVERY_GATE_CHECK_IDS` 的元素）。 */
export type DeliveryGateCheckId = (typeof DELIVERY_GATE_CHECK_IDS)[number];
/** 单检查项结论；`uncertain` 不是失败，由 `promoPurpose` 决定转人工还是判失败。 */
export type DeliveryGateCheckStatus = "pass" | "fail" | "uncertain";
/** 失败分类，供 UI 与导出元数据说明「哪一类问题」。 */
export const DELIVERY_GATE_FAILURE_CLASSES = [
  "identity_drift",
  "morphing_artifact",
  "text_overlay_detected",
  "shot_boundary_incoherent",
  "motion_instability",
  "material_mismatch",
] as const;
/** 失败分类 id（`DELIVERY_GATE_FAILURE_CLASSES` 的元素）。 */
export type DeliveryGateFailureClass = (typeof DELIVERY_GATE_FAILURE_CLASSES)[number];

/** 一项门禁检查的输入/输出形状。 */
export interface DeliveryGateCheck {
  id: DeliveryGateCheckId;
  status: DeliveryGateCheckStatus;
  /** 证据帧序号列表；空数组＝没留证据，不等于通过。 */
  evidenceFrames: number[];
  failureClass?: DeliveryGateFailureClass;
  /** 出问题的镜头序号；缺省表示整段。 */
  shotIndex?: number;
  /** 生成参数摘要，供复核者判断证据是否来自当前工作流。 */
  generationSummary?: {
    workflowVersion?: string;
    referenceCount: number;
    styleFragmentPresent: boolean;
  };
}

/**
 * 门禁总判定。`manual` = 有 `uncertain` 且是非官方预告片用途，交人工；
 * `fail` = 有失败项，或官方预告片仍有 `uncertain`。
 */
export interface DeliveryGateResult {
  gate: "pass" | "manual" | "fail";
  checks: DeliveryGateCheck[];
  /** 合成玩法冒充真实玩法时给出的固定失败原因。 */
  reason?: "synthetic_gameplay_impersonation";
}

/**
 * 六项固定检查的初筛门：只看调用方给的结论，结果确定、可重放；人工复核仍是最终裁定。
 * 缺报的检查按 `uncertain` 补齐，因此调用方可以只提交部分结果。
 */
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

// ── 视频合成 ────────────────────────────────────────────────────────────────

/** 通用合成任务的 payload：按顺序拼接的片段、叠加层与输出路径。 */
const CompositeTaskPayloadSchema = z.object({
  segments: z
    .array(
      z.object({
        path: z.string().min(1),
        kind: z.enum(["cg", "gameplay", "card"]),
        /** 片段时长，单位秒；缺省时由 ffmpeg 按实际媒体探测。 */
        durationSec: z.number().positive().optional(),
      }),
    )
    .min(1),
  overlays: z.array(z.string().min(1)).default([]),
  outputPath: z.string().min(1),
  transitionPreset: z.enum(["hard_cut", "match_cut", "crossfade"]).default("hard_cut"),
  candidateId: z.string().min(1).optional(),
});

/**
 * 通用合成任务（宣发流水线）：按 payload 的片段列表拼片。交付时间线合成已迁到 `delivery_assembly`（`deliveryAssembly.ts`）。
 *
 * 通用路径跑完 ffmpeg 后：带 `candidateId` 就把该 candidate 置为成功并指向输出文件；
 * 否则在任务关联对象是视频轨时新建一条合成 candidate。两条路都不改视频轨状态。
 */
async function runVideoComposite(db: MuvkaDb, task: TaskRow, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error("composite_cancelled");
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

// ── 交付门禁检查 ────────────────────────────────────────────────────────────

/** 交付门禁检查任务的 payload：检查结论 + 用途/来源 + 可选的目标 candidate。 */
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

/**
 * 跑一次交付门禁并把结论写回目标 candidate：`pass` 落 `succeeded`，其余落 `reviewing`，
 * 完整结论 JSON 存进 `errorReason`（导出用它判断是否已过门禁）。判定为 `fail` 时抛错，
 * 让任务进 failed——失败码用固定原因或 `delivery_gate_failed`。
 */
async function runDeliveryGateCheck(db: MuvkaDb, task: TaskRow): Promise<void> {
  const payload = DeliveryGatePayloadSchema.parse(task.payload);
  const result = evaluateDeliveryGate(payload);
  if (payload.candidateId) {
    db.update(mediaCandidates)
      .set({
        state: result.gate === "pass" ? "succeeded" : "reviewing",
        // 通过的结论也要留下：否则导出会把「刚拼好、还没过门禁」的 candidate 当成已通过。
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

// ── 导出 ────────────────────────────────────────────────────────────────────

/** AI 内容披露：生成模型、AI 生成占比与人工介入环节，非 ua_creative 用途时必须提供。 */
const ExportAiDisclosureSchema = z.object({
  generationModel: z.string().trim().min(1),
  /** AI 生成内容占比，取值 [0, 1]。 */
  generatedRatio: z.number().finite().min(0).max(1),
  humanIntervention: z.array(z.string().trim().min(1)).min(1),
});

/**
 * 导出任务的 payload：要导出的装配产物候选与用户目录。序号 / 风格 / 时长 / 画幅都由装配产物本身推出
 *（集成片取集号与时间线时长，合集取序号 0），不再由调用方声明。
 */
const ExportTaskPayloadSchema = z.object({
  candidateId: z.string().trim().min(1),
  /** 宿主文件系统路径；导出文件写在这里，不落在 Data Root 内。 */
  outputDirectory: z.string().trim().min(1),
  filenameTemplate: z.string().trim().min(1).max(200).optional(),
  /** 缺省取装配产物的语言（`zh*` → zh，其余 en）。 */
  locale: z.enum(["zh", "en"]).optional(),
  aiDisclosure: ExportAiDisclosureSchema.optional(),
});

/**
 * 导出 worker 的类型化失败：`retry` 固定为 false——所有失败原因（取消、payload 非法、
 * 目标未过门禁、缺披露）都不会因重跑而改变，重跑只会重复覆盖输出文件。
 */
class ExportWorkerError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "ExportWorkerError";
  }
}

/** 去掉最后一个扩展名（只看文件名部分）。 */
function stripFileExtension(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(0, dot) : path;
}

/** 导出的只读判定要一个操作上下文：任务即操作 id。 */
function operationContextForExport(task: TaskRow) {
  return {
    projectId: task.projectId,
    actor: "worker" as const,
    source: "task" as const,
    operationId: task.id,
  };
}

/** 导出 worker 的测试接缝：替换 ffmpeg 命令执行器。 */
export interface ExportWorkerOptions {
  runCommand?: FfmpegCommandRunner;
}

/** 在目录里找一个成片与外挂文件都不存在的文件名；原名可用就原样返回。 */
function uniqueExportFileName(directory: string, fileName: string): string {
  const extension = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")) : "";
  const base = extension ? fileName.slice(0, -extension.length) : fileName;
  const taken = (name: string) => {
    const stem = stripFileExtension(join(directory, name));
    return [".mp4", ".srt", ".sound-credits.txt"].some((suffix) => existsSync(`${stem}${suffix}`));
  };
  let candidate = fileName;
  for (let index = 2; taken(candidate); index += 1) candidate = `${base}_${index}${extension}`;
  return candidate;
}

/**
 * 导出一个装配产物（集成片或全片合集），仍走任务 worker 路径。可选的命令 runner 是测试用的确定性接缝；
 * 生产注册用系统 ffmpeg / ffprobe。
 *
 * 前置条件（D-513，细节见 {@link resolveExportTarget}）：候选是 `delivery_timeline` / `delivery_compilation` 的
 * `video_composite`、非草稿、未过期、出厂门禁当前 `pass`；非 ua_creative 用途必须带 AI 披露，否则
 * `export_ai_disclosure_required`。失败抛 `ExportWorkerError`（取消、payload 非法、项目 / 候选不存在、目标不可导出 /
 * 草稿 / 过期、未过门禁、缺披露）；ffmpeg 自身的错误保持原样。
 * 副作用：`-c copy` 复制到 `outputDirectory` 下的新文件（不重编码），同名外挂 srt 与署名清单一并复制，
 * 并把 `exportResult` 追加回任务 payload 供 UI 展示。
 */
export async function runExport(
  db: MuvkaDb,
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
  let target: ResolvedExportTarget;
  try {
    target = resolveExportTarget(db, operationContextForExport(task), candidate);
  } catch (error) {
    if (error instanceof ExportTargetError) throw new ExportWorkerError(error.code);
    throw error;
  }

  const aiDisclosure = payload.aiDisclosure
    ? ExportAiDisclosureSchema.safeParse(payload.aiDisclosure)
    : null;
  if (promoPurpose.data !== "ua_creative" && (!aiDisclosure || !aiDisclosure.success)) {
    throw new ExportWorkerError("export_ai_disclosure_required");
  }
  const disclosure = aiDisclosure?.success ? aiDisclosure.data : undefined;
  const templatedName = buildPromoExportFileName({
    gameName: projectRow.name,
    sequence: target.sequence,
    narrativeStyle: target.narrativeStyle,
    durationSec: target.durationSec,
    aspect: target.aspect,
    locale: payload.locale ?? target.locale,
    template: payload.filenameTemplate,
  });
  // 同模板文件名（含整数秒时长）可能撞名：已存在的成片或外挂文件一律不覆盖，顺延 `_2`、`_3`。
  // 同一任务重放已有完成产物时直接复用；新导出以独占文件预留避免并发写者撞名。
  const previousResult = (
    task.payload as { exportResult?: { candidateId?: string; fileName?: string } }
  ).exportResult;
  if (
    previousResult?.candidateId === candidate.id &&
    typeof previousResult.fileName === "string" &&
    existsSync(join(payload.outputDirectory, previousResult.fileName))
  )
    return;
  let fileName: string;
  let outputPath: string;
  // 独占预留本次路径；并发导出或用户文件先落地时重新选名，不覆盖其他写者。
  for (;;) {
    fileName = uniqueExportFileName(payload.outputDirectory, templatedName);
    outputPath = join(payload.outputDirectory, fileName);
    try {
      closeSync(openSync(outputPath, "wx", 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const mediaMetadata = {
    aiGenerated: promoPurpose.data !== "ua_creative" || disclosure !== undefined,
    promoPurpose: promoPurpose.data,
  };
  const ffmpegArgs = [
    "-y",
    "-i",
    materializeForProvider(target.filePath),
    // `-map_metadata -1` 先清空源文件元数据，再逐条写入本仓库的导出标记，避免上游元数据混进成品。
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
    // `-c copy` 只换封装不重编码：导出必须与已过门禁的候选在画面上一致。
    "-c",
    "copy",
    outputPath,
  ];

  const ownedPaths = [outputPath];
  try {
    if (signal.aborted) throw new ExportWorkerError("export_cancelled");
    await runFfmpeg(ffmpegArgs, { runCommand: options.runCommand, signal });
    if (signal.aborted) throw new ExportWorkerError("export_cancelled");
    // 外挂 srt 与署名清单随成片同名并列复制；成片旁没有就不带（没有台词 / 没有 cc_by 素材）。
    const sourceBase = stripFileExtension(materializeForProvider(target.filePath));
    const outputBase = stripFileExtension(outputPath);
    const sidecars: string[] = [];
    for (const suffix of [".srt", ".sound-credits.txt"]) {
      if (!existsSync(`${sourceBase}${suffix}`)) continue;
      if (signal.aborted) throw new ExportWorkerError("export_cancelled");
      await copyFile(`${sourceBase}${suffix}`, `${outputBase}${suffix}`, constants.COPYFILE_EXCL);
      ownedPaths.push(`${outputBase}${suffix}`);
      sidecars.push(`${outputBase}${suffix}`);
    }

    // 导出结果追加回任务 payload：任务中心的完成行是 UI 读取导出路径的唯一来源。
    if (signal.aborted) throw new ExportWorkerError("export_cancelled");
    const exportResult = {
      candidateId: candidate.id,
      fileName,
      outputPath,
      sidecars,
      mediaMetadata,
      ...(disclosure ? { aiDisclosure: disclosure } : {}),
    };
    db.update(tasks)
      .set({ payload: { ...task.payload, exportResult } })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .run();
  } catch (error) {
    for (const path of ownedPaths) await rm(path, { force: true });
    throw error;
  }
}

// ── 长文本生成的实时流 ──────────────────────────────────────────────────────

/**
 * 把一次 LLM 文本调用镜像进生成流注册表：每个 delta 追加到实时文本缓冲；传了 `itemStreamer`
 * 时，顶层数组里每完成一个对象就作为校验过的结构化条目推入，供前端逐行显示。
 * `begin`/`finish`/`fail` 由调用方负责，多趟 worker（如长度返修）才能重置缓冲。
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
 * 客户端支持流式就走流，否则退回阻塞调用（测试里的脚本化 fake 没有实现 `stream`）。
 * 两条路返回同一个 {@link LlmResponse}，worker 的解析与校验路径完全一致，
 * 只有实时 delta 的有无不同。
 */
function streamGeneration(
  llm: LlmClient,
  input: LlmCallInput,
  handlers: LlmStreamHandlers,
): Promise<LlmResponse> {
  return llm.stream ? llm.stream(input, handlers) : llm.call(input);
}

// ── 章节事件提取（文本 LLM） ────────────────────────────────────────────────

/** 章节事件提取的 system prompt（本 worker 直接使用，不走 `composeSystem` 的技能包覆盖）。
 * 输出契约：只回 JSON 数组，元素字段与 `ChapterEventSchema` 对齐，字符偏移以章节正文为基准。 */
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

/** worker 只在领域命令确认写入后继续；拒绝保存不能变成任务成功。 */
function requireNarrativeWrite<T>(result: DomainResult<T>): T {
  if (result.ok) return result.value;
  throw Object.assign(new Error(result.code), {
    code: result.code,
    retry: { retry: result.retryable },
  });
}

/**
 * 从一章正文里提取叙事事件。任务由章节提取入口创建，`relatedObject` 指章节；同一章节的重复提交
 * 由 `createOrReuseActive` 复用活动任务，因此并发只可能来自重试。
 *
 * 幂等：事件是整章替换写入（`replaceChapterEvents`），重跑不会叠加旧事件。
 * 重试：模型输出不是合法事件数组时先做一次同模型修复调用；再失败就抛出，
 * 交任务中心按 `maxRetries` 重试。
 * 流：键为 `generationStreamKey.events(chapterId)`，先 `begin`，成功 `finish`，
 * 失败 `fail` 并把原因写回章节。
 * 终态：成功把章节 `eventState` 置 succeeded 并清 `eventError`，失败置 failed 并写入原因；
 * 取消由 `taskTerminalEffects` 的 `chapter_event_cancel` 兜底。
 */
async function runChapterEventExtraction(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  // 骨架生成期间来源被锁（D-004）：拦住生成开始前已入队的抽取任务，任务以可读原因失败。
  assertSkeletonSourceUnlocked(db, task.projectId);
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

    signal?.throwIfAborted();
    // 整章替换写入，不追加——重试与手工重跑都不能产生重复事件。
    requireNarrativeWrite(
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
      ),
    );

    requireNarrativeWrite(
      updateChapter(
        db,
        { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
        chapterId,
        { eventState: "succeeded", eventError: null },
      ),
    );
    generationStream.finish(task.projectId, streamKey);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    applyTaskTerminalEffects(db, {
      ...task,
      state: signal?.aborted ? "cancelled" : "failed",
      failureReason: reason,
    });
    if (!hasOtherActiveChapterTask(db, task))
      generationStream.fail(task.projectId, streamKey, reason);
    throw err; // 重试与 failed 记账由任务中心负责
  }
}

/**
 * 校验模型给的事件字符区间并取出原文引用。区间必须是非负整数、`sourceEnd > sourceStart` 且不越过
 * 正文长度；任何一条不满足就返回三个空值，让事件以「无原文锚点」入库，而不是截出错位的引文。
 */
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

// ── 小说创作：故事设定圣经（文本 LLM） ──────────────────────────────────────

/** 设定圣经的兜底 system prompt；`composeSystem` 找到 `novel-story-bible` 技能包时整段替换为
 * 技能文本（风格包再追加在后面）。要求只回一个 JSON 对象，禁止输出思考过程。 */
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

/**
 * 生成一部小说的故事设定圣经。`relatedObject` 指小说行。
 *
 * 输入分岔：有 `idea` 的小说按创意生成；导入的小说没有创意，改为用已有正文节选反推设定
 * （`sampleChapters` 截断到 12,000 字）。
 * 幂等：圣经按小说行 upsert，重跑覆盖同一行，不产生副本。
 * 重试：JSON 解析失败先做一次修复调用，再失败抛出，交任务中心按默认 `maxRetries`（2）重试；
 * 圣经整行 upsert，重试不会产生重复内容。
 * 流：键为 `generationStreamKey.bible(novelId)`。终态把圣经置 succeeded/failed，
 * 成功后小说状态推到 `bible`。
 */
async function runStoryBibleGeneration(
  db: MuvkaDb,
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
    const targetChapters = Number(setup.targetChapters) || DEFAULT_NOVEL_TARGET_CHAPTERS;
    const maxOutputTokens = storyBibleOutputTokenBudget(targetChapters);
    // 有创意的小说按创意生成；导入或没写创意的小说，用已有正文节选反推设定。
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

// ── 小说创作：分章大纲（文本 LLM） ──────────────────────────────────────────

/** 分章大纲的兜底 system prompt；`composeSystem` 找到 `novel-chapter-outline` 技能包时整段替换。
 * 输出契约：只回 JSON 数组，元素为 `{ title, outline }`，与 `ChapterOutlineSchema` 对齐。 */
const OUTLINE_FALLBACK_SYSTEM = `你是小说分章大纲设计师。基于"故事设定圣经"，把主线拆解为指定数量的章节。
仅输出一个 JSON 数组，不要解释或代码块。每个元素：
{ "title": string, "outline": string }   // outline 是该章要写到的关键情节/节拍，2-5 句
要求：章节之间因果连贯、节奏有起伏；伏笔的埋设与回收分布合理；最后一章收束主线。
禁止输出思考过程、草稿、自检、计划或 <think> 内容；JSON 数组结束后立即停止。`;

/**
 * 生成或追加一部小说的分章大纲。`relatedObject` 指小说行，`payload.append` 区分两种语义。
 *
 * 前置条件：必须先有故事设定圣经；全新大纲（非追加）只允许在还没有正文写入时跑。
 * 幂等：全新大纲先删掉可替换的空章节行再批量追加（有正文的章节不动，导入书稿因此安全）；
 * 追加从现有最大 index 之后续写，不覆盖既有章节。
 * 重试：入口 `enqueueChapterOutlineGenerationResult` 传 `maxRetries: 0`，失败不自动重排——
 * 重跑会重复追加章节，重试只走用户手动入口。
 * 解析失败：主解析与修复调用都失败时，写库前整体重新生成一次；仍失败则错误带模型原文前 200 字。
 * 流：键为 `generationStreamKey.outline(novelId)`；成功后小说状态推到 `outlined`
 *（向已完成的书追加时回到 `writing`）。
 */
export async function runChapterOutlineGeneration(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  options: { llm?: LlmClient; streamRegistry?: GenerationStreamRegistry } = {},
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
    // 全新大纲只在还没有正文时跑：它替换空的/未开始的章节行，但绝不动已有正文的章节
    //（导入的书稿因此安全）。
    if (existing.some((c) => c.writeState === "succeeded" || c.writeState === "generating")) {
      throw new Error(
        "Some chapters are already written — use Extend to add more, or clear them first",
      );
    }
  }

  const requested =
    Number(task.payload?.count) || Number(setup.targetChapters) || DEFAULT_NOVEL_TARGET_CHAPTERS;
  const target = Math.max(1, Math.min(200, requested));
  const baseIndex = append ? existing.reduce((max, c) => Math.max(max, c.index + 1), 0) : 0;

  const model = task.model ?? defaultTextModelName(db, task.projectId);
  const llm = options.llm ?? buildRecordingLlmClient(db, task.projectId, `task:${task.type}`);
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
    : `\n\n目标章节数：${target}，每章约 ${setup.chapterTargetWords || DEFAULT_NOVEL_CHAPTER_TARGET_WORDS} 字。`;
  const streamKey = generationStreamKey.outline(novelId);
  const streamRegistry = options.streamRegistry ?? generationStream;
  streamRegistry.begin(task.projectId, streamKey);
  try {
    const generateOnce = async () => {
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
          streamRegistry,
          task.projectId,
          streamKey,
          createJsonArrayStreamer(ChapterOutlineItemSchema),
        ),
      );
      try {
        return parseJsonArrayWithSchema(response.text, ChapterOutlineSchema, "chapter outline");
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
        try {
          return parseJsonArrayWithSchema(repaired.text, ChapterOutlineSchema, "chapter outline");
        } catch (repairErr) {
          // 错误里带模型原文前 200 字，便于区分「空回复」与「格式跑偏」。
          const excerpt = (repaired.text.trim() || response.text.trim()).slice(0, 200);
          throw new Error(
            `${repairErr instanceof Error ? repairErr.message : String(repairErr)} (model output starts: ${JSON.stringify(excerpt)})`,
          );
        }
      }
    };

    // 解析与修复都失败时，在任何写库之前整体重新生成一次（任务 maxRetries 为 0，不能靠任务级重试）。
    let outlines: ReturnType<typeof ChapterOutlineSchema.parse>;
    try {
      outlines = await generateOnce();
    } catch (firstErr) {
      if (signal?.aborted) throw firstErr;
      streamRegistry.begin(task.projectId, streamKey);
      outlines = await generateOnce();
    }
    if (outlines.length === 0) throw new Error("Model returned no chapter outline");

    if (!append) {
      // 只替换空大纲行，保留任何已有正文的章节。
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
    // 向已完成的书追加会把它重新打开；全新大纲则标记为「已有大纲」。
    updateNovel(
      db,
      { projectId: novel.projectId, actor: "worker", source: "task", operationId: newId("op") },
      novelId,
      { status: append && novel.status === "done" ? "writing" : "outlined" },
    );
    streamRegistry.finish(task.projectId, streamKey);
  } catch (err) {
    streamRegistry.fail(
      task.projectId,
      streamKey,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

// ── 小说创作：章节正文与前情记忆（文本 LLM） ────────────────────────────────

/** 章节正文的兜底 system prompt；`composeSystem` 找到 `novel-chapter-writing` 技能包时整段替换。
 * 只输出本章正文，禁止续写下一章、禁止思考过程。 */
const WRITER_FALLBACK_SYSTEM = `你是专业小说写手。依据"故事设定圣经"、本章大纲、以及"前情记忆"，写出本章正文。
要求：
- 严格遵守设定圣经与关键事实记忆，不得与既有设定/已发生情节矛盾。
- 推进本章大纲指定的情节；自然衔接上一章结尾的语感。
- 只输出本章正文（可含分段），不要标题、不要旁白说明、不要 JSON。
- 禁止输出思考过程、草稿、自检、计划或 <think> 内容；不要继续写下一章，完成本章最后一段后立即停止。`;

/** 记忆增量的 system prompt：读完本章后只回一个 JSON 对象，字段与 `parseMemoryDelta` 对齐；
 * 没有的字段给空数组或空对象。 */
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

/**
 * 写一章正文，并在向前推进时更新前情记忆。`relatedObject` 指章节行。
 *
 * 串行：`schedulerPolicy` 的 `chapter_writing:<novelId>` serial key 保证同一部小说同时只跑一章，
 * 所以记忆读改写不会互相覆盖。
 * 输入：圣经（全程不可违背）+ 前情记忆 + 本章大纲 + 可选返工要求；`payload.chain` 为真时，
 * 成功后再入队下一个 idle 章节（走 `assertTaskEntrypoint("chapter_writing", "worker_internal")`，
 * 复用同一 serial key）。
 * 幂等：正文与记忆都是覆盖写；只有向前推进（`chapter.index > memory.lastChapterIndex`）才追加记忆，
 * 返工/重写不重复追加梗概。记忆梗概超出预算时做一次压缩，压缩失败保留原文，不让已写好的章节失败。
 * 重试：入口不传 `maxRetries`，用默认 2；正文与记忆都可重放，重跑不会产生重复。
 * 流：键为 `generationStreamKey.chapter(chapterId)`；长度返修会先 `begin` 重置缓冲再重流。
 * 终态：成功置 `writeState: succeeded` 并清 `writeError`，同时把小说状态推到 `writing`/`done`；
 * 失败置 failed 并写原因；取消由 `taskTerminalEffects` 的 `chapter_write_cancel` 兜底。
 */
async function runChapterWriting(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  task: TaskRow,
  signal?: AbortSignal,
): Promise<void> {
  // 骨架生成期间来源被锁（D-004）：拦住生成开始前已入队的写作任务，任务以可读原因失败。
  assertSkeletonSourceUnlocked(db, task.projectId);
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
    const targetWords = Number(setup.chapterTargetWords) || DEFAULT_NOVEL_CHAPTER_TARGET_WORDS;
    const instruction = String(task.payload?.instruction ?? "").trim();
    // 记忆只随向前推进更新。返工/重写已记录过的章节会替换正文，但不能再往梗概里追加一次
    //（会重复），所以这种情况跳过记忆这一趟。
    const isForward = chapter.index > memory.lastChapterIndex;

    // 稳定层（圣经）每章都发——provider 的提示词缓存会吸收这份开销；真正把上下文压住的是
    // 滚动的记忆层。
    const bibleBlock = bible
      ? `## 故事设定圣经（全程不可违背）\n${JSON.stringify(bible.structured)}`
      : "";
    const memoryBlock = formatMemoryForPrompt(memory);
    // 返工时把上一版正文和用户批注一起给模型，改动才有锚点。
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
      // 长度返修会从头重流，先重置实时缓冲。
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
    // 结构化的记忆增量——只对向前推进的新章节执行。
    let summary = chapter.summary;
    let nextMemory: NovelMemoryState | undefined;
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
      // 梗概超出预算就压缩（先插入再压缩）。
      if (synopsisNeedsCompression(next.rollingSynopsis)) {
        next = {
          ...next,
          rollingSynopsis: await compressSynopsis(llm, model, next.rollingSynopsis, signal),
        };
      }
      nextMemory = next;
    }

    signal?.throwIfAborted();
    // 所有命令使用同一同步 SQLite 连接；异常回滚正文、记忆及小说状态，事务中不等待模型。
    db.transaction(() => {
      requireNarrativeWrite(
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
        ),
      );
      if (nextMemory) saveMemory(db, task.projectId, chapter.novelId, nextMemory);

      // 所有章节都写完就把小说标记为完成，否则是写作中。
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
      requireNarrativeWrite(
        updateNovel(
          db,
          { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
          chapter.novelId,
          { status: remaining.length === 0 ? "done" : "writing" },
        ),
      );
    });

    // 等正文与派生记忆都落库之后再收流：这样之后的持久化失败仍会表现为流错误。
    generationStream.finish(task.projectId, streamKey);

    // 「写全部」：链式入队下一个 idle 章节，让下一章能看到上一章的记忆。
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
    applyTaskTerminalEffects(db, {
      ...task,
      state: signal?.aborted ? "cancelled" : "failed",
      failureReason: reason,
    });
    if (!hasOtherActiveChapterTask(db, task))
      generationStream.fail(task.projectId, generationStreamKey.chapter(chapterId), reason);
    throw err;
  }
}

/**
 * 在前情梗概超预算时把它压短。压缩是尽力而为：模型不可用或返回空都保留原梗概，
 * 绝不因为压缩失败让已经写好的章节失败。
 */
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
    // 压缩是尽力而为，不因为压缩失败让已写好的章节失败。
    return synopsis;
  }
}

// ── 小说创作辅助 ────────────────────────────────────────────────────────────

/** 技能指令 + 可选题材/文风包；找不到技能包时用传入的兜底文本。
 * 技能源不可用时静默保留兜底，缺风格包同样忽略——创作任务不该因为技能目录读不到就失败。 */
function composeSystem(skillName: string, fallback: string, styleIds: string | string[]): string {
  let base = fallback;
  try {
    const skill = skillSource().find(skillName);
    if (skill?.instructions) base = skill.instructions;
  } catch {
    /* 技能源不可用——保留兜底文本 */
  }
  for (const styleId of Array.isArray(styleIds) ? styleIds : [styleIds]) {
    if (!styleId) continue;
    try {
      const pack = skillSource().find(styleId);
      if (pack?.instructions) base = `${base}\n\n## 题材/文风风格包\n${pack.instructions}`;
    } catch {
      /* 风格包缺失，忽略 */
    }
  }
  return base;
}

/**
 * 小说创作任务要加载的风格包 id：项目题材对应的 `genre-<题材>`，外加旧的按小说存的风格 id。
 * `legacyNovelStyleId` 来自 `novels.styleId`，只为兼容旧数据保留，新书为空串。
 */
function novelPromptStyleIds(db: MuvkaDb, projectId: string, legacyNovelStyleId = ""): string[] {
  const project = db
    .select({ genre: projects.genre })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return novelNarrativePromptStyleIds(project?.genre, legacyNovelStyleId);
}

/**
 * 创作类 prompt 的参数包：项目名、简介、题材、画风与导演风格 id，供提示词模板占位；
 * 缺项目返回 `{}`。
 */
function projectNovelParameters(db: MuvkaDb, projectId: string): Record<string, string> {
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

/** 按小说 upsert 故事设定圣经；`upsertStoryBible` 拒绝时抛出它的错误 code。 */
function upsertBible(
  db: MuvkaDb,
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

/**
 * 取一部小说已有章节的有限样本（默认上限 12,000 字）：用于反推圣经，
 * 或给大纲 worker 补连续性上下文。
 * 每章最多截 2,000 字，正文优先，其次大纲、再其次梗概。
 */
function sampleChapters(
  db: MuvkaDb,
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

/** 「目前写到哪」的紧凑上下文（每章的标题 + 梗概或大纲，各截 200 字），
 * 用于给已有小说追加新章节大纲时说明不要重复的部分。 */
function chapterContextSoFar(db: MuvkaDb, projectId: string, novelId: string): string {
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

/** 读小说的前情记忆；还没有记忆行时返回空的初始状态，而不是抛错。 */
function loadMemory(db: MuvkaDb, novelId: string): NovelMemoryState {
  const row = db.select().from(novelMemory).where(eq(novelMemory.novelId, novelId)).get();
  if (!row) return emptyMemory();
  return {
    rollingSynopsis: row.rollingSynopsis,
    keyFacts: normalizeKeyFacts(row.keyFacts),
    lastChapterIndex: row.lastChapterIndex,
    tail: row.tail,
  };
}

/** 覆盖写小说的前情记忆；`upsertNovelMemory` 拒绝时抛出它的错误 code。 */
function saveMemory(
  db: MuvkaDb,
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

/** 把圣经结构化数据渲染成 Markdown 正文：只输出非空字段，数组字段渲染成列表；
 * 人物项缺弧光时省略该段。空的圣经返回空串。 */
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

// ── 资产特征卡提取（视觉 LLM） ──────────────────────────────────────────────

/**
 * 模型只负责这些字段，`source`/`modelId`/`imageSha256`/`promptVersion` 由本地写入，
 * 防止模型自证来源。
 */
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

/** 调视觉模型解析特征卡的可注入入口；测试用它替换真实 LLM 调用。 */
type AssetFeatureCardCall = (input: LlmCallInput) => Promise<LlmResponse>;

/**
 * 取资产用于视觉分析的那张图：优先生成图，其次参考图。两者都没有时抛
 * `feature_image_missing`（`runAssetFeatureExtraction` 接住它并写文本兜底卡）。
 */
export function featureCardImageReference(asset: {
  generatedImagePath: string | null;
  referenceImagePath: string | null;
}): string {
  const reference = asset.generatedImagePath || asset.referenceImagePath;
  if (!reference) throw new Error("feature_image_missing");
  return reference;
}

/**
 * 用一次视觉调用把资产图解析成特征卡：模型只回结构化字段，`source: "vision"`、模型 id、
 * 图片 sha256 与 prompt 版本由本函数补上，作为缓存键与可追溯依据。
 * 传输层失败包装成 `vision_model_unavailable`（附原始消息）；输出不符合 schema 时直接抛解析错误。
 */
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

/** 按扩展名推断图片 MIME；查询串先剥掉，认不出的一律按 PNG。 */
function imageMimeType(reference: string): string {
  const path = reference.split("?", 1)[0]?.toLowerCase() ?? reference.toLowerCase();
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".gif")) return "image/gif";
  if (path.endsWith(".avif")) return "image/avif";
  return "image/png";
}

/**
 * 把图片引用转成可以发给视觉模型的形式：http(s)/data/blob 直传，本地路径读成 base64 data URL。
 * sha256 用于特征卡缓存键：给定了 `providedSha256` 就沿用（同一版本已在别处算过），
 * 否则对实际发出的字节计算。本地文件读不到时抛 `feature_image_missing`。
 */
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

/**
 * 为资产生成特征卡。`relatedObject` 指资产行，payload 可带 `promptVersion` 与 `imageSha256`。
 *
 * 降级链：没有可用图片、读不到图片、或项目没有文本模型时，都写一张文本兜底卡
 * （`visionModelId: "vision-unavailable"`）并正常结束——特征卡只是参考，缺视觉能力不该让任务失败。
 * 幂等：卡片按「图片 hash + 视觉模型 + prompt 版本」缓存，命中即复用，不重复调模型。
 */
async function runAssetFeatureExtraction(
  db: MuvkaDb,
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

// ── 资产提取（文本 LLM） ────────────────────────────────────────────────────

/** 资产提取的 system prompt：从有限的剧本文本块里抽可复用资产，要求回 JSON 数组、
 * 只用给定的 chunkId、不发明来源。模型输出仍要过 `ExtractedAssetRowSchema` 校验。 */
const ASSET_EXTRACTION_SYSTEM = `You extract durable production assets from bounded story-source chunks.

Rules:
- Base every field strictly on the supplied chunks. Never invent.
- Use the exact chunkId values that support the asset; do not fabricate source ids or hashes.
- canonicalName is the stable identity. Put alternate names in aliases.
- visualSpec must be exactly one of the version-1 specifications below, with kind equal to type and canonicalName equal to the row canonicalName. Use only the listed keys; omit any key you cannot support from the chunks (never output empty strings). Do not put sourceRefs, lockedFields, or aliases inside visualSpec.
  character: {"version":1,"kind":"character","canonicalName":string,"immutableTraits":string[],"silhouette":string,"face":string,"bodyProportions":string,"defaultCostume":string[],"signatureMarks":string[],"negativeTraits":string[]}
  scene: {"version":1,"kind":"scene","canonicalName":string,"topology":string,"anchors":string[],"zones":string[],"entrances":string[],"cameraAxes":string[],"defaultTimeOfDay":string,"defaultWeather":string,"negativeTraits":string[]}
  prop: {"version":1,"kind":"prop","canonicalName":string,"geometry":string,"material":string,"palette":string[],"scale":string,"ownerCharacterIds":string[],"interactionConstraints":string[],"negativeTraits":string[]}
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

/**
 * 模型输出的一行资产。`strict()` 拒绝多余字段；`superRefine` 要求 `visualSpec` 的 kind 与
 * canonicalName 与行本身一致——落库时资产类型与名字取的是 `visualSpec` 的值，
 * 不一致就会写错身份。
 */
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

/** 资产提取的可注入依赖：LLM、是否自动入队提示词、流注册表与分块大小上限（测试用）。 */
export interface AssetExtractionWorkerOptions {
  llm?: LlmClient;
  /** 传 `false` 时跳过 `autoEnqueueObjectPrompt`；缺省为真。 */
  enqueuePrompts?: boolean;
  streamRegistry?: GenerationStreamRegistry;
  sourceLimits?: { maxChunkChars?: number; maxBatchChars?: number; contextChars?: number };
}

/** 资产提取的诊断摘要，原样写进任务 payload 供任务页展示（覆盖度、批次数、命中与未解析的来源）。 */
interface AssetExtractionWorkerDiagnostics {
  /** 素材装配阶段的覆盖度统计：来源/分块/批次数量、字符数、缺失的来源类型与被切分的来源 id。 */
  coverage: ReturnType<typeof assembleAssetExtractionSources>["diagnostics"];
  batchesProcessed: number;
  extractedRows: number;
  enrichedAssetIds: string[];
  /** 抽到了资产但没解析出所属剧集的条目（只有项目级来源时可预期）。 */
  usageUnresolved: Array<{ canonicalName: string; sourceChunkIds: string[] }>;
  /** 同名多候选、无法确定身份而被跳过的条目。 */
  ambiguous: Array<{ canonicalName: string; candidateAssetIds: string[] }>;
  /** 别名已属于其他资产的条目：`alias_dropped` 去掉冲突别名后已写入，`row_skipped` 整行跳过。 */
  identityConflicts: Array<{
    canonicalName: string;
    conflictingName: string | null;
    existingAssetId: string | null;
    existingAssetName: string | null;
    resolution: "alias_dropped" | "row_skipped";
  }>;
  /** 行校验失败时的 Zod 问题（路径 + 码 + 原文消息，截断）；任务失败原因只带码与路径。 */
  validationIssues?: Array<{ path: string; code: string; message: string }>;
  /** 超过 64 条被截到前 64 条的视觉文本列表（警告，不影响成功）。 */
  truncatedVisualLists?: Array<{
    canonicalName: string;
    path: string;
    originalCount: number;
    keptCount: number;
  }>;
  /** 模型输出不是合法 JSON 而在同一任务内重试的次数（最多 1）。 */
  jsonParseRetries?: number;
  /** 最近一次 JSON 解析失败的细节；只进诊断，不进 failure_reason。 */
  jsonParseDetail?: string;
  /** 模型引用了批次里不存在的原文块 id 而被丢弃的条目；该行仍有有效来源时保留。 */
  droppedUnknownSourceChunks?: Array<{ canonicalName: string; chunkId: string }>;
  /** 有行完全没有有效来源而重跑批次的次数（与 JSON 重试共用同批最多 1 次的预算）。 */
  unknownChunkRetries?: number;
}

const ASSET_VALIDATION_ISSUE_LIMIT = 8;

/** 按 Zod 问题路径取原始值，用来补出「当前几条 / 几个字符」。 */
function readRawAtPath(raw: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let current = raw;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    // zod 4 的 `issue.path` 是 `PropertyKey[]`，原始 JSON 里只可能出现字符串或数字键。
    if (typeof key !== "string" && typeof key !== "number") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

/** 单条 Zod 问题的短约束，如 `max 64, got 80`；没有可读约束的问题返回 null。 */
function assetIssueConstraint(issue: z.ZodIssue, raw: unknown): string | null {
  const value = readRawAtPath(raw, issue.path);
  const size = Array.isArray(value) || typeof value === "string" ? value.length : null;
  if (issue.code === "too_big")
    return `max ${issue.maximum}${size === null ? "" : `, got ${size}`}`;
  if (issue.code === "too_small")
    return `min ${issue.minimum}${size === null ? "" : `, got ${size}`}`;
  // zod 4 的公开 issue 不再有 v3 的 `issue.received`，实参类型改从原始值取；判别联合的错误码
  // 也从 `invalid_union_discriminator` 并入带 `options` 的 `invalid_union`。
  if (issue.code === "invalid_type") return `expected ${issue.expected}, got ${typeof value}`;
  if (issue.code === "invalid_union" && "options" in issue && issue.options)
    return `expected ${issue.options.join("|")}`;
  return null;
}

/**
 * 校验模型输出的资产行：失败时把问题记入诊断，并抛出「码 + 字段路径(约束)」的短错误，
 * 避免整段 Zod 问题数组 JSON 成为任务失败原因。路径全在 `visualSpec` 下用 `asset_visual_spec_invalid`，
 * 否则用 `asset_row_invalid`。同一路径只取第一条问题的约束；
 * 客户端 `diagnosticCodeText.ts` 按 `路径(约束)` 逗号分隔的格式解析，改格式要同步改它。
 */
function parseAssetRowOrThrowCoded<T>(
  schema: z.ZodType<T, unknown>,
  raw: unknown,
  diagnostics: AssetExtractionWorkerDiagnostics,
): T {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.slice(0, ASSET_VALIDATION_ISSUE_LIMIT).map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: truncate(issue.message, 200),
  }));
  diagnostics.validationIssues = issues;
  const shown = result.error.issues.slice(0, ASSET_VALIDATION_ISSUE_LIMIT);
  const described = new Map<string, string>();
  for (const issue of shown) {
    const path = issue.path.join(".");
    if (!path || described.has(path)) continue;
    const constraint = assetIssueConstraint(issue, raw);
    described.set(path, constraint ? `${path}(${constraint})` : path);
  }
  const code = issues.every((issue) => issue.path.startsWith("visualSpec"))
    ? "asset_visual_spec_invalid"
    : "asset_row_invalid";
  throw new Error(described.size > 0 ? `${code}:${[...described.values()].join(",")}` : code);
}

/**
 * 从 `identity_conflict` 失败消息取冲突名与已有资产 id（`Name <名> already identifies asset <id>`）。
 * 命令层只在消息里带这两项；别的冲突形态（显式 id 与规范身份不符）不匹配，返回 null，调用方跳过该行。
 */
function readIdentityConflict(message: string): {
  conflictingName: string | null;
  existingAssetId: string | null;
} {
  const match = /^Name (.+) already identifies asset (\S+)$/.exec(message);
  return { conflictingName: match?.[1] ?? null, existingAssetId: match?.[2] ?? null };
}

/**
 * 提取结果的稳定排序：先比该行来源块里最小的 priority（数值越小越接近设定层，
 * 分档见 `assetExtractionSources.ts`），再比类型、名称、来源块 id。
 * 顺序固定才能让同一份素材两次跑出同样的资产创建顺序与诊断顺序。
 */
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

/** 把一批素材块渲染成模型输入：只发 chunkId、来源标签、剧集号、上下文摘要与正文。 */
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
 * 从一批剧本剧集里提取基础资产。资产是项目级、按名字去重的；每部剧集的使用关系记在
 * `script_episode_assets` join 表里。没有任何剧本文本时退回到章节事件摘要（还没有剧本的项目）。
 *
 * 输入：payload 的 `scriptEpisodeIds` 或 `relatedObject` 指定的剧集；都没有则取项目全部剧集。
 * 幂等：资产身份由 `enrichAssetVisualSpec` 按名字/别名判重，重复提取只会补全既有资产，
 * 不会新建同名副本；诊断信息整体覆盖写回任务 payload。
 * 失败：素材为空、模型输出非法、来源块 id 不存在、身份歧义都抛错并把剧集置 failed
 * （`extractState` + `errorReason`）；失败文案取错误消息。
 * 流：键为 `generationStreamKey.assets(projectId)`，逐批推进结构化条目与诊断事件。
 * 副作用：新建资产后按 `createdAssetIds` best-effort 入队标准提示词生成
 *（`enqueuePrompts` 为 false 时跳过）。
 */
export async function runAssetExtraction(
  db: MuvkaDb,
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
    identityConflicts: [],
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
      // 同一批次最多重跑一次（重新调用 LLM），预算由「输出不是合法 JSON」与「有行没有任何有效来源块」共用，
      // 重跑后仍失败才让任务失败。
      const chunkById = new Map(batch.chunks.map((chunk) => [chunk.chunkId, chunk]));
      let rawRows: Record<string, unknown>[] | undefined;
      let rerun = false;
      while (rawRows === undefined) {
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
        let parsed: Record<string, unknown>[];
        try {
          parsed = parseJsonArray(response.text);
        } catch (err) {
          if (!(err instanceof LlmOutputJsonError)) throw err;
          diagnostics.jsonParseDetail = err.detail;
          if (rerun) throw err;
          rerun = true;
          diagnostics.jsonParseRetries = (diagnostics.jsonParseRetries ?? 0) + 1;
          continue;
        }
        const filtered = filterUnknownSourceChunks(parsed, chunkById);
        if (filtered.orphanChunkId !== null) {
          if (rerun)
            throw new Error(`asset_extract_unknown_source_chunk:${filtered.orphanChunkId}`);
          rerun = true;
          diagnostics.unknownChunkRetries = (diagnostics.unknownChunkRetries ?? 0) + 1;
          continue;
        }
        if (filtered.dropped.length > 0) {
          diagnostics.droppedUnknownSourceChunks = [
            ...(diagnostics.droppedUnknownSourceChunks ?? []),
            ...filtered.dropped,
          ];
        }
        rawRows = filtered.rows;
      }
      const parsedRows = rawRows.map((raw) => {
        const canonicalName = typeof raw.canonicalName === "string" ? raw.canonicalName : "";
        for (const report of truncatedVisualListPaths(raw.visualSpec, "visualSpec.")) {
          diagnostics.truncatedVisualLists = [
            ...(diagnostics.truncatedVisualLists ?? []),
            { canonicalName, ...report },
          ];
        }
        const row = parseAssetRowOrThrowCoded(ExtractedAssetRowSchema, raw, diagnostics);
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
        const visualSpec = parseAssetRowOrThrowCoded(
          AssetVisualSpecSchema,
          { ...row.visualSpec, aliases, sourceRefs },
          diagnostics,
        );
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
        // 别名已属于其他资产（identity_conflict）时不让整任务失败：逐个去掉冲突别名后重试该行，
        // 冲突名不是可去掉的别名（或别名都去光仍冲突）则跳过该行，其余行继续。
        let rowAliases = visualSpec.aliases;
        let enrichment: ReturnType<typeof enrichAssetVisualSpec>;
        for (;;) {
          enrichment = enrichAssetVisualSpec(
            db,
            {
              projectId: task.projectId,
              actor: "worker",
              source: "task",
              operationId: `asset-extract:${task.id}:${row.type}:${row.canonicalName}`,
            },
            {
              type: row.type,
              visualSpec: { ...visualSpec, aliases: rowAliases },
              sourceRefs,
              description: row.description,
              prompt: compileAssetImagePrompt(
                row.type,
                row.prompt.trim() || row.description.trim() || row.canonicalName,
              ),
              scriptEpisodeIds,
            },
          );
          if (enrichment.ok || enrichment.code !== "identity_conflict") break;
          const conflict = readIdentityConflict(enrichment.message);
          const record = {
            canonicalName: row.canonicalName,
            conflictingName: conflict.conflictingName,
            existingAssetId: conflict.existingAssetId,
            existingAssetName: conflict.existingAssetId
              ? (db
                  .select({ name: assets.name })
                  .from(assets)
                  .where(
                    and(
                      eq(assets.projectId, task.projectId),
                      eq(assets.id, conflict.existingAssetId),
                    ),
                  )
                  .get()?.name ?? null)
              : null,
          };
          const droppable =
            conflict.conflictingName !== null && rowAliases.includes(conflict.conflictingName);
          diagnostics.identityConflicts.push({
            ...record,
            resolution: droppable ? "alias_dropped" : "row_skipped",
          });
          streamRegistry.pushItem(task.projectId, streamKey, {
            type: "asset_identity_conflict",
            ...record,
            resolution: droppable ? "alias_dropped" : "row_skipped",
          });
          if (!droppable) break;
          rowAliases = rowAliases.filter((alias) => alias !== conflict.conflictingName);
        }
        if (!enrichment.ok && enrichment.code === "identity_conflict") {
          // 去别名后仍冲突：跳过本行（已记入诊断），继续后面的行。
          continue;
        }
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
    // 首次创建注入（设计 gap #2）：上面确定性的 `compileAssetImagePrompt` 只搭结构，
    // 没有项目风格段。
    // 每个新提取的资产都交给标准服务走一遍，让存下的 prompt 带上风格段、模型画像与校验。
    // best-effort：风格技能缺失不能让提取失败（资产已经存在，用户可以稍后重新生成）。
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

/** 流式条目的宽松 schema：只要 `canonicalName` 就推给前端，让资产逐条出现；
 * 严格校验在落库前用 `ExtractedAssetRowSchema` 做。 */
const AssetStreamRowSchema = z
  .object({ type: z.string().optional(), canonicalName: z.string() })
  .passthrough();

// ── 图片生成（异步任务型 provider） ─────────────────────────────────────────

/** 解析出的 job provider：定义（内置或用户自注册）、连接配置、模型名与可选工作流文件 id。 */
export interface ResolvedJobProvider {
  /** 内置定义或所属用户自己注册的定义。 */
  def: ProviderDef;
  config: typeof providerConfigs.$inferSelect;
  modelName: string;
  /** comfyui provider 专用：用户选定的具体工作流文件 id。 */
  workflowFileId?: string;
}

/** `resolved.def` 已按 `modelName` 特化，但它的 `models` 数组不受特化影响——这里取出该模型定义本身，
 * 好让 per-model 的 endpoint 覆盖（例如 ref2va 专属的 ComfyUI 实例）在解析 job base URL 时生效。 */
function resolvedModel(resolved: ResolvedJobProvider) {
  return resolved.def.models.find((candidate) => candidate.modelName === resolved.modelName);
}

/**
 * 解析一个能服务 `kind` 的已启用 provider：显式模型 → 全局默认绑定 → 第一个启用的连接。
 * 凭证层按 projectId 的 owner 解析（个人连接 → 系统兜底，见
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md），保证一个用户的生成不会跑在另一个用户的 key 上。
 */
export function resolveJobProvider(
  db: MuvkaDb,
  projectId: string,
  kind: "image" | "video" | "tts" | "transcription",
  modelRef?: string | null,
): ResolvedJobProvider {
  return resolveJobProviderForOwner(db, resolveOwnerIdForProject(db, projectId), kind, modelRef);
}

/**
 * 与 {@link resolveJobProvider} 同一套解析，给已经拿到 owner id 的调用方用
 * （例如私有创建域没有项目行可推导 owner，见 `runCreationGeneration`）。
 */
export function resolveJobProviderForOwner(
  db: MuvkaDb,
  ownerId: string | null,
  kind: "image" | "video" | "tts" | "transcription",
  modelRef?: string | null,
): ResolvedJobProvider {
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) =>
    hydrateProviderConfig(entry.config),
  );
  const enabled = new Map(configs.map((c) => [c.providerId, c]));

  // owner 的显式默认与请求冻结的 pin 都在候选之前解析，两者的先后是语义问题：
  // 带 pin 的请求（作曲器选过模型、生产任务冻结过 model）必须先按 pin 解析——
  // 默认模型只是「没有 pin 时」的偏好。默认先于 pin 会让 dispatch 点的
  // 「冻结模型必须仍被服务」校验把每个 pin ≠ 默认的合法请求都判成 model_binding_missing。
  // pin 已失效才落回默认/绑定/首个，此时 dispatch 点的比对仍给出类型化失败，绝不静默回退（D-004）。
  const explicit = ownerDefaultModelSource(db, ownerId, kind);
  const sel = parseMediaModelRef(modelRef);
  if (!sel.modelName && explicit?.unavailable) {
    throw new Error(
      `connection_unavailable: the connection for your default ${kind} model is disabled or deleted — re-enable it or pick another default in Settings`,
    );
  }

  const candidates: ResolvedJobProvider[] = [];
  // 定义按 owner 解析（D-005）：用户自己注册的连接与内置连接一样能服务图/视频/TTS 生成，
  // 别人的定义在这里不可见。
  for (const def of visibleProviderDefinitions(db, ownerId)) {
    const config = enabled.get(def.id);
    if (!config) continue;
    for (const m of def.models) {
      // 把 transport/endpoint 特化到该模型，多模态 provider 才能让每种模态走自己的 API，
      // 而共用同一份凭证。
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

  if (sel.modelName) {
    const match = candidates.find(
      (c) => c.modelName === sel.modelName && (!sel.providerId || c.def.id === sel.providerId),
    );
    if (match) return { ...match, workflowFileId: sel.workflowFileId };
  }

  if (explicit?.unavailable) {
    throw new Error(
      `connection_unavailable: the connection for your default ${kind} model is disabled or deleted — re-enable it or pick another default in Settings`,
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
    const bsel = parseMediaModelRef(binding.modelName);
    const match = candidates.find(
      (c) => c.def.id === binding.providerId && c.modelName === bsel.modelName,
    );
    if (match) return { ...match, workflowFileId: bsel.workflowFileId };
  }
  const first = candidates.find((candidate) =>
    allowsImplicitModelDefault(resolvedModel(candidate)),
  );
  if (!first) throw new Error(`No ${kind} model available`);
  return first;
}

/**
 * 图片模型定义声明的参考位上限：唯一派生点是 `inputContractFromModel` 的 `identity_ref` 槽位
 * （D-017）——`multi_reference` 8 张、`single_image` 1 张，只声明 `text` 的模型没有该槽位（0 张）。
 *
 * 入口路由（`storyboardImageModelRouting.ts` 的声明容量判据）与 worker 的能力画像共用它，
 * 避免「入口按一套数判、派发按另一套发」。
 */
export function declaredImageReferenceLimit(model: ModelDef): number {
  const slot = inputContractFromModel(model).slots.find((entry) => entry.role === "identity_ref");
  return slot?.max ?? 0;
}

/**
 * 某个图像模型 ref 在本次派发里会落到哪个模型定义，以及它声明的参考位上限（未核实返回 null）。
 *
 * 走的是派发同一条解析链（`resolveJobProvider`：owner 显式默认、连接启用、`providerId::` 前缀与
 * ComfyUI 工作流后缀都在内），但只读不写、不发请求。返回 null 的三种情况都表示「入口不在这里判」：
 *   - ref 解析不出同名模型（连接未启用 / 已删除、stale pin 落到别的模型）——这些是连接 / 配置类
 *     失败面的事，另有诊断码，入口不改判、也不替用户换模型；
 *   - 解析到的模型定义里找不到该模型；
 *   - 契约派生抛错（非法组合；派发时会在同一处契约校验失败）。
 */
export function imageModelReferenceLimit(
  db: MuvkaDb,
  projectId: string,
  modelRef: string,
): number | null {
  const selected = parseMediaModelRef(modelRef);
  if (!selected.modelName) return null;
  try {
    const resolved = resolveJobProvider(db, projectId, "image", modelRef);
    if (resolved.modelName !== selected.modelName) return null;
    const model = resolvedModel(resolved);
    if (!model || model.kind !== "image") return null;
    return declaredImageReferenceLimit(model);
  } catch {
    return null;
  }
}

/**
 * 提交一次异步作业并轮询到结束，返回远端结果 URL。只支持 `generic_async_job` transport；
 * ComfyUI 在这里是显式失败（走 `dispatchJob` 里的 `runComfyJob` 分支），
 * 其他 transport 报「不能跑生成作业」。
 * `onProviderSubmitted` 在 provider 接受提交的那一刻回调一次，用于持久化回执与释放调度槽位。
 */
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
 * 同步图片生成：URL 交统一下载，base64 先检查预算与容器签名再落盘；只返回可信的结果引用。
 * 提交观察者拿到 URL 或固定的内联标记，用于区分已收到结果与尚未提交，不伪造可恢复作业号。
 */
async function runOpenAiImageJob(
  db: MuvkaDb,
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
    { signal, fetchImpl: providerPolicyFetch },
  );

  const url = result.urls[0];
  if (url) {
    onProviderSubmitted?.(url);
    return url;
  }
  onProviderSubmitted?.("inline_image");
  const encoded = result.b64[0] ?? "";
  if (encoded.length > Math.ceil(MAX_GENERATED_MEDIA_BYTES / 3) * 4) {
    throw new ResourceBudgetError("generated_media", MAX_GENERATED_MEDIA_BYTES);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error("image_inline_invalid");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
    throw new Error("image_inline_invalid");
  }
  const mime = ["image/png", "image/jpeg", "image/webp", "image/gif"].find((candidate) =>
    matchesDeclaredMediaType(bytes, candidate),
  );
  if (!mime) throw new Error("image_inline_invalid");
  return storeBytes(db, bytes, "images", mime);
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
 * 让适配引擎把出站 payload 整理成模型要的形状：推导该模型的输入契约，把收集到的意图投影上去
 * （角色映射、按能力封顶、用户请求上限），再补上模型 id。缺必填输入时以人话原因快速失败，
 * 不把原始诊断信息丢给用户。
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
 * 解析要跑的 ComfyUI 工作流：给了 `fileId` 且存在就用它（pin 是硬选择，容量不符交给投影门报错）；
 * 没给时在该 kind 的候选里按确定规则选一份：已适配完成（`ready`）优先，其次注册时间新者优先，最后按
 * id 升序打破同时间戳——同一批注册的多份工作流不能因 SQLite 行顺序而时而选这份时而选那份。
 * `providedReferenceImages` 是这次生成能提供的参考图数（只由 image 派发传入）：给了它就在 ready 档里
 * 按容量选可行的（见 {@link pickComfyWorkflowFile}），避免 0 参考的意图撞上 N 参考工作流的确定性失败。
 * 没有任何 `ready` 时才退回其他状态的工作流（保持旧行为）。有多个候选时把选中的工作流 id 记进审计轨迹。
 * D-004：指定的 id 解析不到是类型化失败——冻结引用已死，必须由调用方重新选择；静默换成最新工作流
 * 会执行请求从未选过的东西。
 */
export function resolveComfyWorkflow(
  db: MuvkaDb,
  kind: "image" | "video",
  fileId?: string,
  providedReferenceImages?: number,
): { id: string; json: string } {
  if (fileId) {
    const selected = db
      .select({ id: comfyApiFiles.id, json: comfyApiFiles.json })
      .from(comfyApiFiles)
      .where(eq(comfyApiFiles.id, fileId))
      .get();
    if (selected) return selected;
    // 升级前就配好的连接没有新增的内置 studio 工作流行；钉住的内置 id 缺失时补注册再查一次。
    if ((Object.values(COMFYUI_LOCAL_WORKFLOW_IDS) as string[]).includes(fileId)) {
      ensureBuiltinStudioWorkflows(db);
      const seeded = db
        .select({ id: comfyApiFiles.id, json: comfyApiFiles.json })
        .from(comfyApiFiles)
        .where(eq(comfyApiFiles.id, fileId))
        .get();
      if (seeded) return seeded;
    }
    throw new Error(
      `workflow_binding_missing: the selected workflow (${fileId}) no longer exists — re-register it or pick another workflow in Settings → ComfyUI`,
    );
  }
  const candidates = db
    .select({
      id: comfyApiFiles.id,
      json: comfyApiFiles.json,
      status: comfyApiFiles.status,
      createdAt: comfyApiFiles.createdAt,
    })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.kind, kind))
    .all();
  const ordered = [...candidates].sort(
    (left, right) =>
      Number(right.status === "ready") - Number(left.status === "ready") ||
      right.createdAt - left.createdAt ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  );
  const file = pickComfyWorkflowFile(ordered, providedReferenceImages);
  if (!file) {
    throw new Error(
      `No ComfyUI ${kind} workflow registered. Add an API-format workflow in Settings → ComfyUI first.`,
    );
  }
  if (candidates.length > 1) {
    auditOwner.event("provider_reference", {
      phase: "comfy_workflow_resolution",
      kind,
      workflowId: file.id,
      candidateCount: candidates.length,
      pinned: false,
    });
  }
  return { id: file.id, json: file.json };
}

/**
 * 无 pin 时的选档：给了这次能提供的参考图数，就先按容量过滤——工作流需要的参考图数
 * （{@link comfyRequiredReferenceImages} 探测 LoadImage 位与必填链槽）不得超过能提供的数量，
 * 容量恰好相等的优先，其次可行档里容量最大的（尽量用上参考）。一个可行档都没有时维持既有
 * 顺序（最新 ready），让投影门给出「还差几张参考图」的可行动错误，而不是在这里猜一份。
 * 探测失败的 JSON 视为无容量信息，只留在兜底档。没给约束时行为与旧版完全一致。
 */
function pickComfyWorkflowFile(
  ordered: Array<{ id: string; json: string }>,
  providedReferenceImages?: number,
): { id: string; json: string } | undefined {
  const first = ordered[0];
  if (typeof providedReferenceImages !== "number" || !first) return first;
  const capacity = new Map<string, number | null>();
  for (const file of ordered) {
    try {
      capacity.set(
        file.id,
        comfyRequiredReferenceImages(probeComfyWorkflow(JSON.parse(file.json)).mapping),
      );
    } catch {
      capacity.set(file.id, null);
    }
  }
  const feasible = ordered.filter((file) => {
    const required = capacity.get(file.id);
    return typeof required === "number" && required <= providedReferenceImages;
  });
  const exact = feasible.filter((file) => capacity.get(file.id) === providedReferenceImages);
  const byCapacityDesc = [...feasible].sort(
    (left, right) => (capacity.get(right.id) ?? 0) - (capacity.get(left.id) ?? 0),
  );
  return exact[0] ?? byCapacityDesc[0] ?? first;
}

/** 判重时「同批」的时间窗：同一项目在这段时间内出的图互相比较字节。 */
const DUPLICATE_OUTPUT_WINDOW_MS = 30 * 60_000;
/** 判重最多比较的近期候选数，避免大项目里每张图都哈希几百个文件。 */
const DUPLICATE_OUTPUT_MAX_COMPARED = 50;

/**
 * 出图入库后找同批里字节完全相同的其他目标的图（提示词不同却出同一张图，常见于网关串结果，D-058）。
 *
 * 只比较同项目、近 `windowMs` 内、已成功、目标不同（`targetKind + targetId`）的图片候选，
 * 最多 {@link DUPLICATE_OUTPUT_MAX_COMPARED} 条；本图算不出哈希（远端引用、读不到）时返回 null，
 * 绝不因判重失败影响出图。只读，不改库。
 */
export function detectDuplicateImageOutput(
  db: MuvkaDb,
  input: { projectId: string; candidateId: string; nowMs?: number; windowMs?: number },
): {
  sha256: string;
  duplicates: Array<{ candidateId: string; targetKind: string; targetId: string }>;
} | null {
  const current = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, input.candidateId),
        eq(mediaCandidates.projectId, input.projectId),
      ),
    )
    .get();
  if (!current?.filePath) return null;
  const sha256 = mediaCandidateBodyHash({ filePath: current.filePath });
  if (!sha256) return null;
  const since = (input.nowMs ?? Date.now()) - (input.windowMs ?? DUPLICATE_OUTPUT_WINDOW_MS);
  const recent = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.state, "succeeded"),
        gte(mediaCandidates.createdAt, since),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .limit(DUPLICATE_OUTPUT_MAX_COMPARED)
    .all();
  const duplicates = recent
    .filter(
      (other) =>
        other.id !== current.id &&
        other.filePath &&
        !(other.targetKind === current.targetKind && other.targetId === current.targetId) &&
        mediaCandidateBodyHash({ filePath: other.filePath }) === sha256,
    )
    .map((other) => ({
      candidateId: other.id,
      targetKind: other.targetKind,
      targetId: other.targetId,
    }));
  return duplicates.length > 0 ? { sha256, duplicates } : null;
}

/**
 * 把重复出图告警写进任务诊断（`payload.outputDiagnostics.duplicateOutput`）并记审计事件；
 * best-effort，判重或写诊断失败都不影响这张图的交付。
 */
function recordDuplicateImageOutput(db: MuvkaDb, task: TaskRow, candidateId: string): void {
  try {
    const duplicate = detectDuplicateImageOutput(db, { projectId: task.projectId, candidateId });
    if (!duplicate) return;
    auditOwner.event("provider_reference", {
      phase: "duplicate_image_output",
      candidateId,
      sha256: duplicate.sha256,
      duplicateCount: duplicate.duplicates.length,
    });
    recordTaskOutputDiagnostic(db, task, "duplicateOutput", { candidateId, ...duplicate });
  } catch {
    // 告警是附加信息，不能让已经成功的生成失败。
  }
}

/** 内联媒体引用的扩展名 → MIME；集合与 storage 落盘允许的 content-type 对应。 */
const INLINE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
};

/**
 * 把本地媒体引用读成内联 base64 data URL；http(s)/data 引用原样返回。
 *
 * 厂商 multimodal content 的 url 只认 http(s):// 或 `data:...;base64`——本地 data ref 物化出的
 * 宿主路径直接发给厂商会被异步拒绝（MiniMax 2013 invalid param），所以本地文件必须先内联。
 * 扩展名推断不出时按 `fallbackMime` 兜底，调用方按素材模态给出。
 */
async function mediaToInlineUrl(value: string, fallbackMime: string): Promise<string> {
  if (/^(https?:|data:)/i.test(value)) return value;
  const buf = await readFile(value);
  const ext = value.split(".").pop()?.toLowerCase();
  const mime = (ext !== undefined && INLINE_MIME_BY_EXT[ext]) || fallbackMime;
  return `data:${mime};base64,${buf.toString("base64")}`;
}

/** 把本地图片引用转成内联 base64 data URL（给接受 base64/URL 的厂商）；
 * 已经是远端 URL 的原样返回。 */
async function imageToInlineUrl(value: string): Promise<string> {
  return mediaToInlineUrl(value, "image/jpeg");
}

/**
 * 每次视频 dispatch 实际发给 provider 的时长：意图里的显式值，否则模型声明的默认时长——
 * 绝不允许 0 秒的免费调用（D-007）。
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
 * 单次媒体 dispatch 的官方积分计费（D-007/D-008）：调用 provider 之前先按报价（最大单位数）预留，
 * 成功后按实际单位数结算，结果未知时保留预留待人工对账，只有确认被 provider 拒绝才释放。
 * 个人连接与不限量管理员不计费。请求引用按逻辑请求稳定（任务 + 镜头序号），
 * 因此重试或恢复的 dispatch 不会为同一份工作重复付费。
 */
async function billedMediaDispatch<T>(
  db: MuvkaDb,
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

/**
 * 走某厂商自有 transport（Seedance / Hailuo / Vidu / Wan）跑一个视频作业：把意图映射成该厂商的
 * params，参考图内联成 data URL，再交给 `runVendorVideoJob`。
 *
 * 负向提示按 D-020 处理：先按 `splitNegativeSegment` 把嵌在自由文本里的负向段拆回来，
 * 只有模型声明 `supportsNegativePrompt` 时才发送（D-018），否则用户输入会被静默丢弃；
 * `generateAudio` 同样以模型声明为准。
 */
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

  // D-020：嵌在自由文本里的负向提示（`joinNegativeSegment` 写入）在这里拆出来，
  // 发出的 prompt 保持干净。
  // 嵌入值优先于信封里的负向模板。
  const { main: promptText, negative: embeddedNegative } = splitNegativeSegment(
    intent.content.text,
  );
  const negativeText = embeddedNegative || intent.content.negative;

  const params: VideoJobParams = {
    modelName: resolved.modelName,
    prompt: promptText,
    // D-018：只有模型确实声明了负向提示能力才发送，否则用户输入会被静默丢弃。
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

/** 编译后的视频 dispatch 三件套：编译结果、能力画像与素材位置表（materialId → 本地路径）。 */
interface CompiledVideoDispatch {
  compiled: CompiledRequest;
  profile: CapabilityProfile;
  materialLocations: Readonly<Record<string, string>>;
  /**
   * 仅旧视频检查点使用：完成载荷准备后、非幂等提交前持久化未知受理状态。
   * ComfyUI 路径改由传输层在参考图上传完成、`/prompt` 发出前一刻调用（D-210），
   * 此前的失败仍是 `generating`，按「未送达」处理。
   */
  onSubmitting?: () => void;
  /** ComfyUI 的提交身份（D-211）：视频派发传候选 id，恢复循环凭它向网关对账。 */
  clientId?: string;
}

/** 把首帧/尾帧/参考图统一换成内联 data URL；没有这些素材的作业原样返回。 */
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

/** 冻结模型参数不可用于本次请求：重跑只会得到同样结果，所以永不重试。 */
class VideoModelParameterError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: "model_parameter_invalid" | "model_parameter_condition_unmet") {
    super(code);
    this.name = "VideoModelParameterError";
  }
}

/** 读任务 payload 里制作页冻结的参数；形状非法属永久失败，空列表与缺省等价。 */
function readTaskModelParameters(task: TaskRow) {
  const raw = (task.payload as { modelParameters?: unknown } | null)?.modelParameters;
  if (raw === undefined) return [];
  const parsed = AppliedModelParameterSchema.array().max(16).safeParse(raw);
  if (!parsed.success) throw new VideoModelParameterError("model_parameter_invalid");
  return parsed.data;
}

/**
 * 把冻结参数写进编译快照并重算身份哈希，使参数进入候选的 `generationSnapshotRef` 与派发。
 * 编译出无原生音轨、而参数声明 `appliesWhen: "native_audio"` 时直接失败，不静默丢弃。
 */
function withFrozenModelParameters(
  compiled: CompiledRequest,
  applied: ReturnType<typeof readTaskModelParameters>,
  model: Extract<ModelDef, { kind: "video" }>,
): CompiledRequest {
  if (applied.length === 0) return compiled;
  if (!compiled.snapshot.parameters.generateAudio) {
    const nativeAudioWireKeys = new Set(
      (model.parameters ?? [])
        .filter((spec) => spec.appliesWhen === "native_audio")
        .map((spec) => spec.wireKey),
    );
    if (applied.some((parameter) => nativeAudioWireKeys.has(parameter.wireKey))) {
      throw new VideoModelParameterError("model_parameter_condition_unmet");
    }
  }
  const snapshot = {
    ...compiled.snapshot,
    parameters: { ...compiled.snapshot.parameters, modelParameters: [...applied] },
  };
  snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
  return { ...compiled, snapshot };
}

/**
 * 走厂商 transport 提交已编译的视频请求：用编译快照里的参数映射出厂商 params，
 * 内联素材后交给 `runVendorVideoJob`。transport 不是厂商视频 transport 时直接抛错——
 * 这条路径只服务厂商 REST，本地 ComfyUI 与 generic async job 各有自己的分支。
 */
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
      ...(snapshot.parameters.modelParameters?.length
        ? { modelParameters: snapshot.parameters.modelParameters }
        : {}),
    },
  } satisfies CompiledVideoJobInput);
  const inlinedParams = await inlineVendorVideoParams(params);
  dispatch.onSubmitting?.();
  return runVendorVideoJob(
    resolved.def.transport,
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    inlinedParams,
    { signal, onSubmitted: onProviderSubmitted, fetchImpl: providerPolicyFetch },
  );
}

/**
 * 按解析出的 provider transport 跑一次生成（本地 ComfyUI 工作流、厂商 REST 轮询、
 * 或通用异步作业 API），并把结果落到本地对象存储。导出是给自带请求/尝试记账的调用方
 *（例如下面的首页生成 worker）复用与旧项目页面完全相同的连接，而不是各自再实现一套
 * per-transport 提交。
 *
 * 返回值是本地存储引用。厂商路径会把远端结果拉回本地（`storeRemoteAsset` 只信任 provider 源站）；
 * 通用异步作业路径把首帧/尾帧角色改写成 `identity_ref` 后再投影到输入契约。
 */
export async function dispatchJob(
  db: MuvkaDb,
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
  let remoteUrl: string;
  if (resolved.def.transport === "comfyui") {
    // 无 pin 的 image 派发按这次能提供的参考图数选档：0 参考的意图不能落到 N 参考工作流上
    // （投影门会确定性失败）。video 不传约束：H3 容量走可选链槽，语义不同。
    const workflow = resolveComfyWorkflow(
      db,
      kind,
      resolved.workflowFileId,
      kind === "image" ? comfyProvidedReferenceImages(providerIntent) : undefined,
    );
    // 未知受理检查点推迟到 `/prompt` 发出前一刻（D-210）；client_id 用候选 id，供对账（D-211）。
    remoteUrl = await runComfyJob(
      providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved)),
      workflow.json,
      providerIntent,
      signal,
      onProviderSubmitted,
      compiledVideo
        ? { clientId: compiledVideo.clientId, onBeforeQueue: compiledVideo.onSubmitting }
        : undefined,
    );
  } else if (resolved.def.transport === "openai_image") {
    remoteUrl = await runOpenAiImageJob(
      db,
      resolved,
      kind,
      providerIntent,
      signal,
      onProviderSubmitted,
    );
  } else {
    const payload = buildJobPayload(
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
    );
    compiledVideo?.onSubmitting?.();
    remoteUrl = await submitAndPoll(resolved, payload, signal, onProviderSubmitted);
  }
  // 把远端结果拉回本地对象存储，让预览不依赖 provider 是否在线；已经是本地路径的原样返回。
  return storeRemoteAsset(db, remoteUrl, kind === "video" ? "videos" : "images", signal, [
    new URL(providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved))).origin,
  ]);
}

/** 把意图里的素材引用转成 provider 能读的形态：远端 URL 原样保留，其余按 Data Root 相对引用
 * 解析成宿主绝对路径（`materializeForProvider` 抛错说明引用本身非法）。 */
function materializeIntentForProvider(intent: GenerationIntent): GenerationIntent {
  return {
    ...intent,
    material: intent.material.map((item) => ({
      ...item,
      value: materializeForProvider(item.value),
    })),
  };
}

/** 图片 worker 能驱动的四种目标；同一个 worker 换不同的状态行。 */
type ImageTargetKind = GenerationTargetKind;

/**
 * 为一次图片 dispatch 拼能力画像：引用上限取 {@link declaredImageReferenceLimit}（`multi_reference`
 * 8 张、`single_image` 1 张、纯文本 0 张），时长上下限都写 1 ms（图片没有时长概念），
 * 分辨率与画幅优先用请求值，否则取模型默认。仅用于本次编译，不落库。
 *
 * 与入口路由共用同一份声明容量：入口在建任务前按它拒绝放不下的目标，这里按它决定发不发参考图。
 */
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
  const maxImages = declaredImageReferenceLimit(model);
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
 * worker 解析出的视频部署绑定到哪个 production 服务族
 * （`packages/providers/src/productionProfiles.ts`）。H3 与旧的 Hailuo v1 共用
 * `minimax_video` transport，所以命名服务的是控制模型 id，而不是 transport。
 */
const VIDEO_PRODUCTION_SERVICE_BY_MODEL: Readonly<Record<string, ProductionServiceFamily>> = {
  [MINIMAX_H3_MODEL]: "minimax_h3_v2",
};

/**
 * 本 worker 的视频 transport 实际实现了哪些模式，按 production 服务声明。依据来自 transport 自身的
 * 证据，而不是 `promptFormat`——后者描述的是提示词形状：H3 v2 的 body builder 输出
 * `first_frame` / `last_frame` / `reference_image` 槽位，校验器允许两种载体单独出现但拒绝混用
 * （`packages/providers/src/vendorVideo.ts` 的 `buildHailuoV2Body` /
 * `validateVendorVideoParams`，D-018）。
 */
const VIDEO_IMPLEMENTED_MODES: Partial<
  Readonly<Record<ProductionServiceFamily, readonly GenerationMode[]>>
> = {
  minimax_h3_v2: ["text", "first", "last", "first_last", "reference"],
};

/**
 * 已解析部署的权威模式契约：模型绑定到已声明的 production 服务时，取自 production 准入解析器。
 * production 未声明的部署（通用、ComfyUI、Vidu、Wan 目录项）返回 `undefined`，继续走下面的
 * `promptFormat` 推导。
 *
 * 账号与健康在这里按后续 dispatch 同样的口径声明：`resolveJobProvider` 已经选出了配置好的
 * provider，worker 自己没有健康探测（transport 会再验一次真实连接）。用解析器是为了拿它声明的
 * 契约（模式与 `exclusiveModePairs`），不是再加一道准入闸门。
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

/**
 * 为一次视频 dispatch 拼能力画像：模式取 production 权威契约，没有则按 `promptFormat` 推导；
 * 时长上下限取模型声明时长的最小/最大值（通用异步 provider 下限放宽到 1 秒）；
 * ComfyUI 还会记下工作流 id 与内容 hash，profileId 里带 hash 前 12 位，
 * 让「换了工作流」在画像层面可见。仅用于本次编译，不落库。
 */
function videoCapabilityProfile(db: MuvkaDb, resolved: ResolvedJobProvider): CapabilityProfile {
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

  // `minimax_h3_reference` 指的是 Ref2VA 的提示词形状，不是「只能参考图」：H3 同样声明 FL2VA
  // 首尾帧，与 Ref2VA 参考图互斥（D-009/D-018）。没有权威契约时，过了门禁的关键帧永远排不进
  // 帧载体，所以只要存在绑定，模式与互斥就取 production 准入的声明。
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

/**
 * 从编译结果与素材位置表拼出视频意图：首帧/尾帧保留原角色，`reference_image` 统一映射成
 * `identity_ref` 并带上 `语义角色:materialId` 标签；位置表里没有的引用直接丢弃
 *（素材未参与本次编译）。
 * 时长/画幅/分辨率取自冻结快照的参数。
 */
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

/** D-305：口型图路线把本镜台词预混作为 `audio_follow` 素材送入意图；没有路线时原样返回。 */
function withDialogueAudio(
  intent: GenerationIntent,
  route: { audioRef: string } | null,
): GenerationIntent {
  if (!route) return intent;
  return {
    ...intent,
    material: [...intent.material, { role: "audio_follow", value: route.audioRef }],
  };
}

/**
 * 找出该视频轨可以当首帧用的关键帧，供载体规划选用。四个条件缺一不可：连续性素材里存在
 * 带内容 hash 的 `first_frame`；轨引用的分镜图 candidate 已成功且被选中；该 candidate 的门证据合格
 *（自动 `pass`，或未过期的人工批准 `manual`；驳回不算）；素材有本地位置。任何一条不满足都返回 `undefined`，
 * 由 `planContinuityCarriers` 退回到没有关键帧的规划。
 */
async function qualifiedTrackKeyframe(
  db: MuvkaDb,
  projectId: string,
  trackId: string,
  continuity: CompiledContinuityMaterials,
  decodeKeyframe?: DecodeGrayImage,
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
    .select()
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
  // 与选中 owner 同一口径读门证据：`pass`，或未过期且决定为批准的人工决定（`manual`）合格；
  // 驳回、指纹过期、未检查与无法验证的旧候选都不合格。
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId,
    candidateKind: "media_candidate",
    candidateId: candidate.id,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
    legacyErrorReason: candidate.errorReason,
  });
  if (gate.stale || (gate.status !== "pass" && gate.status !== "manual")) return undefined;
  // D-314：版式 / 复制存疑的首帧必须有人工批准才能派发（自动 `pass` 不够）。命中率约 9% 且需人工判，
  // 所以是「需确认」不是硬拒绝；评估不了（解码失败）不拦。
  if (candidate.filePath && gate.status !== "manual") {
    const evidence = await assessKeyframe({
      framePath: materializeForProvider(candidate.filePath),
      referencePaths: continuity.manifest.materials
        .filter((material) => material.semanticRole === "identity")
        .flatMap((material) => {
          const referenceLocation = continuity.locations[material.materialId];
          return referenceLocation ? [materializeForProvider(referenceLocation)] : [];
        }),
      decode: decodeKeyframe,
    });
    if (evidence && evidence.suspicions.length > 0) {
      throw new KeyframeConfirmationRequiredError(trackRef.storyboardId, evidence);
    }
  }
  return {
    storyboardId: trackRef.storyboardId,
    contentHash: frame.contentHash,
    imagePath: location,
    subjectIds: frame.subjectIds,
    gatePassed: true,
  };
}

/** 把编译后请求的素材位置映射回意图的 material：providerRole 决定角色，
 * 标签沿用原意图里同一位置的标签（用于观测哪张图对应哪个语义角色）。 */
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

/** 把快照与投影诊断拼成写入 candidate 的 `generationSnapshotRef`。 */
function frozenImageSnapshot(
  snapshot: Record<string, unknown>,
  projectionDiagnostics: ReturnType<typeof compileImageGenerationRequest>["projectionDiagnostics"],
): string {
  // 诊断解释的是旧 transport 的投影过程，刻意放在 `snapshot.canonicalHash` 之外：它们不是请求身份。
  return JSON.stringify({ ...snapshot, projectionDiagnostics });
}

/**
 * 连续性质量检查的可注入接缝：生产接线用项目的文本模型，让 T028 评估器调用它；
 * 测试注入确定性分析器，保证进程内不发任何 provider 或视觉请求。
 */
export interface ContinuityQualityWiring {
  analyzeFrame?: ContinuityVisionAnalyzer;
  visionModelId?: string | null;
  runCommand?: FfmpegCommandRunner;
  extractVideoFrames?: ContinuityQualityEvaluatorDependencies["extractVideoFrames"];
}

/**
 * 组装连续性质量评估依赖：有注入的 `analyzeFrame` 就用注入的；否则用项目默认文本模型建一个
 * 视觉分析器（`defaultTextModelName` 返回 null 时不给分析器，评估退化为只看门禁证据）。
 * 返回的 `visionModelId` 优先用接线方指定的值，否则用解析出的文本模型。
 */
function continuityQualityDependencies(
  db: MuvkaDb,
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

/** 素材语义角色 → 连续性检查用的主体类别；只有这三种角色会被检查。 */
const CONTINUITY_SUBJECT_KINDS = {
  identity: "character",
  scene: "scene",
  prop: "prop",
} as const;

/**
 * 取一个主体（资产或衍生资产）的规范化 visualSpec：资产直接读自己的结构化字段；
 * 衍生资产回落到基础资产。读不到或格式不可用时返回 null，该主体不参与对比。
 */
function subjectVisualSpec(
  db: MuvkaDb,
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
 * 生成后检查必须覆盖的主体：冻结清单里每个对某个视觉素材负责、且存在可对比的规范化 visualSpec 的
 * 主体。没有规范化证据的主体跳过——它们的素材只作为文本约束，不算静默通过。
 */
export function continuityQualitySubjects(
  db: MuvkaDb,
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
 * 生成后选择契约（D-010/D-011/D-014）：生成成功只产生证据。`selectable` 为真才允许入库为选中，
 * `provisional` 让新对象在等待门禁判定期间仍可用（判定 worker 给不出）。
 */
interface GeneratedCandidateSelection {
  selectable: boolean;
  provisional: boolean;
  gate: MediaCandidateGateEvidence | null;
  evaluationStatus: ContinuityQualityStatus | null;
}

/**
 * 跑一次生成后连续性评估：解析依赖后交给 `assessGeneratedCandidateContinuity`，
 * 把结果压成选择契约。门禁没判失败就算 `provisional`——只有明确 fail 才收紧。
 * 评估失败会向上抛（调用方在 catch 里决定对象终态）。
 */
async function assessGeneratedCandidate(
  db: MuvkaDb,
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

/** 记一次连续性选择判定到审计轨迹：门禁状态、评估状态、是否过期、最终是否可选中。 */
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

/**
 * 图片与视频载体规划失败写进任务 `failure_reason` 的文本：`码:英文说明`，再附上判定详情里可机读的拒绝原因
 * （`[referenceRejection=… frameRejection=…]`）。
 *
 * 为什么要带详情：`reference_capacity_insufficient` 有三个成因——模型没有参考位、参考图超容量、
 * 缺已批准的关键帧；客户端 `diagnosticCodeText` 的 `detailVariants` 就靠这段文字分叉。只抛码会让
 * 三者退化成同一句「所选模型放不下这么多参考图。」，把「换模型」说成「精简参考图」
 * （2026-10-12 图片参考容量准入 D-005）。形状与视频路径的 `码:说明` 一致；判定详情由 planner 给，
 * 这里只做确定性拼装，不改 planner 的返回值。
 */
function carrierPlanFailureReason(failure: ContinuityCarrierPlanFailure): string {
  const reasons: string[] = [];
  for (const key of ["referenceRejection", "frameRejection"] as const) {
    const value = failure.details[key];
    if (typeof value === "string" && value) reasons.push(`${key}=${value}`);
  }
  const detail = reasons.length > 0 ? ` [${reasons.join(" ")}]` : "";
  return `${failure.code}:${failure.message}${detail}`;
}

/**
 * 拉片 worker 的外部能力：识别模型解析与识别任务创建（`worker_internal` 入口）、视觉分析器工厂。
 * 按任务构造，分析器的用量记到本任务的项目；识别 / 视觉模型都由项目当前配置决定，缺失即不可用。
 */
function referenceBreakdownDeps(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  task: TaskRow,
): ReferenceBreakdownDeps {
  return {
    transcription: {
      resolve: (_db, projectId) => {
        try {
          const resolved = resolveJobProvider(db, projectId, "transcription", null);
          const model = resolved.def.models.find(
            (candidate) =>
              candidate.kind === "transcription" && candidate.modelName === resolved.modelName,
          );
          if (model?.kind !== "transcription") return null;
          return {
            modelRef: `${resolved.def.id}::${resolved.modelName}`,
            responseShape: model.responseShape,
          };
        } catch {
          return null;
        }
      },
      createTask: ({ projectId, breakdownId, modelRef }) => {
        assertTaskEntrypoint("speech_transcription", "worker_internal");
        const created = taskCenter.createOrReuseActive({
          projectId,
          type: "speech_transcription",
          relatedObject: { kind: "reference_breakdown", id: breakdownId },
          model: modelRef,
          description: "Dialogue recognition",
          payload: { desc: { key: "speech_transcription", params: {} } },
        });
        return { id: created.task.id };
      },
    },
    vision: {
      createAnalyzer: ({ modelName, providerId, signal }) =>
        createBreakdownShotAnalyzer({
          model: `${providerId}::${modelName}`,
          call: (request) =>
            buildRecordingLlmClient(db, task.projectId, `task:${task.type}`).call(request),
          abortSignal: signal,
        }),
    },
  };
}

/**
 * 识别 worker 的外部能力：识别 provider 按任务冻结的模型 ref 解析；块 checkpoint 经拉片命令写库。
 * `projectId` 隔离取自任务行；台词不再 `pending` 或 taskId 不一致一律视为被取代（`task_superseded`）。
 */
function speechTranscriptionDeps(db: MuvkaDb, task: TaskRow): SpeechTranscriptionDeps {
  const projectId = task.projectId;
  const store: SpeechTranscriptionStore = {
    load: (breakdownId) => {
      const row = db
        .select()
        .from(referenceBreakdowns)
        .where(
          and(
            eq(referenceBreakdowns.id, breakdownId),
            eq(referenceBreakdowns.projectId, projectId),
          ),
        )
        .get();
      if (!row) return null;
      const dialogue = BreakdownDialogueSchema.safeParse(row.dialogue);
      if (!dialogue.success || dialogue.data.state !== "pending") return null;
      const version = db
        .select({ dataRef: mediaAssetVersions.dataRef })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.id, row.sourceMediaVersionId))
        .get();
      if (!version) return null;
      const workDir = resolveDataPath(`storage/intermediate/breakdowns/${breakdownId}/speech`);
      mkdirSync(workDir, { recursive: true });
      return {
        sourcePath: resolveDataPath(version.dataRef),
        workDir,
        chunks: dialogue.data.chunks,
      };
    },
    recordChunk: (breakdownId, taskId, chunk) => {
      const result = recordTranscriptChunk(db, {
        projectId,
        breakdownId,
        expectedTranscriptTaskId: taskId,
        chunk,
      });
      if (result.ok) return { ok: true };
      const code = (result as { details?: { code?: string } }).details?.code;
      if (code === "task_superseded" || code === "breakdown_not_found") {
        return { ok: false, code: "task_superseded" };
      }
      throw new Error(code ?? "transcript_chunk_write_failed");
    },
    attach: (breakdownId, taskId, info) => {
      const row = db
        .select({ dialogue: referenceBreakdowns.dialogue })
        .from(referenceBreakdowns)
        .where(
          and(
            eq(referenceBreakdowns.id, breakdownId),
            eq(referenceBreakdowns.projectId, projectId),
          ),
        )
        .get();
      const dialogue = BreakdownDialogueSchema.safeParse(row?.dialogue);
      if (
        !dialogue.success ||
        dialogue.data.state !== "pending" ||
        dialogue.data.taskId !== taskId
      ) {
        return { ok: false, code: "task_superseded" };
      }
      const written = setBreakdownDialogue(db, {
        projectId,
        breakdownId,
        dialogue: {
          state: "recognized",
          providerName: info.providerName,
          modelName: info.modelName,
          chunks: dialogue.data.chunks,
        },
      });
      if (!written.ok) throw new Error("transcript_attach_failed");
      return { ok: true };
    },
  };
  return {
    store,
    resolveProvider: (modelRef) => resolveJobProvider(db, projectId, "transcription", modelRef),
  };
}

/**
 * 精修 worker 的外部能力：provider 解析、计费派发与连续性评估都复用本模块的私有实现，
 * 精修模块自身不反向 import `workers.ts`。按任务构造，派发时沿用同一次解析出的 provider。
 */
function imageRefinementDeps(
  db: MuvkaDb,
  task: TaskRow,
  signal: AbortSignal | undefined,
): ImageRefinementDeps {
  let resolved: ResolvedJobProvider | undefined;
  return {
    resolveProvider: (model) => {
      resolved = resolveJobProvider(db, task.projectId, "image", model);
      const def = resolved.def.models.find(
        (candidate): candidate is Extract<ModelDef, { kind: "image" }> =>
          candidate.kind === "image" && candidate.modelName === resolved?.modelName,
      );
      if (!def)
        throw new Error(`Image model ${resolved.modelName} not found on ${resolved.def.id}`);
      return {
        providerId: resolved.def.id,
        modelName: resolved.modelName,
        referenceLimit: declaredImageReferenceLimit(def),
        releasesSlotAfterSubmit: shouldReleaseSchedulingSlotAfterProviderSubmission(
          resolved.def.id,
        ),
      };
    },
    dispatch: async (input) => {
      if (!resolved) throw new Error("image_refinement_provider_unresolved");
      const active = resolved;
      return billedMediaDispatch(
        db,
        task,
        active,
        "image",
        { requestRef: input.requestRef, maxUnits: 1, actualUnits: () => 1 },
        () =>
          dispatchJob(db, active, "image", input.intent, input.signal ?? signal, input.onAccepted),
      );
    },
    assessCandidate: async (input) => {
      await assessGeneratedCandidate(db, {
        projectId: task.projectId,
        candidateKind: "media_candidate",
        candidateId: input.candidateId,
        mediaKind: "image",
        mediaPath: input.mediaPath,
        generationSnapshotRef: input.generationSnapshotRef,
        inputFingerprint: input.inputFingerprint,
        subjects: [],
        wiring: undefined,
      });
    },
  };
}

/**
 * 一个 worker 驱动四类图片目标——作业相同，只是状态行不同。
 *
 * 输入：`relatedObject` 指目标对象；payload 的 `promptMode: "regenerate"` 先走标准服务重写提示词再 dispatch。
 * 幂等与重试：`requestRef` 为 `image:${task.id}`，同一次任务的重试不会重复计费；失败把目标置
 * failed 并写一条失败 candidate，取消把目标 reset 回 idle（`target.setState("idle")`）后原样抛出。
 * 选择：带冻结快照的候选先记为未验证，评估通过（或首个图仍在 provisional 期）才选中；
 * 没有连续性证据的行沿用旧的「无条件选中」路径。
 * 解除调度槽位：提交给远端后按 provider 策略回调 `onProviderSubmitted`（本地 ComfyUI 不释放）。
 */
export async function runImageGeneration(
  db: MuvkaDb,
  task: TaskRow,
  targetKind: ImageTargetKind,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
  continuityWiring?: ContinuityQualityWiring,
): Promise<void> {
  const id = task.relatedObject?.id;
  if (!id) throw new Error("Task has no related object");

  const blocked = imageTaskRetryBlock(db, {
    projectId: task.projectId,
    taskId: task.id,
    targetKind,
    targetId: id,
  });
  if (blocked) throw blocked;
  const target = imageTarget(db, task.projectId, targetKind, id);
  let submittedJobId: string | undefined;
  let generatedRef: string | undefined;

  // 合并「重生成再 dispatch」（docs/designs/2026-09-05-提示词生成与媒体生成原子化.md）：
  // 调用方要求重生成时，先经标准服务写好提示词再去读它 dispatch——消除标准服务那边异步、
  // best-effort 的授权还没落地就被读走的竞态，这个竞态曾让未经授权的原始提示词直达图片模型。
  // 只覆盖这三种目标；image_flow 保持原有的「复用已存内容」行为。
  if (
    task.payload.promptMode === "regenerate" &&
    (targetKind === "asset" || targetKind === "derived_asset" || targetKind === "storyboard")
  ) {
    try {
      await authorObjectPrompt(
        db,
        task.projectId,
        { kind: targetKind, id },
        { traceOperationId: task.id, imageModel: task.model },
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
      ...(task.payload.assetGenerationPlan
        ? { generationPlan: task.payload.assetGenerationPlan as AssetGenerationPlan }
        : {}),
      strictContinuity: targetKind !== "image_flow",
      ...(targetKind === "storyboard"
        ? { imagePromptDialect: storyboardImagePromptDialect(resolved.modelName) }
        : {}),
    });
    let intent = request.intent;
    if (request.continuity) {
      const profile = imageCapabilityProfile(resolved, intent.resolution, intent.aspect);
      const carrier = planContinuityCarriers({
        manifest: request.continuity.manifest,
        profile,
      });
      if (!carrier.ok) throw new Error(carrierPlanFailureReason(carrier));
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
          // ComfyUI 不理解 materialId，写进提示词只会被画出来或读出来。
          referenceBindings: resolved.def.transport === "comfyui" ? "omit" : "listed",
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
    // 受理事实必须始终采集；本地 ComfyUI 是否释放 GPU 槽位是另一个决定。
    const onAccepted = (remoteJobId: string) => {
      submittedJobId = remoteJobId;
      recordImageTaskProgress(db, task, "accepted", { remoteJobId });
      if (shouldReleaseSchedulingSlotAfterProviderSubmission(resolved.def.id))
        onProviderSubmitted?.(remoteJobId);
    };
    recordImageTaskProgress(db, task, "dispatching");
    // 一次 dispatch 一张图——实际张数决定账单（D-007）。
    const resultUrl = await billedMediaDispatch(
      db,
      task,
      resolved,
      "image",
      { requestRef: `image:${task.id}`, maxUnits: 1, actualUnits: () => 1 },
      () => dispatchJob(db, resolved, "image", intent, signal, onAccepted),
    );
    generatedRef = resultUrl;
    recordImageTaskProgress(db, task, "produced", {
      remoteJobId: submittedJobId,
      resultRef: generatedRef,
    });
    signal?.throwIfAborted();
    const select = target.currentImage === null;
    // D-011/D-014：生成成功不等于选中。带冻结快照的候选先记为未验证，连续性证据交由交付门禁
    // 评估并持久化，只有门禁判定可以提升它。首张图没有既有基准，等门禁确认期间对象仍可用；
    // 门禁失败的候选不会替换任何东西。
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
      // 没有连续性证据的行沿用旧的无条件选中路径。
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
          // 并发写者可能让授权在评估与写入之间失效；这不该让已经完成的生成失败。
          recordContinuitySelectionAudit({
            candidateId: candidate.id,
            targetKind,
            gateStatus: selected.gate?.status ?? null,
            evaluationStatus: assessed.evaluationStatus,
            stale: selected.gate?.stale ?? false,
            selectable: false,
          });
        }
      } else {
        // 自动生产：策略允许时自动批准门（warn / 暂无证据）并采用候选，失败静默降级；
        // review 模式判据先返回，行为与改动前逐字节一致（不写任何表、保持未选中）。
        autoAdoptMediaCandidate(db, {
          projectId: task.projectId,
          candidateId: candidate.id,
          gate: assessed.gate,
        });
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
    // 资产 / 派生资产 / 分镜图出图后立刻登记媒体版本：后续分镜与视频（分镜图当首帧关键帧）的连贯性编译要读它的内容哈希，
    // 不能靠用户碰巧打开首页素材库才补登记。失败只会少登记，不影响这张图的交付。
    if (targetKind === "asset" || targetKind === "derived_asset" || targetKind === "storyboard") {
      try {
        ensureProjectProductionMediaVersions(db, task.projectId);
      } catch {
        // best-effort
      }
    }
    recordDuplicateImageOutput(db, task, candidate.id);
    // 自动生产：角色设定图生成成功后自动确认当前设定板（幂等、fail-soft；review 模式不写库）。
    // 放在资产结果写回之后，确认的才是这次真正生成的设定图；失败只影响旁路，不影响已成功的生成。
    if (targetKind === "asset") {
      autoConfirmCharacterSheetIfEligible(db, { projectId: task.projectId, assetId: id });
    }
    recordImageTaskProgress(db, task, "completed", {
      remoteJobId: submittedJobId,
      resultRef: generatedRef,
    });
  } catch (original) {
    const err = imageTaskFailure(original, {
      taskId: task.id,
      remoteJobId: submittedJobId,
      resultRef: generatedRef,
    });
    const reason = err.message;
    try {
      // 只有确认未受理的分支清掉派发标记；其余留下先前已持久化的事实供同任务重试检查。
      if (!("imageTaskId" in err)) recordImageTaskProgress(db, task, "not_accepted");
      target.setState(signal?.aborted ? "idle" : "failed", signal?.aborted ? undefined : reason);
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
    } catch {
      // 收口写入失败不能把原来的不可重试分类换成普通 SQLite 异常；任务诊断已在派发前保存。
      auditOwner.event("task_state", { taskId: task.id, phase: "image_failure_cleanup_failed" });
    }
    throw err;
  }
}

/** 四类图片目标的统一读写接口：把各表的状态列与结果列包成 `setState`/`finish`。 */
interface ImageTargetHandle {
  setState: (state: string, error?: string | null) => unknown;
  finish: (url: string, select: boolean) => unknown;
  currentImage: string | null;
}

/** 统一访问四张图片目标表的状态与结果列；对象不存在时抛「找不到」。
 * `finish(url, select)` 在 `select` 为真时才把结果写进对象的结果列，否则只收尾状态。 */
function imageTarget(
  db: MuvkaDb,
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
          // 让下游视频轨的首帧快照保持同步，重画之后视频轨标签页不会显示过期画面。
          // 已生成的视频保持原样；面板用分镜的 updatedAt 与所选 take 的 createdAt 比较来标记过期。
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

/** 汇总一个分镜挂接的资产引用与可作为参考图的本地路径。产出 `refs`（引用清单，含未出图的项）
 * 与 `material`（只含有可用图片路径的项，`label` 是资产名，供提示词里区分主体）。 */
function storyboardReferenceMaterial(
  db: MuvkaDb,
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

// ── 视频生成 ────────────────────────────────────────────────────────────────

/**
 * 为一条视频轨生成视频。`relatedObject` 指视频轨，`payload` 无必需字段（`model` 走任务行）。
 *
 * 前置条件：轨上已有提示词（`track.prompt` 非空），否则直接失败提示先生成提示词。
 * 幂等与去重：这条轨同时只允许一个活动写者（`schedulerPolicy` 的
 * `media:video:<projectId>:video_track:<id>` serial key）；每个镜头先写 candidate 并落
 * `billingReference = video:<taskId>:shot:<index>`；同任务下已成功的候选按顺序充当 checkpoint，
 * `pendingPromoShots` 按成功数切掉前缀，所以重跑只补没做成的镜头。远端提交成功即写回执
 * （`markVideoRemoteSubmitted`），重跑或恢复只走回执恢复，不重复提交付费作业。
 * checkpoint 边界：所有镜头的连续性/画像/载体/请求编译全部通过之后，才动轨状态、candidate、
 * 计费与 provider——编译失败不会留下半成品。
 * 重试与取消：普通异常把 candidate 置 failed、轨置 failed 并抛出（默认 `maxRetries` 2）；
 * 取消时已提交远端的候选转 `abandoned_pending` 等恢复，未提交的直接丢弃，轨回 cancel。
 * 超时：错误消息匹配 `timed out` 且已有远端回执时转 `remote_pending`——远端可能还在跑。
 * 终态副作用：轨与候选在 worker 内收尾；`taskTerminalEffects` 的 `track_fail` / `video_cancel`
 * 兜底「worker 在动手前就失败」的场景。
 * 选择：只有单镜头结果能在这里作为整轨成片评估；多镜头合成不带冻结 provider 快照，
 * 留给准入/选择 owner。
 */
export async function runVideoGeneration(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  onProviderSubmitted?: (remoteJobId: string) => void,
  continuityWiring?: ContinuityQualityWiring,
  /** 测试注入点：重提前的可达性预检、回收续跑时向网关对账；缺省走真实实现。 */
  options: {
    waitForReachable?: typeof waitForComfyReachable;
    reconcile?: typeof reconcileComfySubmission;
    /** 首帧版式评估的灰度解码替身（D-314）；缺省走 ffmpeg。 */
    decodeKeyframe?: DecodeGrayImage;
  } = {},
): Promise<void> {
  const trackId = task.relatedObject?.id;
  if (!trackId) throw new Error("Task has no related video track");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, task.projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) throw new Error(`Video track not found: ${trackId}`);
  // 先处理受理身份，再读当前提示词或重新编译。恢复只使用原候选快照与原回执。
  const checkpoints = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, task.projectId),
        eq(videoCandidates.taskId, task.id),
        eq(videoCandidates.trackId, trackId),
      ),
    )
    .all();
  // D-214：任务中心把失主 / 对账判未受理的任务退回 pending 时写了回收标记。续跑不等于重新提交：
  // 无作业号的「送达未确认」候选必须先向网关对账——found 接管轮询，连续两次 absent 才算未受理、
  // 允许重提，其余（待确认、unknown、对账不可用）都不重提，转恢复循环或人工。
  const hostRecovery = readHostRecoveryMarker(task.payload);
  for (const checkpoint of checkpoints) {
    if (
      checkpoint.state === "succeeded" ||
      (!checkpoint.remoteJobId && checkpoint.remoteState !== "unknown")
    )
      continue;
    if (signal?.aborted)
      throw new AsyncJobPendingError(checkpoint.remoteJobId ?? checkpoint.id, "cancelled");
    if (hostRecovery && !checkpoint.remoteJobId && checkpoint.state === "submission_unknown") {
      const verdict = await reconcileUnconfirmedSubmissionForResume(db, checkpoint.id, {
        reconcile: options.reconcile,
      });
      if (signal?.aborted) throw new AsyncJobPendingError(checkpoint.id, "cancelled");
      // 已确认网关从未收到：候选已标未受理，本次续跑可以按新候选重提（同镜头同 billingReference，
      // 远端侧没有第二个作业）。
      if (verdict === "not_accepted") continue;
      if (verdict !== "found")
        throw new AsyncJobPendingError(
          checkpoint.id,
          verdict === "pending"
            ? "[comfy_submission_reconciling] Waiting for the generation service check to finish before resuming; the shot was not resubmitted."
            : "[comfy_submission_unconfirmed] Could not confirm whether the generation service received this shot; it was not resubmitted.",
        );
    }
    const recovered = await recoverVideoCandidateForTask(db, {
      candidateId: checkpoint.id,
      projectId: task.projectId,
      taskId: task.id,
      shouldStripAudio: candidateStripsModelAudio(db),
    });
    if (signal?.aborted)
      throw new AsyncJobPendingError(checkpoint.remoteJobId ?? checkpoint.id, "cancelled");
    if (recovered === "failed")
      throw new AsyncJobGenerationFailedError(
        checkpoint.remoteJobId ?? checkpoint.id,
        checkpoint.errorReason ?? "generation failed",
      );
    if (recovered !== "recovered")
      throw new AsyncJobPendingError(
        checkpoint.remoteJobId ?? checkpoint.id,
        "remote_receipt_exists: recover the original shot before retrying",
      );
  }
  if (!track.prompt.trim())
    throw new Error("Track has no video prompt — generate the prompt first");
  const requestedResolved = resolveJobProvider(
    db,
    task.projectId,
    "video",
    task.model ?? track.model,
  );
  // D-305：H3 对白镜头改走口型图并按台词时长对齐；其余镜头保持原模型。
  const shotPlan = decodePerShotPromptDocument(track.prompt, track.durationSec);
  const dialogueRoute =
    shotPlan.length === 1
      ? planDialogueVideoRoute(db, {
          projectId: task.projectId,
          trackId,
          modelName: requestedResolved.modelName,
        })
      : null;
  const resolved = dialogueRoute
    ? resolveJobProvider(db, task.projectId, "video", dialogueRoute.modelRef)
    : requestedResolved;
  const modelRef = dialogueRoute
    ? dialogueRoute.modelRef
    : (task.model ?? track.model ?? resolved.modelName);
  const selectedVideoModel = resolved.def.models.find(
    (model): model is Extract<ModelDef, { kind: "video" }> =>
      model.kind === "video" && model.modelName === resolved.modelName,
  );
  if (!selectedVideoModel) {
    throw new Error(`Video model ${resolved.modelName} not found on ${resolved.def.id}`);
  }
  // 旧版本生成的 H3 基础档轨提示词带中文 / 衔接标记 / 内部 id：H3 会把它们念出来并画成字幕。
  // 在任何候选、计费、远端提交之前拦下，让用户先重新生成提示词。
  if (
    selectedVideoModel.promptFormat === "minimax_h3_basic" &&
    decodePerShotPromptDocument(track.prompt, track.durationSec).some((shot) =>
      h3PromptNeedsRegeneration(shot.prompt),
    )
  ) {
    throw new Error("video_prompt_needs_regeneration");
  }
  const profile = videoCapabilityProfile(db, resolved);
  const continuity = compileContinuityMaterials(db, {
    projectId: task.projectId,
    target: { kind: "video_track", id: trackId },
  });
  if (!continuity.ok) throw new Error(`${continuity.code}:${continuity.message}`);
  const requiresFirstFrame = continuity.value.manifest.materials.some(
    (material) => material.required && material.semanticRole === "first_frame",
  );
  if (
    requiresFirstFrame &&
    (!profile.modes.some((mode) => mode === "first" || mode === "first_last") ||
      profile.constraints.maxImages < 1 ||
      profile.constraints.maxTotalReferences < 1)
  ) {
    throw new Error("video_first_frame_unsupported");
  }
  const carrierPlan = planContinuityCarriers({
    manifest: continuity.value.manifest,
    profile,
    keyframe: await qualifiedTrackKeyframe(
      db,
      task.projectId,
      trackId,
      continuity.value,
      options.decodeKeyframe,
    ),
  });
  if (!carrierPlan.ok) {
    if (requiresFirstFrame && carrierPlan.details.frameRejection === "no_gate_passed_keyframe") {
      throw new Error("video_keyframe_approval_required");
    }
    throw new Error(carrierPlanFailureReason(carrierPlan));
  }

  const succeededCandidates = db
    .select({
      id: videoCandidates.id,
      filePath: videoCandidates.filePath,
      billingReference: videoCandidates.billingReference,
    })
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
  const pendingShots = pendingPromoShots(
    shotPlan,
    succeededCandidates.filter((candidate) => !candidate.billingReference).length,
  )
    .filter(
      (shot) =>
        !succeededCandidates.some(
          (candidate) => candidate.billingReference === `video:${task.id}:shot:${shot.index}`,
        ),
    )
    .map((shot) => (dialogueRoute ? { ...shot, durationSec: dialogueRoute.durationSec } : shot));
  if (shotPlan.length === 1 && pendingShots.length === 0) {
    if (track.state !== "succeeded")
      transitionTrackGeneration(
        db,
        { projectId: task.projectId, actor: "worker", source: "recovery", operationId: task.id },
        trackId,
        "recover",
      );
    return;
  }
  // D-307：模型音轨的去留由成员分镜的镜头音轨计划决定，首次入库与恢复入库同源。
  const stripModelAudio = trackStripsModelAudio(db, task.projectId, trackId);
  const envelope = buildGenerationEnvelope(db, task.projectId, "video");
  const activeStyleFragment = directorStyleFragment(db, task.projectId);
  // D-317：轨未显式选档时按项目画质映射到 profile 档位，不再取列表首项（本地 H3 的首档是 480P 预览档）。
  const projectQuality = db
    .select({ imageQuality: projects.imageQuality })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .get()?.imageQuality;
  const resolution =
    track.resolution ??
    defaultVideoResolution(projectQuality, profile.constraints.resolutions) ??
    DEFAULT_RESOLUTION;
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
  const frozenModelParameters = readTaskModelParameters(task);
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
        // 同上：H3 把 `Reference bindings: mat_…` 当台词念（2026-10-07 实验）。
        referenceBindings: resolved.def.transport === "comfyui" ? "omit" : "listed",
      },
    });
    if (!compiled.ok) throw new Error(`${compiled.code}:${compiled.message}`);
    compiled.value = withFrozenModelParameters(
      compiled.value,
      frozenModelParameters,
      selectedVideoModel,
    );
    const snapshotRef = JSON.stringify(compiled.value.snapshot);
    const inputFingerprint = videoTrackInputFingerprint({
      prompt: compiled.value.prompt,
      durationSec: shot.durationSec,
      model: modelRef,
      referenceHashes: [
        ...compiled.value.references.map((reference) => reference.contentHash),
        ...(dialogueRoute ? [dialogueRoute.audioHash] : []),
      ],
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
      intent: withDialogueAudio(
        selectedVideoIntent(compiled.value, continuity.value.locations),
        dialogueRoute,
      ),
    };
  });

  // 每个镜头都通过连续性/画像/载体/请求编译之前，不产生任何轨状态、候选、计费或 provider 副作用。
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
  /** 当前镜头的远端结果已拿到本地文件：此后的失败属于本地阶段，不得落 remote_pending。 */
  let resultIngested = false;
  let generatedCandidate: {
    id: string;
    filePath: string;
    durationSec: number;
    /** 只有单镜头的产物才代表整条轨的成片。 */
    singleShot: boolean;
  } | null = null;
  try {
    for (const prepared of compiledShots) {
      if (signal?.aborted) throw new Error("cancelled");
      const { shot, compiled, snapshotRef, inputFingerprint, intent } = prepared;
      candidateId = newId("cnd");
      const currentCandidateId = candidateId;
      // D-212：任务中心把上次的「未送达」失败退回 pending 后，下一个 tick 就会再派发。重提前先确认
      // 生成服务回来了（退避等待不持有 comfyui 租约、不持有预占，也不建候选）；仍不可达则本次
      // 算一次未送达失败，消耗一次重提预算。取消由 signal 终止预检并抛 cancelled。
      if (task.retryCount > 0 && resolved.def.transport === "comfyui") {
        const reachability = await (options.waitForReachable ?? waitForComfyReachable)(
          providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved)),
          { signal },
        );
        if (!reachability.reachable) {
          throw new ComfySubmissionError(
            "not_accepted",
            "connect",
            new Error(
              "The generation service is still unreachable after waiting; the task was not sent.",
            ),
          );
        }
      }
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
      resultIngested = false;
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
            {
              compiled,
              profile,
              materialLocations: continuity.value.locations,
              clientId: currentCandidateId,
              onSubmitting: () =>
                markVideoRemoteSubmissionStarted(db, {
                  candidateId: currentCandidateId,
                  providerId: resolved.def.id,
                  model: modelRef,
                }),
            },
          ),
      );
      // 远端阶段到此结束：之后的失败都是本地阶段，catch 不得再把候选落成 remote_pending（D-215）。
      resultIngested = true;
      // 入库后处理唯一入口：单镜头即整轨；多镜头每镜头要保留音轨给拼接，静音在拼接产物上做。
      await finalizeVideoForIngest({
        localPath: materializeForProvider(resultUrl),
        wholeTrack: shotPlan.length === 1,
        stripAudio: stripModelAudio,
      });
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
      try {
        await runFfmpeg(
          buildCompositeFfmpegArgs({
            segments: shotCandidates.map((row) => ({
              path: materializeForProvider(row.filePath ?? ""),
              kind: "cg" as const,
            })),
            outputPath,
            transitionPreset: "hard_cut",
          }),
          { signal },
        );
        await finalizeVideoForIngest({
          localPath: outputPath,
          wholeTrack: true,
          stripAudio: stripModelAudio,
        });
        if (signal?.aborted) throw new Error("cancelled");
        completeVideoCandidate(db, candidateId, {
          filePath: toDataRef(outputPath),
          remoteSubmitted: false,
        });
      } catch (error) {
        await rm(outputPath, { force: true });
        throw error;
      }
    }
    transitionTrackGeneration(
      db,
      { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
      trackId,
      "succeed",
    );
    // D-012/D-014：这里只有单镜头结果能作为整轨成片评估；多镜头合成是用已经 dispatch 过的镜头在本地
    // 拼的，没有可绑定证据的冻结 provider 快照，因此继续等准入/选择 owner。
    // 轨成功从不意味着有选中候选。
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
      } else {
        // 自动生产：策略允许时先给视频候选记自动批准，再走与门通过完全相同的 updateTrack 选中路径；
        // 批准失败（review 模式 / 门 fail / 指纹过期 / 证据绑不上）静默降级，不改变轨的既有选中。
        const adopted = autoAdoptVideoCandidateGate(db, {
          projectId: task.projectId,
          candidateId: finalCandidate.id,
          gate: assessed.gate,
        });
        if (adopted.adopted) {
          const updated = updateTrack(
            db,
            {
              projectId: task.projectId,
              actor: "worker",
              source: "task",
              operationId: newId("op"),
            },
            trackId,
            { selectedCandidateId: finalCandidate.id },
          );
          if (!updated.ok) {
            recordContinuitySelectionAudit({
              candidateId: finalCandidate.id,
              targetKind: "video_track",
              gateStatus: adopted.gate?.status ?? null,
              evaluationStatus: assessed.evaluationStatus,
              stale: adopted.gate?.stale ?? false,
              selectable: false,
            });
          }
        }
      }
    }
  } catch (err) {
    const currentCandidate = candidateId
      ? db
          .select({
            remoteJobId: videoCandidates.remoteJobId,
            remoteState: videoCandidates.remoteState,
          })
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
      } else if (candidateId && currentCandidate?.remoteState === "unknown") {
        markVideoRemoteUnknownReceipt(db, {
          candidateId,
          reason: "Cancelled while remote submission outcome is unknown.",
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
    // 远端已受理但结果已在本地之后才失败（去音轨等入库后处理）：交恢复循环只会再入库一份未处理的视频，
    // 所以只有远端阶段的失败才算「受理待恢复」。
    const acceptedPending =
      candidateId &&
      !resultIngested &&
      currentCandidate?.remoteJobId &&
      !(err instanceof AsyncJobGenerationFailedError);
    // ComfyUI 提交分类（D-210）：`/prompt` 尚未发出（not_accepted）或网关明确拒绝（rejected）
    // 都不是「受理未知」，即使检查点已写，也直接落失败；只有 maybe_accepted 才留给对账。
    const comfyClass = comfySubmissionClass(err);
    const submissionUnknown =
      candidateId &&
      currentCandidate?.remoteState === "unknown" &&
      comfyClass !== "not_accepted" &&
      comfyClass !== "rejected" &&
      !isAsyncJobSubmissionRejected(err);
    if (candidateId && acceptedPending) {
      markVideoRemoteAwaitingRecovery(db, {
        candidateId,
        state: "remote_pending",
        reason,
      });
    } else if (candidateId && submissionUnknown && comfyClass === "maybe_accepted") {
      // 保持 submission_unknown，由恢复循环按候选 id 向网关对账（D-211）。
      markVideoRemoteSubmissionUnconfirmed(db, { candidateId, reason });
    } else if (candidateId && submissionUnknown) {
      markVideoRemoteUnknownReceipt(db, { candidateId, reason });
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
    if (candidateId && (acceptedPending || submissionUnknown))
      throw new AsyncJobPendingError(currentCandidate?.remoteJobId ?? candidateId, reason, err);
    // 回收续跑 / 对账重入队后同一笔预占仍未结算（上次是 uncertain）：账本只认 `:retry` 链上的
    // 失败结算，这里既不新开预占也不释放，停下等人工对账；再重试只会重复撞同一错误。
    if (hostRecovery && err instanceof Error && err.message === "billing_request_pending") {
      Object.assign(err, { retry: { retry: false, nextAction: "reconcile_billing" } });
      throw err;
    }
    // D-212：只有明确未送达的提交失败才交任务中心自动重提；rejected 等其余分类显式禁止重试。
    throw markComfySubmissionRetryPolicy(err);
  }
}

// ── 首页会话式生成（首页会话式生成与项目选择 D-007/D-022/D-025） ───────────
//
// 一个 worker 类型同时执行私有域与项目域的首页请求：请求事务（T021）已经冻结了 recipe、
// 每个输入媒体版本、能力快照与选定的 provider 画像，所以本 worker 不再从任务行解析模型，
// 也不读客户端传来的 projectId——归属由请求的 scope 行派生
//（D-022：creation_scopes 是唯一的域 owner）。
// dispatch 走与旧 worker 相同的 provider 适配注册表与 Data Root；这里没有第二套 dispatcher、
// 恢复循环或计费 owner。
//
// 事件投影（D-025）：下面的状态转换本身会追加规范事件
//（dispatching/queued/running/failed/cancelled/completed）——worker 只为没有自己转换的事件
// 补追加（late_result）。因此每个终态结果都能只凭 generation_events 表复现。

/** 适配注册表视图：冻结画像的 providerId → 厂商 transport。 */
const CREATION_VIDEO_TRANSPORT_BY_PROVIDER: Record<string, VendorVideoTransport | undefined> = {
  "hailuo-minimax": "minimax_video",
  "seedance-volcengine": "seedance_ark",
  vidu: "vidu_video",
  "wan-dashscope": "dashscope_video",
  kling: "kling_video",
};

/** 两次轮询之间的间隔，单位毫秒。 */
const CREATION_POLL_INTERVAL_MS = 5_000;
/** 轮询阶段的总预算，单位毫秒（8 分钟）：超时只结束本次执行，尝试仍留在可续跑状态。 */
const CREATION_POLL_BUDGET_MS = 8 * 60_000;

/** 首页生成 worker 的可注入依赖；测试用来替换出站 fetch、sleep 与轮询参数。 */
export interface CreationGenerationWorkerOptions {
  /** 出站 transport fetch；测试注入假实现。缺省用策略 fetch（`providerPolicyFetch`）。 */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** 两轮轮询之间的宽限期，单位毫秒。 */
  pollIntervalMs?: number;
  /** 整个轮询阶段的墙钟预算，单位毫秒。 */
  pollBudgetMs?: number;
  /** 远端回执落库后回调（释放调度槽位）。 */
  onProviderSubmitted?: (remoteJobId: string) => void;
}

/**
 * TaskCenter 绝不能自动重试的失败：重跑可能再提交一个付费 provider 作业
 * （提交结果未知、尝试已终态、模态未接线）。D-025 规定重试是新 attempt 行、由 generations API
 *（C-005）拥有，而不是任务中心的重试计数。
 */
class CreationGenerationPermanentError extends Error {
  readonly retry = { retry: false as const };

  /** `code` 是稳定失败码（写进 attempt 的 `errorCode`），`message` 给人看。 */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CreationGenerationPermanentError";
  }
}

/** 按扩展名推断视频 MIME；认不出的一律按 mp4。 */
function videoMediaTypeForRef(ref: string): string {
  const lower = ref.toLowerCase();
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  return "video/mp4";
}

/** 按扩展名推断图片 MIME；认不出的一律按 png。 */
function imageMediaTypeForRef(ref: string): string {
  const lower = ref.toLowerCase();
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "image/png";
}

/** 创建 recipe 的模式直接对应 wire 模式，只有请求级世系的模式例外。 */
const CREATION_WIRE_MODE: Record<GenerationRecipe["mode"], VideoJobParams["mode"] | undefined> = {
  text: "text",
  first: "first",
  last: "last",
  first_last: "first_last",
  reference: "reference",
  edit: "edit",
  extend: "extend",
  // 重生成是请求级世系（对同一冻结 recipe 发起的新作业），不是厂商 wire 模式：承载生成的是输入。
  regenerate: undefined,
};

/** recipe 的输入角色（GenerationInputRole）→ 生成意图的素材角色（SlotRole）——本地 ComfyUI
 * dispatch 路径直接用 SlotRole（见 comfyClient.ts），但冻结的 recipe 说的是
 * GenerationInputRole。 */
const CREATION_INPUT_ROLE_TO_SLOT_ROLE: Record<GenerationRecipe["inputs"][number]["role"], string> =
  {
    first_frame: "first_frame",
    last_frame: "last_frame",
    reference_image: "identity_ref",
    reference_video: "motion_video",
    reference_audio: "audio_reference",
    // 本地 ComfyUI 画像目前不提供 edit/extend（见 COMFYUI_LOCAL_GENERATION_PROFILES）——
    // 这条映射只是让结构合法的 recipe 在走不到的分支上不会抛错。
    edit_target: "identity_ref",
  };

const CREATION_SMART_MULTI_FRAME_DIRECTIVE =
  "Interpret the reference images in the order provided as consecutive moments in one video. Infer natural motion and transitions between them while preserving visual continuity.";

/** Provider-only instruction: keep the saved prompt intact while making the smart frame order explicit. */
function creationVideoPromptText(recipe: GenerationRecipe): string {
  if (
    recipe.modality !== "video" ||
    recipe.mode !== "reference" ||
    recipe.controls.videoReferenceStrategy !== "smart_multi_frame"
  ) {
    return recipe.prompt.text;
  }
  return recipe.prompt.text
    ? `${CREATION_SMART_MULTI_FRAME_DIRECTIVE}\n\n${recipe.prompt.text}`
    : CREATION_SMART_MULTI_FRAME_DIRECTIVE;
}

/**
 * 把冻结的 recipe 编译成本地 ComfyUI dispatch 路径（`resolveJobProviderForOwner` + `dispatchJob`）
 * 用的 `GenerationIntent`——与旧项目图片/视频 worker 相同的意图形状与素材化方式。
 * 两种模态都能用，这点与只支持厂商路径的 `compileCreationVideoParams` 不同。
 * 输入媒体版本被删时抛 `input_version_missing`（永久失败，不重试）。
 */
function compileCreationGenerationIntent(db: MuvkaDb, recipe: GenerationRecipe): GenerationIntent {
  const material: { role: string; value: string }[] = [];
  const orderedInputs = [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal);
  for (const input of orderedInputs) {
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
    content: { text: creationVideoPromptText(recipe), negative: recipe.prompt.negative },
    material,
    aspect: "aspect" in output && output.aspect !== "adaptive" ? output.aspect : null,
    durationSec: recipe.modality === "video" ? recipe.output.video.durationSec : null,
    resolution: output.resolution,
    // D-005：显式控制项随意图传递——冻结的 seed 进入采样器输入，帧率策略进入图注入，
    // 而不是在编译阶段被丢掉。
    seed: recipe.controls.seed ?? null,
    frameRatePolicy: recipe.modality === "video" ? recipe.output.video.frameRatePolicy : null,
  });
}

/**
 * 把冻结的 recipe 编译成厂商 params：模式直接透传，输入严格按角色装配，
 * 每个引用都经 Data Root 的 provider 绑定素材化（不用签名 URL，也不用裸存储路径）。
 * 不做 provider 名分支——厂商差异留在 transport 层。
 */
async function compileCreationVideoParams(
  db: MuvkaDb,
  recipe: GenerationRecipe,
  wireModelName: string,
  requestKey: string,
  supportsNegativePrompt: boolean,
): Promise<VideoJobParams> {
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
  const orderedInputs = [...recipe.inputs].sort((a, b) => a.ordinal - b.ordinal);
  for (const input of orderedInputs) {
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
    // 厂商 content[].url 只认 http(s)/data：本地 data ref 物化出的宿主路径必须内联成
    // base64 data URL（按素材模态兜底 MIME），否则提交会被厂商异步拒绝且本地看来一切正常。
    const ref = await mediaToInlineUrl(
      materializeForProvider(version.dataRef),
      version.mediaKind === "video"
        ? "video/mp4"
        : version.mediaKind === "audio"
          ? "audio/mpeg"
          : "image/jpeg",
    );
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
        // 编辑/延长：被编辑的视频是源视频（区别于风格/运动参考）；图片编辑目标搭乘首帧槽位
        // 作为图条件。
        if (version.mediaKind === "video") sourceVideo = ref;
        else firstFrame = firstFrame ?? ref;
        break;
    }
  }
  if (recipe.mode === "regenerate" && sourceVideo) {
    // 对视频源做重生成会在 wire 层被静默丢掉源（edit/extend 模式才拥有 source_video）——这里改成
    // 明确失败；真正的 wire 模式由 C-005/T028 的 recipe 映射决定。
    throw new CreationGenerationPermanentError(
      "regenerate_video_source_unwired",
      "regenerate over a video source needs the C-005 edit/extend recipe mapping (T028)",
    );
  }
  return {
    modelName: wireModelName,
    prompt: creationVideoPromptText(recipe),
    // D-016：只有模型声明了负向提示能力才发送，否则用户输入会被静默丢弃。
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
    // 幂等键：恢复时可以按 attempt id 向 provider 查询，绝不会把同一个付费作业提交两次（D-025）。
    requestKey,
    durationSec: output.durationSec,
    resolution: output.resolution,
    aspect: output.aspect,
    generateAudio: output.audioIntent === "native",
  };
}

/**
 * 执行一次已冻结的首页生成请求（C-005 的 worker 侧）。任务 payload 是 `{ requestId, attemptId }`，
 * 其余一切——域、owner、recipe、provider——都从冻结的 request/attempt 行读出。
 *
 * 计费刻意不接在这里：`withCreditCharge` 从 projects 表解析账本 owner，而私有域没有项目行；
 * 计费装配属于 generations API（C-005/T028）。attempt 仍保留稳定的 `billingReference`，
 * 让那套装配与对账无需重新报价。
 * 幂等：带远端回执的 attempt 只恢复轮询，绝不重新 dispatch；`created` 之外又没有回执的状态
 * 一律抛 `submission_outcome_unknown`（重复下单风险由恢复流程的人工查询兜）。
 * 重试：会重复下单的失败（payload 非法、request/attempt/域不存在、owner 不可解析、attempt 已终态、
 * 提交结果未知、模态未接线）都抛 `CreationGenerationPermanentError`（`retry: false`），
 * 任务中心不自动重跑；业务重试是新 attempt 行。取消路径抛普通 `cancelled` 错误，
 * 若被重试会立刻撞上 `attempt_terminal`。
 */
export async function runCreationGeneration(
  db: MuvkaDb,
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
  // 产出媒体版本的 owner，也是凭证层的归属：私有域是用户本人，项目域按其他项目 dispatch 同样的方式
  // 解析项目 owner——绝不采信客户端传来的 id（D-022）。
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
  // 终态 attempt 绝不重进 provider 路径：重试是 generations API 新建的 attempt 行（D-025）。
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

  /**
   * 下载进 Data Root，再建不可变媒体版本与输出；`lateResult` 为真（或期间被取消）时
   * 额外追加 late_result 事件。`ordinal` 是这次交付命中的输出槽位——图片多张与视频多条
   * （20261004 生成数量）都按槽位逐个物化，不再固定写 0 号槽。
   */
  const materializeOutput = async (
    remoteUrl: string,
    allowedOrigins: string[],
    lateResult: boolean,
    hasNativeAudio: boolean,
    upscaleTo?: string,
    ordinal = 0,
  ): Promise<void> => {
    let storedRef = await storeRemoteAsset(db, remoteUrl, "videos", signal, allowedOrigins);
    if (upscaleTo) {
      // 本地 2K 高清：原生渲染 + ffmpeg 放大（creationHdUpscale.ts）。放大失败绝不丢弃已完成的
      // 渲染——交付原生输出，并把原因记进时间线。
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
    // 另一个任务中心实例可能在下载/读取期间取消，而不会中止本 worker 的 signal。
    // 因此要在字节即将变成候选的那一刻，重新读一次持久化的终态（本地与云端共用这条路径）。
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
      ordinal,
      mediaVersionId: version.id,
      hasNativeAudio,
      lateResult: resultIsLate,
    });
    if (!complete.ok) {
      if (complete.kind === "output_terminal") {
        // 幂等交付：上一次执行已经物化过这个输出（在 complete 与 settle 之间崩溃）。结果已经存在——
        // 收尾 attempt，而不是把已交付的输出判失败，也不再追加重复候选或 late_result 事件。
        return;
      }
      throw new CreationGenerationPermanentError(
        "output_not_completable",
        `generation output could not be completed: ${complete.kind}`,
      );
    }
    if (resultIsLate) {
      // D-025：迟到结果有自己的事件；请求状态机绝不改写（cancelled 保持 cancelled，不重新结算）。
      appendGenerationEvent(db, request.id, "late_result", {
        attemptId: attempt.id,
        outputId: complete.outputId,
        ordinal,
        mediaVersionId: complete.mediaVersionId,
      });
    }
  };

  const recipe: GenerationRecipe = GenerationRecipeSchema.parse(request.recipe);

  // 本地 ComfyUI dispatch（图片与视频都走），加上云图片 dispatch（openai_image 通路——Ark
  // Seedream，20260926）：复用旧项目页已经在用的同一条连接（`resolveJobProviderForOwner` +
  // `dispatchJob`），而不是下面只服务云厂商视频的 REST 轮询机制——厂商路径从不支持图片。
  if (attempt.providerId === "comfyui" || recipe.modality === "image") {
    if (signal?.aborted) {
      transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
      throw new CreationGenerationPermanentError("cancelled", "Generation cancelled");
    }
    transitionGenerationAttempt(db, attempt.id, { state: "dispatching" });
    try {
      // D-004：调 provider 之前先核对冻结的工作流摘要——重新注册或换过的工作流绝不能悄悄按
      // 请求冻结时的旧内容执行。没有冻结 hash 的旧 attempt 仍由模型名 pin 住：
      // 绑定失效是类型化失败，绝不静默回退到最新那一行。
      const pinnedModelName =
        typeof attempt.wireSummary?.modelName === "string" ? attempt.wireSummary.modelName : null;
      if (attempt.providerId === "comfyui") {
        // D-004: verify the frozen workflow summary BEFORE any provider call —
        // a re-registered or swapped workflow must never silently execute
        // against a request frozen on the previous content. Legacy attempts
        // without a frozen hash are still pinned by their model name: a dead
        // binding is a typed failure, never a silent fallback to the latest row.
        const frozenWorkflowHash =
          typeof attempt.wireSummary?.workflowHash === "string"
            ? attempt.wireSummary.workflowHash
            : null;
        const frozenWorkflowId =
          typeof attempt.wireSummary?.workflowId === "string"
            ? attempt.wireSummary.workflowId
            : null;
        const pinnedWorkflowId =
          frozenWorkflowId ?? parseMediaModelRef(pinnedModelName).workflowFileId;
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
        // 较早的 worker 没有持久化逐槽位的提交边界。它们的 polling 状态无法证明远端作业没被提交过。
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
          // 这个持久化边界挺过了一次被中断的执行。没有本地 provider 回执时，
          // 重新 dispatch 可能重复远端作业。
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
            // 一批还有后续提交要做时保留并发额度，直到它最后一个槽位提交完。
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
              // 多条视频（生成数量 > 1）按槽位逐个物化；单条时 ordinal 就是 0。
              slot.ordinal,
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

  // 走到这里，图片请求已全部在上面的分支处理完（本地 ComfyUI 或云图片通路返回或抛错）；
  // 剩下的都是视频，交给厂商 REST 轮询机制派发。
  const transport = CREATION_VIDEO_TRANSPORT_BY_PROVIDER[attempt.providerId];
  // 定义按 attempt 自己的用户解析（D-005），因此服务视频的个人连接在这里也能跑。
  // attempt 用户看不到的定义会解析为 null，并在下面 fail closed。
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

  const pollOnce = async (remoteJobId: string): Promise<VendorPollResult> =>
    pollVendorVideoJob(transport, def, config, remoteJobId, {
      fetchImpl,
      signal,
      modelName: wireModelName,
    });

  /**
   * 轮询一个已被接受的远端作业直到终态，并把结果交付给 `ordinal` 槽位（20261004 生成数量：
   * 同一次尝试顺序提交多个作业，每个作业认领自己的槽位）。返回槽位的定案结果；
   * 轮询超时与本地取消按异常抛出——attempt 保持非终态（或转 cancelled），槽位停在 materializing，
   * 恢复执行按未消费回执续跑。回执（`remoteJobId`）在槽位定案后保留在 attempt 上，派发循环在
   * 开始下一个提交前清掉——恢复路径用「回执非空 + 唯一 materializing 槽位」精确配对。
   */
  const pollPhase = async (
    remoteJobId: string,
    ordinal: number,
  ): Promise<
    | { kind: "delivered" }
    | { kind: "cancelled" }
    | { kind: "failed"; code: string; message: string }
  > => {
    // 每个作业自己的轮询预算：多条视频顺序派发，共用一个截止点会让后面的作业越跑越短。
    const pollBudgetMs = options.pollBudgetMs ?? CREATION_POLL_BUDGET_MS;
    let pollDeadline = Date.now() + pollBudgetMs;
    let wasQueued = false;
    for (;;) {
      if (signal?.aborted) {
        // 本地取消：远端作业继续跑（不在这里收割——由恢复流程决定），
        // 但这次 attempt 结算为 cancelled。
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        throw new Error("cancelled");
      }
      let result: VendorPollResult;
      try {
        result = await pollOnce(remoteJobId);
      } catch (error) {
        // 轮询的瞬时错误在预算内继续重试：作业已经提交并付费了，提前放弃会让它被搁置。
        if (Date.now() >= pollDeadline) throw error;
        await sleep(pollIntervalMs);
        continue;
      }
      if (result.queued || wasQueued) pollDeadline = Date.now() + pollBudgetMs;
      wasQueued = result.queued === true;
      if (result.state === "running") {
        if (Date.now() >= pollDeadline) {
          // attempt 保持非终态（`polling`），provider 回执仍可续跑；放弃的只是本次执行。
          throw new Error(
            `creation_poll_timeout: attempt ${attempt.id} remote job ${remoteJobId} still running`,
          );
        }
        await sleep(pollIntervalMs);
        continue;
      }
      if (result.state === "succeeded") {
        if (!result.resultUrl) {
          failGenerationOutput(db, {
            requestId: request.id,
            attemptId: attempt.id,
            ordinal,
            reason: "provider reported success without a result URL",
          });
          return {
            kind: "failed",
            code: "poll_missing_url",
            message: `remote job ${remoteJobId} succeeded without a result URL`,
          };
        }
        await materializeOutput(
          result.resultUrl,
          allowedOrigins,
          false,
          result.hasNativeAudio ?? false,
          undefined,
          ordinal,
        );
        // 回执保留在 attempt 上（审计/recovery 用）；下一个作业提交前由派发循环清掉。
        return { kind: "delivered" };
      }
      if (result.state === "cancelled") {
        // provider 侧的取消。完成可能抢在取消标记之前（上传已经结束），所以定案前再确认一次——
        // 迟到的成功按未选中候选 + lateResult 物化（D-025），绝不把请求移出 cancelled。
        transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
        await sleep(pollIntervalMs);
        const confirm = await pollOnce(remoteJobId);
        if (confirm.state === "succeeded" && confirm.resultUrl) {
          await materializeOutput(
            confirm.resultUrl,
            allowedOrigins,
            true,
            confirm.hasNativeAudio ?? false,
            undefined,
            ordinal,
          );
          return { kind: "cancelled" };
        }
        throw new CreationGenerationPermanentError(
          "vendor_cancelled",
          `remote job ${remoteJobId} was cancelled by the provider`,
        );
      }
      // failed / expired（其余终态）：只废掉这个作业的槽位，其余槽位继续派发（D-006 逐槽位独立）。
      // 回执保留（recovery 用），下一个作业提交前由派发循环清掉。
      const reason = result.error ?? `provider reported ${result.state}`;
      const code = `provider_${result.state}`;
      failGenerationOutput(db, {
        requestId: request.id,
        attemptId: attempt.id,
        ordinal,
        reason,
      });
      return {
        kind: "failed",
        code,
        message: `remote job ${remoteJobId} failed: ${reason}`,
      };
    }
  };

  // 入口时的输出槽位快照：恢复判定与逐槽位派发都用它定位，槽位的最新状态按需重读。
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

  // ── 恢复：有未消费的 provider 回执（任务续跑或执行恢复）时先把它收割掉，绝不再次 dispatch。──
  // 配对规则：提交前先认领（claim → materializing），所以「materializing 槽位」就是回执的主人；
  // 已定案作业的回执保留到下一个提交前才清，因此「无 materializing 且已有 ready/failed 槽位」说明
  // 回执属于已定案的旧作业，不再轮询；「槽位全是 placeholder」只出现在旧版 worker 的行上（旧厂商
  // 路径从不认领槽位），回执必然对应最低的 placeholder 槽位。
  if (attempt.remoteJobId) {
    const owner = slots.find((slot) => slot.state === "materializing");
    if (owner) {
      transitionGenerationAttempt(db, attempt.id, { state: "polling" });
      await pollPhase(attempt.remoteJobId, owner.ordinal);
    } else if (slots.every((slot) => slot.state === "placeholder")) {
      const legacyOrdinal =
        slots.find((slot) => slot.state === "placeholder")?.ordinal ?? slots[0]?.ordinal ?? 0;
      transitionGenerationAttempt(db, attempt.id, { state: "polling" });
      await pollPhase(attempt.remoteJobId, legacyOrdinal);
    }
  }
  // 冻结的「提交结果未知」边界（C-005/T028）：dispatching/acceptance_unknown 且没有回执——厂商可能
  // 已经接受了请求，禁止自动重新 dispatch（重复扣费风险），恢复是显式的 provider 查询。
  // 新版流程先认领后提交，未知边界必然伴随一个 materializing 槽位；全 placeholder 的形态只出现在
  // 旧版 worker 的行上。两者都停。
  if (
    !attempt.remoteJobId &&
    ["dispatching", "acceptance_unknown"].includes(attempt.state) &&
    (slots.some((slot) => slot.state === "materializing") ||
      slots.every((slot) => slot.state === "placeholder"))
  ) {
    throw new CreationGenerationPermanentError(
      "submission_outcome_unknown",
      `generation attempt ${attempt.id} is ${attempt.state} without a provider receipt; recover via provider lookup before any retry`,
    );
  }

  // ── 逐槽位派发：每个 placeholder 槽位提交一个远端作业并轮询到终态（20261004 生成数量，
  // 每条视频都是独立计费的远端作业）。厂商参数对所有槽位相同，懒编译一次（纯恢复执行不碰输入）。──
  let paramsPromise: Promise<VideoJobParams> | null = null;
  const getParams = (): Promise<VideoJobParams> => {
    paramsPromise ??= compileCreationVideoParams(
      db,
      recipe,
      wireModelName,
      attempt.id,
      modelDef?.supportsNegativePrompt ?? false,
    );
    return paramsPromise;
  };
  // 这里刻意不包计费：`withCreditCharge` 从 projects 表解析账本 owner，而私有域没有项目行。
  // 接受提交时仍把稳定的 billingReference 落库，好让 C-005 的装配无需重新报价即可预留/结算。
  const billingReference = `creation:${request.id}:${attempt.id}`;
  let lastFailure: { code: string; message: string } | null = null;
  for (const slot of slots) {
    // 本执行的前几个槽位可能已经定案（或被取消级联标失败），按库里的最新状态判断，不用入口快照。
    const current =
      db
        .select()
        .from(generationRequestOutputs)
        .where(eq(generationRequestOutputs.id, slot.id))
        .get() ?? slot;
    if (["ready", "failed", "quarantined", "deleted"].includes(current.state)) continue;
    if (signal?.aborted) {
      transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
      throw new Error("cancelled");
    }
    if (current.state === "materializing") {
      // 认领先于提交：停在 materializing 又没有未消费回执，说明提交结果未知。按 C-005/T028
      // 绝不自动重新 dispatch——只废掉这个槽位，其余槽位继续。
      failGenerationOutput(db, {
        requestId: request.id,
        attemptId: attempt.id,
        ordinal: current.ordinal,
        reason: "Previous submission outcome is unknown; check the provider before retrying",
      });
      continue;
    }
    // 上一作业已定案、回执已消费：开始新提交前清掉它，恢复路径的
    // 「回执非空 ↔ 唯一 materializing 槽位」配对才精确（先清后认领，两步之间崩溃只会落在
    // 已覆盖的窗口里——无回执的 materializing 槽位按「提交结果未知」处理）。
    clearGenerationAttemptRemoteJob(db, attempt.id);
    if (
      !claimGenerationOutput(db, {
        requestId: request.id,
        attemptId: attempt.id,
        ordinal: current.ordinal,
      })
    ) {
      continue;
    }
    transitionGenerationAttempt(db, attempt.id, { state: "dispatching" });
    const params = await getParams();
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
      const pollOutcome = await pollPhase(outcome.jobId, current.ordinal);
      if (pollOutcome.kind === "failed") lastFailure = pollOutcome;
      if (pollOutcome.kind === "cancelled") return;
      continue;
    }
    if (outcome.state === "submission_unknown") {
      // 厂商可能已经接受：记录「结果未知」边界后停住整个 attempt。绝不从这里重新提交——
      // 恢复先向 provider 查询（C-005/T028）；认领过的槽位停在 materializing，等恢复裁决。
      transitionGenerationAttempt(db, attempt.id, { state: "acceptance_unknown" });
      throw new CreationGenerationPermanentError(
        "vendor_submission_unknown",
        `video submission outcome is unknown (attempt ${attempt.id}); recover with provider lookup before retrying`,
      );
    }
    // 提交被拒：废掉这个槽位并继续其余槽位；全部失败时在下面的结算里整体判 failed。
    failGenerationOutput(db, {
      requestId: request.id,
      attemptId: attempt.id,
      ordinal: current.ordinal,
      reason: outcome.message,
    });
    lastFailure = { code: outcome.code, message: outcome.message };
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
  if (!ready) {
    const failure = lastFailure ?? {
      code: "provider_failed",
      message: "All generation outputs failed",
    };
    failAttempt(failure.code, failure.message);
    throw new CreationGenerationPermanentError(failure.code, failure.message);
  }
  transitionGenerationAttempt(db, attempt.id, { state: "succeeded" });
  settleGenerationRequestOutputs(db, request.id);
}

// ── 视频对口型 ──────────────────────────────────────────────────────────────

/**
 * 给一条视频轨已选中的候选做对口型。`relatedObject` 指视频轨，payload 带音频资产 id 与
 * 可选的 `expectedSelectedCandidateId`。
 *
 * 前置条件：存在音频资产且带文件；轨已选中一个 succeeded 的 video candidate；
 * 调用方给的 `expectedSelectedCandidateId` 与当前选中一致（否则说明期间被改选，要求用户重新提交）；
 * 所选视频模型声明 `supportsLipsync`，且轨时长不超过模型最大时长。
 * 幂等与重试：`requestRef` 为 `lipsync:${task.id}`，重试不重复计费；worker 只追加一条
 * lipsync candidate 与用量，不动轨的选中态，因此重跑不会破坏已有成片。
 * 副作用：写一条 `recordVideoLipsyncCandidate` 与一次用量记录；不做选择、不改轨状态。
 * 终态副作用：`taskTerminalEffects` 对 `video_lipsync` 是 `none`——候选只在成功时产生。
 */
async function runVideoLipsync(
  db: MuvkaDb,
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

// ── 视频提示词生成（确定性格式层 + LLM 叙事合成） ───────────────────────────

/**
 * 为一条视频轨生成提示词并落库（`reviewMode` 为真时只算出文本交给调用方，不写轨）。
 *
 * 副作用：非 reviewMode 时把轨标记为忙碌再收尾——入队方已把轨置 `queued`，提示词就绪后必须回到
 * `idle`（失败则 `failed`），否则轨会一直忙、视频生成永远起不来。成功后由
 * `buildTrackVideoPrompt` 写入提示词、模型、时长与归一化引用。
 * 失败：抛出前把轨置 failed 并写 `failureReason`；`reviewMode` 不碰轨状态。
 * 返回生成好的提示词文本；reviewMode 下调用方用它做候选展示，不落库。
 */
async function runVideoPromptGeneration(
  db: MuvkaDb,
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

  // 拼提示词会让轨进入忙碌：入队 route 已把它置 `queued`，所以在提示词就绪（或出错）后要把状态清回
  // `idle`/`failed`，否则轨会一直忙，视频生成步骤永远起不来。reviewMode 不碰轨状态。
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

/** 一个镜头的叙事事实：结构化字段 + 出现的资产名 + 时长。 */
type TrackShotFact = {
  desc: ReturnType<typeof VideoDescSchema.parse>;
  assetNames: string[];
  /** 该镜头的时长，单位秒。 */
  durationSec: number;
};

/** 哪些格式要消费 LLM 叙事层。所有格式默认开启；把格式列进来等于让它退出叙事合成（目前没有）。 */
function formatRequiresNarrative(format: VideoPromptFormat): boolean {
  // H3 基础档的最终提示词只含英文可见内容，叙事层的产出对它没有任何影响（单镜头丢弃、多镜头不读）。
  return format !== "minimax_h3_basic";
}

/** 一个镜头的紧凑、与故事相关的事实——只用结构化字段，绝不带原始台词
 * （避免屏幕对白文本泄进提示词）。 */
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
    d.soundEffects.length ? `sfx: ${d.soundEffects.map((effect) => effect.text).join(", ")}` : "",
  ].filter(Boolean);
  return `Shot ${index + 1} (${fact.durationSec}s): ${parts.join("; ")}`;
}

/**
 * H3 基础档：把一个分镜行改写成英文可见描述（校验失败返回 undefined，渲染器退回通用英文句）。
 * 没有文本模型时直接返回 undefined——不阻塞纯视频项目，只是描述退回通用句。
 */
async function englishVisibleDescriptionForShot(
  db: MuvkaDb,
  projectId: string,
  desc: ReturnType<typeof VideoDescSchema.parse>,
  assetIds: string[],
  catalog: ReturnType<typeof assetMentionCatalog>,
): Promise<string | undefined> {
  const model = defaultTextModelName(db, projectId);
  if (!model) return undefined;
  const subjectEntries = assetIds.flatMap((id) => {
    const item = catalog.find((entry) => entry.assetId === id);
    if (!item) return [];
    const description = db
      .select({ description: assets.description })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
      .get()?.description;
    return [
      { assetId: id, name: item.name, type: item.type, ...(description ? { description } : {}) },
    ];
  });
  const subjects = subjectEntries.map(({ assetId: _assetId, ...subject }) => subject);
  const llm = buildRecordingLlmClient(db, projectId, "task:video_prompt:english_shot");
  // 名册进入改写约束（D-216）：输出多出人物时退回接地句子，而不是放行 `a man`。
  // 本镜连续性里的当前服装优先于设定板默认服装（D-312）。
  const cast = withContinuityOutfits(
    buildShotCast(db, projectId, subjects),
    subjectEntries.filter((entry) => entry.type === "character").map((entry) => entry.assetId),
    desc,
  );
  // D-316：动作链超过 2 段时改写只取前 2 段；被截断的镜头进审计流，供 QA 报告标「动作被截断」。
  const actionChain = inspectShotActionChain(desc);
  if (actionChain.truncated) {
    auditOwner.event(
      "provider_reference",
      {
        shotActionChainTruncated: true,
        keptBeats: actionChain.beats.length,
        droppedBeats: actionChain.dropped,
      },
      { phase: "video_prompt_action_chain" },
    );
  }
  return composeShotEnglishDescription({ desc, subjects, cast }, async ({ system, user }) => {
    const response = await llm.call({
      system,
      messages: [{ role: "user", content: user }],
      tools: [],
      model,
      purpose: "worker_text",
    });
    return response.text;
  });
}

/**
 * 按轨内有序镜头合成一段连贯、忠于事实的叙事，锚定项目视频视觉风格。用项目文本模型；
 * 没有文本模型或模型返回空时抛错（不降级）——「只有确定性格式层」正是要修掉的回归，
 * 叙事缺失必须表现为任务失败。
 */
async function synthesizeTrackNarrative(
  db: MuvkaDb,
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

/**
 * 生成一条轨的模型专属视频提示词并持久化收集到的引用。分两层：
 * （1）LLM 叙事合成把有序分镜事实 + 项目视频风格写成连贯、有故事感的描述
 *（让视频承载剧本/分镜产出的剧情，设计 gap #5）；随后
 * （2）逐行的确定性 {@link buildVideoPrompt} 格式层（每种 `VideoPromptFormat`
 * 各一份契约）原样保留。
 * 轨的 busy/idle/failed 状态由调用方负责。
 */
async function buildTrackVideoPrompt(
  db: MuvkaDb,
  task: TaskRow,
  track: typeof videoTracks.$inferSelect,
  videoAspectInstruction?: string | null,
): Promise<string | undefined> {
  const trackId = track.id;
  // D-005：reviewMode 下格式层只读——算出规范提示词，跳过写轨/写引用，把文本交给调用方送进生成流。
  const reviewMode = task.payload.reviewMode === true;

  // 一条轨聚合它所属分组的有序分镜行；join 表出现之前建的轨回落到旧的 1:1 关联。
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

  // 视觉风格片段会前置到每个分段，让视频提示词带上项目的观感。两层都可选：画风的强制视频视觉标签
  //（视觉圣经——`seedance_2` 用中文标签，其他格式用通用英文标签）锚定媒介（实拍还是赛璐璐动画等），
  // 绑定的导演风格再叠加可选风味。
  const videoTags = artStyleVideoTags(db, task.projectId);
  const artTags = format === "seedance_2" ? videoTags.seedanceCn : videoTags.english;
  const styleFragment =
    [artTags, directorStyleFragment(db, task.projectId), videoAspectInstruction]
      .filter(Boolean)
      .join(", ") || undefined;

  // 每个分镜行一段提示词，按轨内顺序排列；身份参考来自该行有序的 storyboard_assets 关联。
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
    // H3 基础档只发英文可见内容；其他格式保持原样。
    const visibleDescription =
      format === "minimax_h3_basic"
        ? await englishVisibleDescriptionForShot(db, task.projectId, desc, assetIds, catalog)
        : undefined;
    const built = buildVideoPrompt(format, {
      desc,
      assetNames,
      durationSec: row.durationSec || durationSec,
      styleFragment,
      firstFramePath,
      lastFramePath,
      referenceImagePaths,
      ...(visibleDescription ? { visibleDescription } : {}),
    });
    segments.push(built.prompt);
  }

  // 第 1 层：LLM 叙事合成——让视频拿到分镜产出的剧情。所有格式默认开启
  //（`formatRequiresNarrative` 可以让某个格式退出）。「配置缺失」（没有文本模型）干净地回落到
  // 确定性格式层——纯视频项目照常可用。但一旦配了文本模型，合成失败就抛出：不把一个本来能用的
  // 配置静默降级回没有剧情的拼接（设计 gap #5）。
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

  // 把收集到的输入持久化成归一化的轨引用；组装口径只在 `computeTrackReferences`（保留音频绑定，
  // 其余视觉引用重建）。
  const refs = computeTrackReferences(db, task.projectId, trackId, { dropForeignKinds: true });
  if (!refs) throw new Error("Track is not linked to any storyboard");
  const replaced = replaceTrackReferences(
    db,
    { projectId: task.projectId, actor: "worker", source: "task", operationId: newId("op") },
    trackId,
    refs,
  );
  if (!replaced.ok) throw new Error(replaced.code);
}

// ── 音色库：绑定、设计、上传克隆（D-403～D-409） ─────────────────────────────

/** 音色任务的可替换依赖；生产路径全部用默认值，测试注入替身（不碰真实 ffmpeg / ffprobe / 文本模型）。 */
export interface VoiceWorkerDeps {
  /** 量一段本地音频的时长（毫秒）；默认用 ffprobe。 */
  probeDurationMs?: (absolutePath: string) => Promise<number>;
  /** 锚点质检；默认用 ffmpeg 实测（{@link measureAnchorQa}）。 */
  measureQa?: (absolutePath: string) => Promise<VoiceProfileQa>;
  /** 预混 / 样本预处理用的 ffmpeg 执行器；默认 {@link runFfmpeg}。 */
  runFfmpeg?: typeof runFfmpeg;
  /** 生成音色描述的文本模型调用；默认用项目文本模型。 */
  describeVoice?: (prompt: { system: string; user: string }) => Promise<string>;
}

/** 音色绑定失败的带码错误：`code` 是诊断码，`message` 以码开头，任务诊断据此映射白话文案。 */
class VoiceBindingError extends Error {
  constructor(
    readonly code: "voice_no_unique_voice" | "voice_gender_unknown",
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "VoiceBindingError";
  }
}

type TtsModelDef = Extract<ModelDef, { kind: "tts" }>;

/** 取已解析 provider 上的 TTS 模型定义；找不到抛错（任务指向了不存在的模型）。 */
function resolvedTtsModel(resolved: ResolvedJobProvider): TtsModelDef {
  const model = resolved.def.models.find(
    (candidate): candidate is TtsModelDef =>
      candidate.kind === "tts" && candidate.modelName === resolved.modelName,
  );
  if (!model) throw new Error(`TTS model ${resolved.modelName} not found on ${resolved.def.id}`);
  return model;
}

type VoiceSynthesis = (request: TtsSynthesizeInput, signal?: AbortSignal) => Promise<TtsResult>;

function voiceTransport(resolved: ResolvedJobProvider): VoiceSynthesis {
  if (resolved.def.transport === "comfyui" && resolved.modelName === COMFYUI_DRAMA3_TTS_MODEL) {
    const baseUrl = providerBaseUrl(resolved.def, resolved.config, resolvedModel(resolved));
    return (request, signal) => runComfyDrama3Tts(baseUrl, request, signal);
  }
  if (resolved.def.transport !== "generic_tts") {
    throw new Error(
      `Provider ${resolved.def.id} cannot synthesize speech — enable a Generic TTS provider.`,
    );
  }
  return createTtsTransport(
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    providerPolicyFetch,
  ).synthesize;
}

/**
 * 一次计费的合成并把音频字节落盘：返回存储里的 data ref。请求引用按逻辑请求稳定（任务 + 目标 + 序号），
 * 本地写入在计费边界内——写文件失败会让预留保持 pending，而不是为丢失的音频扣分。
 */
async function synthesizeToStorage(
  db: MuvkaDb,
  task: TaskRow,
  resolved: ResolvedJobProvider,
  synthesize: VoiceSynthesis,
  input: { requestRef: string; request: TtsSynthesizeInput; signal?: AbortSignal },
): Promise<string> {
  const units = input.request.text.length;
  const filePath = await billedMediaDispatch(
    db,
    task,
    resolved,
    "tts",
    { requestRef: input.requestRef, maxUnits: units, actualUnits: () => units },
    async () => {
      const { bytes, contentType } = await synthesize(input.request, input.signal);
      if (input.signal?.aborted) throw new Error("cancelled");
      const stored = storeBytes(db, bytes, "audio", contentType);
      recordUnitUsage(db, {
        projectId: task.projectId,
        source: `task:${task.type}`,
        serviceKind: "tts",
        providerId: resolved.def.id,
        model: resolved.modelName,
        units,
      });
      return stored;
    },
  );
  return filePath;
}

function voiceContext(task: TaskRow) {
  return {
    projectId: task.projectId,
    actor: "worker" as const,
    source: "task" as const,
    operationId: newId("op"),
  };
}

function characterAssetOrThrow(db: MuvkaDb, task: TaskRow) {
  const assetId = task.relatedObject?.id;
  if (!assetId) throw new Error("Task has no related character asset");
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, task.projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) throw new Error(`Asset not found: ${assetId}`);
  return asset;
}

/** 角色设定里的性别 / 年龄等事实；性别先取 `character_bios.gender`，为空再从资产描述推断。 */
function characterVoiceFacts(db: MuvkaDb, projectId: string, asset: typeof assets.$inferSelect) {
  const bio = db
    .select()
    .from(characterBios)
    .where(and(eq(characterBios.projectId, projectId), eq(characterBios.name, asset.name)))
    .get();
  const gender = resolveRosterGender(bio?.gender, asset.description);
  return { bio, gender: gender === "unknown" ? "" : gender };
}

function setVoiceBindState(
  db: MuvkaDb,
  task: TaskRow,
  assetId: string,
  state: "generating" | "idle" | "succeeded" | "failed",
  extra: Partial<typeof assets.$inferInsert> = {},
) {
  updateAsset(db, voiceContext(task), assetId, { voiceBindState: state, ...extra });
}

/** profile 在匹配里的投影：`voiceId` 放 profile id，性别 / 年龄 / 风格提示取自 profile。 */
function profileAsMatchVoice(profile: typeof voiceProfiles.$inferSelect) {
  return {
    title: profile.name,
    voiceId: profile.id,
    gender: profile.gender || "neutral",
    ageHint: profile.ageHint,
    styleHint: profile.styleHint,
  };
}

const ANCHOR_LANGUAGE = "Chinese";

/**
 * 为角色资产绑定一个音色 profile，项目内音色唯一（D-405 / D-406）。`relatedObject` 指资产行。
 *
 * 流程：已锁定的角色直接跳过；按任务模型的预设把缺的 `preset` profile 补进音色库（只建行，幂等）；
 * 从未被其他角色 / 旁白占用的 profile 里用 `assignProjectVoices` 挑一个（性别硬筛，其余打分）；
 * 选中的预设 profile 还没有锚点时，用 CustomVoice 预设模式合成试听脚本定锚点；最后写资产的 `voiceProfileId`。
 * 失败把 `voiceBindState` 置 failed 后抛带码错误：`voice_gender_unknown`（需用户手选）/
 * `voice_no_unique_voice`（候选耗尽，UI 引导设计新音色或上传样本，不静默复用）。
 * 幂等：重跑覆盖写资产的绑定；预设 profile 与已定锚点的 profile 复用，不重复合成。
 * 计费：只有预设锚点合成产生费用（`voice_binding:<taskId>:anchor`）。
 */
export async function runVoiceBinding(
  db: MuvkaDb,
  task: TaskRow,
  deps: VoiceWorkerDeps = {},
): Promise<void> {
  const asset = characterAssetOrThrow(db, task);
  if (asset.voiceLockedAt) return;

  setVoiceBindState(db, task, asset.id, "generating");
  try {
    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    const ttsModel = resolvedTtsModel(resolved);
    const context = voiceContext(task);

    if (ttsModel.voiceModes.includes("preset")) {
      for (const voice of ttsModel.voices) {
        createVoiceProfile(db, context, {
          name: voice.title,
          sourceKind: "preset",
          sourceVoiceId: voice.voiceId,
          sourceTtsModel: resolved.modelName,
          language: ANCHOR_LANGUAGE,
          gender: voice.gender,
          ageHint: voice.ageHint,
          styleHint: voice.styleHint,
        });
      }
    }

    const { bio, gender } = characterVoiceFacts(db, task.projectId, asset);
    const narratorProfileId = db
      .select({ id: projects.narratorVoiceProfileId })
      .from(projects)
      .where(eq(projects.id, task.projectId))
      .get()?.id;
    const occupiedByOthers = db
      .select({ id: assets.id, voiceProfileId: assets.voiceProfileId })
      .from(assets)
      .where(and(eq(assets.projectId, task.projectId), eq(assets.type, "character")))
      .all()
      .filter((other) => other.id !== asset.id && other.voiceProfileId);
    // 已就绪的排在前面：同分时优先复用现成锚点，不为一个同样合适的预设再合成一次。
    const candidates = listVoiceProfiles(db, context)
      .filter(
        (profile) =>
          profile.state === "ready" ||
          (profile.state === "draft" && profile.sourceKind === "preset"),
      )
      .sort((left, right) => Number(right.state === "ready") - Number(left.state === "ready"));
    const assignment = assignProjectVoices(
      [
        ...occupiedByOthers.map((other) => ({
          key: other.id,
          profile: {
            name: "",
            gender: "",
            age: "",
            personality: "",
            identity: "",
            description: "",
          },
          lockedVoiceId: other.voiceProfileId,
        })),
        ...(narratorProfileId
          ? [
              {
                key: "narrator",
                profile: {
                  name: "",
                  gender: "",
                  age: "",
                  personality: "",
                  identity: "",
                  description: "",
                },
                lockedVoiceId: narratorProfileId,
              },
            ]
          : []),
        {
          key: asset.id,
          profile: {
            name: asset.name,
            gender,
            age: bio?.age ?? "",
            personality: bio?.personality ?? "",
            identity: bio?.identity ?? "",
            description: asset.description,
          },
        },
      ],
      candidates.map(profileAsMatchVoice),
    )[asset.id];
    if (assignment?.kind === "gender_unknown") {
      throw new VoiceBindingError(
        "voice_gender_unknown",
        `Cannot tell the gender of ${asset.name}; pick a voice manually.`,
      );
    }
    if (assignment?.kind !== "matched") {
      throw new VoiceBindingError(
        "voice_no_unique_voice",
        `No unused voice is left for ${asset.name}; design a new voice or upload a sample.`,
      );
    }
    const chosen = candidates.find((profile) => profile.id === assignment.voiceId);
    if (!chosen) throw new Error("voice_profile_unavailable: matched voice profile disappeared");

    // 预设 profile 还没有锚点：用预设模式合成试听脚本，定锚点后它和其他 profile 一样走克隆合成。
    if (chosen.state === "draft") {
      await anchorPresetProfile(db, task, resolved, ttsModel, chosen, deps);
    }
    setVoiceBindState(db, task, asset.id, "succeeded", { voiceProfileId: chosen.id });
  } catch (err) {
    setVoiceBindState(db, task, asset.id, "failed");
    throw err;
  }
}

/** 预设 profile 的锚点：CustomVoice 预设合成试听脚本 → 质检 → 待选锚点 → 确认就绪。 */
async function anchorPresetProfile(
  db: MuvkaDb,
  task: TaskRow,
  resolved: ResolvedJobProvider,
  ttsModel: TtsModelDef,
  profile: typeof voiceProfiles.$inferSelect,
  deps: VoiceWorkerDeps,
): Promise<void> {
  if (!profile.sourceVoiceId) throw new Error("voice_profile_unavailable: preset voice id missing");
  const filePath = await synthesizeToStorage(db, task, resolved, voiceTransport(resolved), {
    requestRef: `voice_binding:${task.id}:anchor:${profile.id}`,
    request: {
      mode: "preset",
      text: VOICE_AUDITION_SCRIPT,
      model: resolved.modelName,
      voiceId: profile.sourceVoiceId,
      language: ANCHOR_LANGUAGE,
      format: "wav",
    },
  });
  const qa = await (deps.measureQa ?? measureAnchorQa)(materializeForProvider(filePath));
  const violation = anchorQaViolation(qa);
  if (violation) throw new Error(`${violation}: the preset anchor failed its checks`);
  recordAnchorCandidate(db, {
    projectId: task.projectId,
    profileId: profile.id,
    filePath,
    transcript: VOICE_AUDITION_SCRIPT,
    language: ANCHOR_LANGUAGE,
    qa,
    model: ttsModel.modelName,
  });
  const confirmed = confirmVoiceProfileAnchor(db, voiceContext(task), profile.id);
  if (!confirmed.ok) throw new Error(confirmed.message);
}

/** 试听文本：固定试听脚本加本角色台词里最长的一句（有的话）；整段同时是锚点转写。 */
function auditionTranscript(db: MuvkaDb, projectId: string, assetId: string): string {
  let longest = "";
  const rows = db
    .select({ videoDesc: storyboards.videoDesc })
    .from(storyboards)
    .where(eq(storyboards.projectId, projectId))
    .all();
  for (const row of rows) {
    const dialogue = (row.videoDesc as { dialogue?: unknown } | null)?.dialogue;
    if (!Array.isArray(dialogue)) continue;
    for (const entry of dialogue) {
      const item = entry as { characterAssetId?: unknown; line?: unknown };
      if (item.characterAssetId === assetId && typeof item.line === "string") {
        if (item.line.length > longest.length) longest = item.line;
      }
    }
  }
  return longest ? `${VOICE_AUDITION_SCRIPT}${longest}` : VOICE_AUDITION_SCRIPT;
}

const DEFAULT_DESIGN_CANDIDATES = 3;
const MAX_DESIGN_CANDIDATES = 4;

async function defaultDescribeVoice(
  db: MuvkaDb,
  projectId: string,
  prompt: { system: string; user: string },
): Promise<string> {
  const model = defaultTextModelName(db, projectId);
  if (!model) throw new Error("voice_description_model_missing: no text model is configured");
  const llm = buildRecordingLlmClient(db, projectId, "task:voice_design:description");
  const response = await llm.call({
    system: prompt.system,
    messages: [{ role: "user", content: prompt.user }],
    tools: [],
    model,
    purpose: "worker_text",
  });
  return response.text;
}

/**
 * 音色设计（D-404）：音色描述 → 若干试听候选。`relatedObject` 指角色资产；`payload` 可带
 * `instructions`（用户确认 / 改写后的中文描述）与 `candidateCount`（1～4，缺省 3）。
 *
 * 前置条件：任务模型支持 `design` 模式（否则请求前 `tts_mode_unsupported`）；没给描述时用
 * `buildVoiceDescriptionPrompt` 让文本模型写，不合格重试一次，仍不合格 `voice_description_invalid`。
 * 产出：每个候选一条草稿设计音色 + 一条待选锚点候选（质检不达标记失败候选，不允许选定）；
 * 资产回到 `idle`，由用户选定后走 {@link confirmVoiceProfileAnchor}。失败置 `failed` 后抛出。
 * 计费：每个候选一次合成（`voice_design:<taskId>:<序号>`）；serial key 同资产的音频任务互斥。
 * 取消：合成间隙检查 signal，抛 `cancelled`，已落的候选保留。
 */
export async function runVoiceDesign(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: VoiceWorkerDeps = {},
): Promise<void> {
  const asset = characterAssetOrThrow(db, task);
  setVoiceBindState(db, task, asset.id, "generating");
  try {
    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    const ttsModel = resolvedTtsModel(resolved);
    if (!ttsModel.voiceModes.includes("design")) {
      throw new Error(`tts_mode_unsupported: ${resolved.modelName} cannot design voices`);
    }
    const { bio, gender } = characterVoiceFacts(db, task.projectId, asset);

    let instructions =
      typeof task.payload.instructions === "string" ? task.payload.instructions.trim() : "";
    if (!instructions) {
      const prompt = buildVoiceDescriptionPrompt({
        name: asset.name,
        gender: bio?.gender ?? "",
        age: bio?.age ?? "",
        identity: bio?.identity ?? "",
        personality: bio?.personality ?? "",
        speechStyle: bio?.speechStyle ?? "",
        description: asset.description,
      });
      const describe =
        deps.describeVoice ?? ((p: typeof prompt) => defaultDescribeVoice(db, task.projectId, p));
      let rejection = "";
      for (let attempt = 0; attempt < 2 && !instructions; attempt += 1) {
        const verdict = validateVoiceDescription(
          await describe(
            attempt === 0
              ? prompt
              : {
                  ...prompt,
                  user: `${prompt.user}\n\n上一次的描述被拒绝（${rejection}），请重写，只描述音色本身。`,
                },
          ),
        );
        if (verdict.ok) instructions = verdict.text;
        else rejection = verdict.reason;
      }
      if (!instructions) throw new Error(`voice_description_invalid: ${rejection}`);
    }

    const requested = Number(task.payload.candidateCount ?? DEFAULT_DESIGN_CANDIDATES);
    const count = Math.min(
      MAX_DESIGN_CANDIDATES,
      Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_DESIGN_CANDIDATES),
    );
    const transcript = auditionTranscript(db, task.projectId, asset.id);
    const synthesize = voiceTransport(resolved);
    const measure = deps.measureQa ?? measureAnchorQa;
    for (let index = 0; index < count; index += 1) {
      if (signal?.aborted) throw new Error("cancelled");
      const created = createVoiceProfile(db, voiceContext(task), {
        name: `${asset.name} · 设计 ${index + 1}`,
        sourceKind: "designed",
        designInstructions: instructions,
        sourceTtsModel: resolved.modelName,
        language: ANCHOR_LANGUAGE,
        gender,
        ageHint: bio?.age ?? "",
      });
      if (!created.ok) throw new Error(created.message);
      const filePath = await synthesizeToStorage(db, task, resolved, synthesize, {
        requestRef: `voice_design:${task.id}:${index}`,
        request: {
          mode: "design",
          text: transcript,
          model: resolved.modelName,
          instructions,
          language: ANCHOR_LANGUAGE,
          format: "wav",
        },
        signal,
      });
      const qa = await measure(materializeForProvider(filePath));
      const violation = anchorQaViolation(qa);
      recordAnchorCandidate(db, {
        projectId: task.projectId,
        profileId: created.value.id,
        filePath,
        transcript,
        language: ANCHOR_LANGUAGE,
        qa,
        model: resolved.modelName,
        ...(violation ? { errorReason: `${violation}: the candidate failed its checks` } : {}),
      });
    }
    setVoiceBindState(db, task, asset.id, "idle");
  } catch (err) {
    setVoiceBindState(db, task, asset.id, signal?.aborted ? "idle" : "failed");
    throw err;
  }
}

const VoiceClonePayload = z.object({
  /** 上传样本在 Data Root 里的 data ref（路由已核验类型与大小）。 */
  sampleDataRef: z.string().min(1),
  transcript: z.string().default(""),
  consent: z.object({
    kind: z.string(),
    speakerName: z.string().optional(),
    note: z.string().optional(),
  }),
  declaredByUserId: z.string().default(""),
  name: z.string().optional(),
  language: z.string().optional(),
});

/** 样本预处理：单声道 48 kHz、首尾去静音、响度归一到 −20 LUFS（自评）。 */
function buildVoiceSamplePreprocessArgs(input: string, output: string): string[] {
  const trim = "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1";
  return [
    "-y",
    "-i",
    input,
    "-ac",
    "1",
    "-ar",
    "48000",
    "-af",
    `${trim},areverse,${trim},areverse,loudnorm=I=-20:TP=-2:LRA=11`,
    "-c:a",
    "pcm_s16le",
    output,
  ];
}

/**
 * 上传克隆样本的校验与预处理（D-409）。`relatedObject` 指角色资产；`payload` 带样本 data ref、逐字转写、
 * 授权声明（本人声音 / 已获授权的说话人）与声明人。路由负责接收文件并核验类型；这里不信任路由已查过授权。
 *
 * 校验顺序（任一失败带码、什么都不落）：授权声明与声明人 `voice_consent_required`、转写
 * `voice_transcript_required`、样本时长 `voice_sample_too_short` / `voice_sample_too_long`（不自动截断，会破坏转写对齐）。
 * 通过后预处理 → 质检 → 建 `uploaded` 草稿 profile（带授权声明）→ 登记待选锚点 → 用 Base 克隆合成试听脚本作为试听候选。
 * 用户确认后走 {@link confirmVoiceProfileAnchor}。计费：只有试听合成（`voice_clone_prepare:<taskId>:audition`）。
 */
export async function runVoiceClonePrepare(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: VoiceWorkerDeps = {},
): Promise<void> {
  const asset = characterAssetOrThrow(db, task);
  setVoiceBindState(db, task, asset.id, "generating");
  try {
    const payload = VoiceClonePayload.parse(task.payload);
    if (
      !["own_voice", "authorized_speaker"].includes(payload.consent.kind) ||
      !payload.declaredByUserId.trim()
    ) {
      throw new Error("voice_consent_required: confirm you have the right to use this voice");
    }
    const transcript = payload.transcript.trim();
    if (!transcript)
      throw new Error("voice_transcript_required: the verbatim transcript is required");

    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    const ttsModel = resolvedTtsModel(resolved);
    if (!ttsModel.voiceModes.includes("reference_clone")) {
      throw new Error(`tts_mode_unsupported: ${resolved.modelName} cannot clone voices`);
    }
    const measure = deps.measureQa ?? measureAnchorQa;
    const samplePath = materializeForProvider(payload.sampleDataRef);
    const raw = await measure(samplePath);
    if (raw.durationMs < ANCHOR_MIN_MS)
      throw new Error("voice_sample_too_short: the sample is shorter than 5 seconds");
    if (raw.durationMs > ANCHOR_MAX_MS)
      throw new Error("voice_sample_too_long: the sample is longer than 30 seconds");

    const directory = join(storageRoot(db), "audio");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const processedPath = join(directory, `${newId("obj")}.wav`);
    await (deps.runFfmpeg ?? runFfmpeg)(
      buildVoiceSamplePreprocessArgs(samplePath, processedPath),
      {},
    );
    const qa = await measure(processedPath);
    const violation = anchorQaViolation(qa);
    if (violation) throw new Error(`${violation}: the processed sample failed its checks`);

    const { bio, gender } = characterVoiceFacts(db, task.projectId, asset);
    const language = payload.language?.trim() || ANCHOR_LANGUAGE;
    const created = createVoiceProfile(db, voiceContext(task), {
      name: payload.name?.trim() || `${asset.name} · 上传`,
      sourceKind: "uploaded",
      sourceTtsModel: resolved.modelName,
      language,
      gender,
      ageHint: bio?.age ?? "",
      consent: {
        kind: payload.consent.kind as "own_voice" | "authorized_speaker",
        declaredByUserId: payload.declaredByUserId,
        declaredAt: now(),
        ...(payload.consent.speakerName ? { speakerName: payload.consent.speakerName } : {}),
        ...(payload.consent.note ? { note: payload.consent.note } : {}),
      },
    });
    if (!created.ok) throw new Error(created.message);
    const anchorRef = toDataRef(processedPath);
    recordAnchorCandidate(db, {
      projectId: task.projectId,
      profileId: created.value.id,
      filePath: anchorRef,
      transcript,
      language,
      qa,
      model: resolved.modelName,
    });

    // 试听：以样本为参考合成试听脚本，让用户在确认前听到克隆效果。
    if (signal?.aborted) throw new Error("cancelled");
    const auditionRef = await synthesizeToStorage(db, task, resolved, voiceTransport(resolved), {
      requestRef: `voice_clone_prepare:${task.id}:audition`,
      request: {
        mode: "reference_clone",
        text: VOICE_AUDITION_SCRIPT,
        model: resolved.modelName,
        reference: {
          audioDataUri: `data:audio/wav;base64,${readFileSync(processedPath).toString("base64")}`,
          transcript,
        },
        language,
        format: "wav",
      },
      signal,
    });
    recordAnchorCandidate(db, {
      projectId: task.projectId,
      profileId: created.value.id,
      filePath: auditionRef,
      transcript: VOICE_AUDITION_SCRIPT,
      language,
      qa: null,
      model: resolved.modelName,
      kind: "audition",
    });
    setVoiceBindState(db, task, asset.id, "idle");
  } catch (err) {
    setVoiceBindState(db, task, asset.id, signal?.aborted ? "idle" : "failed");
    throw err;
  }
}

/**
 * 内置音效配方渲染入库（D-412）。`relatedObject` 指本项目的素材库；`payload.recipeIds` 为空 = 全部内置配方。
 *
 * 纯本地 ffmpeg 渲染，不调用 provider、不计费；渲染 → 规范化 → 判定 → 登记的细节在 `recipeInstaller`。
 * 幂等：已安装的配方（含判定失败的条目）按 `(配方, 版本)` 跳过，重试只补没装的。
 * serial key：`media:audio:<projectId>:sound_library:<projectId>`，同一项目的渲染互斥。
 * 取消：配方之间检查 signal，抛 `cancelled`；已登记的条目保留。判定失败的配方不让任务失败（它们作为 failed
 * 条目留在素材库里等人工处理），ffmpeg 不可用则任务失败。
 */
export async function runSoundRecipeRender(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: RecipeInstallerDeps = {},
): Promise<void> {
  const ownerUserId = resolveOwnerIdForProject(db, task.projectId);
  if (!ownerUserId) throw new Error(`Project owner not found: ${task.projectId}`);
  const recipeIds = z.array(z.string()).default([]).parse(task.payload.recipeIds);
  await installBuiltinRecipes(
    db,
    voiceContext(task),
    { ...(recipeIds.length > 0 ? { recipeIds } : {}), ownerUserId, signal },
    deps,
  );
}

// ── 对白 TTS（按句克隆合成） ────────────────────────────────────────────────

async function probeAudioDurationMs(absolutePath: string): Promise<number> {
  const probe = await probeDeliveryMedia({ mediaPath: absolutePath });
  const seconds = probe.status === "available" ? probe.facts.durationSec : null;
  if (!seconds || seconds <= 0) throw new Error("tts_line_duration_unreadable");
  return Math.round(seconds * 1000);
}

/** 一句台词合成要用的锚点：data URI、哈希（进指纹）与转写。 */
interface LineAnchor {
  profileId: string;
  language: string;
  audioDataUri: string;
  sha256: string;
  transcript: string;
}

/**
 * 按台词逐句解出锚点（与 `lines` 一一对应）：角色台词取资产绑定的 profile，旁白与无法归属的台词取项目旁白音色。
 * 解不出就抛带码错误——`voice_not_bound`（角色没绑）/ `narrator_voice_missing`（旁白没设，不回退到任意音色）/
 * `voice_profile_not_ready`（profile 不是就绪态），调用方据此不合成任何一句。
 */
function resolveDialogueAnchors(
  db: MuvkaDb,
  projectId: string,
  lines: readonly ShotAudioLine[],
): LineAnchor[] {
  const boundProfiles = new Map(
    db
      .select({ id: assets.id, voiceProfileId: assets.voiceProfileId })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all()
      .map((asset) => [asset.id, asset.voiceProfileId] as const),
  );
  const narratorProfileId = db
    .select({ id: projects.narratorVoiceProfileId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()?.id;
  const cache = new Map<string, LineAnchor>();
  const context = {
    projectId,
    actor: "worker" as const,
    source: "task" as const,
    operationId: "tts",
  };
  return lines.map((line) => {
    const profileId = line.narrator
      ? narratorProfileId
      : line.speakerAssetId
        ? boundProfiles.get(line.speakerAssetId)
        : null;
    if (!profileId) {
      throw new Error(
        line.narrator
          ? "narrator_voice_missing: set a narrator voice for this project first"
          : `voice_not_bound: ${line.speaker} has no bound voice — bind a voice first`,
      );
    }
    const cached = cache.get(profileId);
    if (cached) return cached;
    const profile = getVoiceProfile(db, context, profileId);
    const anchorId = profile.ok ? profile.value.anchorMediaVersionId : null;
    const version = anchorId
      ? db.select().from(mediaAssetVersions).where(eq(mediaAssetVersions.id, anchorId)).get()
      : null;
    if (!profile.ok || profile.value.state !== "ready" || !version) {
      throw new Error(
        `voice_profile_not_ready: the voice for ${line.speaker || "narration"} is not ready`,
      );
    }
    const bytes = readFileSync(materializeForProvider(version.dataRef));
    const anchor: LineAnchor = {
      profileId,
      language: profile.value.language,
      audioDataUri: `data:${version.mediaType};base64,${bytes.toString("base64")}`,
      sha256: version.sha256,
      transcript: profile.value.anchorTranscript,
    };
    cache.set(profileId, anchor);
    return anchor;
  });
}

/**
 * 把分镜的台词按句合成音频，并预混成一条镜头对白。`relatedObject` 指分镜行。
 *
 * 台词来源是分镜 `video_desc.dialogue[]`（D-301）：每句一段音频，说话人按 `ShotAudioPlan` 解析（D-302）。
 * 合成统一用 `reference_clone`（D-408）：以说话人 profile 的锚点音频与转写为参考，同一角色同一锚点；
 * 语气提示只在模型声明 `supportsInstructions` 时作为 `instructions` 发送，否则丢弃并进审计流（`tts_tone_hint_dropped`）。
 * 前置条件：分镜有台词（否则 `storyboard_no_dialogue`）；任务模型支持克隆（否则 `tts_reference_clone_unsupported`，
 * 不静默改用别的模型）；每句的锚点都解得出（见 {@link resolveDialogueAnchors}）。
 * 产出：每句一条未选中的音频候选，指纹带 profile、锚点哈希、转写、模型与起止时刻（`loadShotDialogueLines` 读回）；
 * 预混（`shotDialoguePremix`，句间留白，不做响度处理）选中后用任务标记关联逐句时间轴。
 * serial key：沿用 `media:audio:<projectId>:storyboard:<id>`，同一分镜不会并发合成。
 * 计费：每句按实际合成文本的字符数单独计（`tts:${taskId}:${storyboardId}:${lineId}`），本地写入在计费边界内——
 * 写文件失败会让预留保持 pending，而不是为丢失的音频扣分。
 * 幂等：每句按实际请求与连接摘要保存检查点；重试只补缺句，同任务变更输入不会重用旧音频。
 * 取消：把分镜音频状态推到 cancel 后抛出；失败推到 failed 并写 `audioError`，同时记一条失败 candidate。
 * 终态副作用：`taskTerminalEffects` 对 `tts_generation` 是 `audio_fail` / `audio_cancel`，兜底
 * worker 在动手前失败的情况。
 */
export async function runTtsGeneration(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: VoiceWorkerDeps = {},
): Promise<void> {
  const storyboardId = task.relatedObject?.id;
  if (!storyboardId) throw new Error("Task has no related storyboard");
  const plan = loadStoryboardAudioPlan(db, task.projectId, storyboardId);
  if (plan.lines.length === 0) {
    throw new Error("storyboard_no_dialogue: Storyboard has no dialogue line to voice");
  }
  const promptText = plan.lines.map((line) => line.text).join("\n");

  transitionStoryboardAudio(db, voiceContext(task), storyboardId, "start");

  let premixPath: string | null = null;
  try {
    if (signal?.aborted) throw new Error("cancelled");
    const resolved = resolveJobProvider(db, task.projectId, "tts", task.model);
    const ttsModel = resolvedTtsModel(resolved);
    if (!ttsModel.voiceModes.includes("reference_clone")) {
      throw new Error(
        `tts_reference_clone_unsupported: ${resolved.modelName} cannot clone voices — choose a voice-clone model in Settings`,
      );
    }
    // 合成之前先把每一句的锚点都解出来：缺音色时一句都不合成、不扣费。
    const anchors = resolveDialogueAnchors(db, task.projectId, plan.lines);
    const synthesize = voiceTransport(resolved);
    const probeDurationMs = deps.probeDurationMs ?? probeAudioDurationMs;
    const previousLines = loadShotDialogueLines(db, task.projectId, storyboardId, task.id);
    const premixLineIds: string[] = [];
    const synthesized: {
      line: ShotAudioLine;
      anchor: LineAnchor;
      filePath: string;
      ms: number;
    }[] = [];
    for (const [index, line] of plan.lines.entries()) {
      const anchor = anchors[index] as LineAnchor;
      if (signal?.aborted) throw new Error("cancelled");
      const sendTone = Boolean(line.toneHint) && ttsModel.supportsInstructions;
      if (line.toneHint && !sendTone) {
        auditOwner.event(
          "provider_reference",
          { toneHintDropped: true, lineId: line.lineId },
          { phase: "tts_tone_hint_dropped" },
        );
      }
      const request: TtsSynthesizeInput = {
        mode: "reference_clone",
        text: line.text,
        model: resolved.modelName,
        reference: { audioDataUri: anchor.audioDataUri, transcript: anchor.transcript },
        ...(anchor.language ? { language: anchor.language } : {}),
        ...(sendTone && line.toneHint ? { instructions: line.toneHint } : {}),
        format: "wav",
      };
      const requestFingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            providerId: resolved.def.id,
            configId: resolved.config.id,
            voiceProfileId: anchor.profileId,
            anchorSha256: anchor.sha256,
            request,
          }),
        )
        .digest("hex");
      const previous = previousLines.find(
        (fact) =>
          fact.taskId === task.id &&
          fact.lineId === line.lineId &&
          fact.requestFingerprint === requestFingerprint,
      );
      const previousCandidate = previous
        ? db
            .select()
            .from(mediaCandidates)
            .where(
              and(
                eq(mediaCandidates.projectId, task.projectId),
                eq(mediaCandidates.targetId, storyboardId),
                eq(mediaCandidates.inputFingerprint, encodeTtsLineFingerprint(previous)),
                eq(mediaCandidates.state, "succeeded"),
              ),
            )
            .get()
        : undefined;
      const reusablePath = previousCandidate?.filePath;
      const filePath =
        reusablePath && existsSync(materializeForProvider(reusablePath))
          ? reusablePath
          : await synthesizeToStorage(db, task, resolved, synthesize, {
              requestRef: `tts:${task.id}:${storyboardId}:${line.lineId}:${requestFingerprint}`,
              request,
              signal,
            });
      const ms = await probeDurationMs(materializeForProvider(filePath));
      synthesized.push({ line, anchor, filePath, ms });
      const position = layoutDialogueLines(
        synthesized.map((item) => ({
          ms: item.ms,
          speaker: item.line.speakerAssetId ?? "narrator",
        })),
      )[index];
      const inputFingerprint = encodeTtsLineFingerprint({
        taskId: task.id,
        lineId: line.lineId,
        speaker: line.speaker,
        text: line.text,
        voiceProfileId: anchor.profileId,
        anchorSha256: anchor.sha256,
        anchorTranscript: anchor.transcript,
        model: resolved.modelName,
        requestFingerprint,
        startMs: position?.startMs ?? 0,
        endMs: position?.endMs ?? 0,
      });
      if (
        previousCandidate?.inputFingerprint !== inputFingerprint ||
        previousCandidate.filePath !== filePath
      ) {
        const saved = recordMediaCandidate(db, {
          projectId: task.projectId,
          targetKind: "storyboard",
          targetId: storyboardId,
          mediaKind: "audio",
          filePath,
          state: "succeeded",
          prompt: line.text,
          model: resolved.modelName,
          inputFingerprint,
        });
        premixLineIds.push(saved.id);
      } else premixLineIds.push(previousCandidate.id);
    }

    const placed = layoutDialogueLines(
      synthesized.map((item) => ({ ms: item.ms, speaker: item.line.speakerAssetId ?? "narrator" })),
    );
    const premixDirectory = join(storageRoot(db), "audio");
    mkdirSync(premixDirectory, { recursive: true, mode: 0o700 });
    premixPath = join(premixDirectory, `${newId("obj")}.wav`);
    await (deps.runFfmpeg ?? runFfmpeg)(
      buildDialoguePremixFfmpegArgs({
        lines: synthesized.map((item, index) => ({
          path: materializeForProvider(item.filePath),
          startMs: placed[index]?.startMs ?? 0,
        })),
        outputPath: premixPath,
      }),
      { signal },
    );
    if (signal?.aborted) throw new Error("cancelled");
    const premixRef = toDataRef(premixPath);

    db.transaction(() => {
      const current = db
        .select({ videoDesc: storyboards.videoDesc })
        .from(storyboards)
        .where(and(eq(storyboards.projectId, task.projectId), eq(storyboards.id, storyboardId)))
        .get();
      if (!current || dialogueSourceHash(current.videoDesc) !== plan.dialogueSourceHash) {
        throw Object.assign(new Error("dialogue_audio_stale"), { retry: { retry: false } });
      }
      transitionStoryboardAudio(db, voiceContext(task), storyboardId, "succeed", {
        audioPath: premixRef,
      });
      recordMediaCandidate(db, {
        projectId: task.projectId,
        targetKind: "storyboard",
        targetId: storyboardId,
        mediaKind: "audio",
        filePath: premixRef,
        state: "succeeded",
        prompt: promptText,
        model: resolved.modelName,
        inputFingerprint: encodeTtsPremix(task.id, premixLineIds),
        dialogueSourceHash: plan.dialogueSourceHash,
        select: true,
      });
    });
  } catch (err) {
    if (premixPath) await rm(premixPath, { force: true });
    if (signal?.aborted) {
      transitionStoryboardAudio(db, voiceContext(task), storyboardId, "cancel");
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    transitionStoryboardAudio(db, voiceContext(task), storyboardId, "fail", { audioError: reason });
    recordMediaCandidate(db, {
      projectId: task.projectId,
      targetKind: "storyboard",
      targetId: storyboardId,
      mediaKind: "audio",
      filePath: null,
      state: "failed",
      errorReason: reason,
      prompt: promptText,
      model: task.model ?? null,
    });
    throw err;
  }
}

// ── 共用解析与文本助手 ──────────────────────────────────────────────────────

/** 模型输出不是可解析的 JSON：message 固定为稳定码，具体原因放 `detail` 进任务诊断。 */
/**
 * 丢弃行里批次不存在的原文块 id。仍有有效块的行保留；有未知 id 且一个有效块都不剩的行
 * 无法回溯来源，返回其第一个未知 id 让调用方决定重跑或失败。非数组 / 非字符串的值交给行校验报错。
 */
function filterUnknownSourceChunks(
  rows: Record<string, unknown>[],
  chunkById: ReadonlyMap<string, unknown>,
): {
  rows: Record<string, unknown>[];
  dropped: Array<{ canonicalName: string; chunkId: string }>;
  orphanChunkId: string | null;
} {
  const dropped: Array<{ canonicalName: string; chunkId: string }> = [];
  let orphanChunkId: string | null = null;
  const next = rows.map((raw) => {
    if (!Array.isArray(raw.sourceChunkIds)) return raw;
    const ids = raw.sourceChunkIds as unknown[];
    const unknown = ids.filter((id): id is string => typeof id === "string" && !chunkById.has(id));
    const [firstUnknown] = unknown;
    if (firstUnknown === undefined) return raw;
    const valid = ids.filter((id) => typeof id !== "string" || chunkById.has(id));
    if (valid.length === 0) {
      orphanChunkId ??= firstUnknown;
      return raw;
    }
    const canonicalName = typeof raw.canonicalName === "string" ? raw.canonicalName : "";
    for (const chunkId of unknown) dropped.push({ canonicalName, chunkId });
    return { ...raw, sourceChunkIds: valid };
  });
  return { rows: next, dropped, orphanChunkId };
}

class LlmOutputJsonError extends Error {
  constructor(readonly detail: string) {
    super("llm_output_json_invalid");
    this.name = "LlmOutputJsonError";
  }
}

/** 从模型文本里抠出 JSON 数组，容忍代码围栏与前后散文；解析不出抛 `llm_output_json_invalid`，结果不是数组也抛错。
 * 只保留对象元素，非对象项静默丢弃（数组里混进字符串/数字不影响其余行）。 */
function parseJsonArray(text: string): Record<string, unknown>[] {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) {
    throw new LlmOutputJsonError(`no JSON array: ${truncate(cleaned, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new LlmOutputJsonError(
      `Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) throw new Error("Result is not a JSON array");
  return parsed.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
}

/** 与 {@link parseJsonArray} 同一套容忍策略，取对象；结果不是对象（或为数组）时抛错。 */
function parseJsonObject(text: string): Record<string, unknown> {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new LlmOutputJsonError(`no JSON object: ${truncate(cleaned, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new LlmOutputJsonError(
      `Failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Result is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** 把模型给的字符串列表规范化：数组逐项转字符串并去掉空值；单个字符串按中英文逗号/顿号切分。 */
function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === "string" && value.trim()) return value.split(/[,、，]/).map((s) => s.trim());
  return [];
}

/** 把模型给的评分夹到 0-10；非数字（含 NaN）按 0 处理。 */
function clampScore(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(10, Math.max(0, n));
}

/** 截断超长文本并加省略号；用于错误消息里带一段模型原文。 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 修复提示词里的模型原文摘录：上限 24,000 字符，超了保留头 75% + 尾 25%，中间标注省略；
 * 让修复调用本身不会因为原文太长而超出上下文。 */
function repairResponseExcerpt(text: string): string {
  const maxChars = 24_000;
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.75));
  const tail = text.slice(-Math.floor(maxChars * 0.25));
  return `${head}\n\n[...truncated for bounded repair...]\n\n${tail}`;
}

/** 等待指定毫秒数；测试注入假 sleep 以跳过真实等待。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
