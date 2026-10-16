/**
 * 任务终态的关联对象副作用：任务进入 `failed` / `cancelled` 时，把相关的资产、分镜、
 * 视频轨、音频、章节与生成尝试推到对应终态。
 *
 * 数据通道：`TaskCenter.onTaskChange` → `context.ts` 的 `safeObserver` → 本模块；
 * `taskFailureEffects` / `taskCancellationEffects` 是旧入口，同样转发到这里。
 * 不变量：
 *   1. 每个 TaskType 必须在 `TASK_TERMINAL_EFFECT_POLICIES` 里显式声明两种终态的效果，
 *      漏一个编译不过（`satisfies Record<TaskType, TaskTerminalEffectPolicy>`）；
 *   2. 只处理 `failed` / `cancelled` 且带 `relatedObject.id` 的任务，其余直接返回；
 *   3. 状态转换 helper 对已处于目标状态的行返回 `reused`，因此重复调用安全。
 * 边界：不写任务行本身（任务中心负责），不重试，也不生成内容。
 */
import {
  type MarkArtLandDb,
  and,
  assets,
  chapters,
  deliveryCompilations,
  deliveryTimelines,
  eq,
  generationAttempts,
  inArray,
  tasks,
  videoCandidates,
} from "@markartland/db";
import { type TaskType, TaskType as TaskTypeSchema, newId, now } from "@markartland/shared";
import { ACTIVE_GENERATION_STATES, isActiveGenerationState } from "@markartland/shared/enums";
import type { TaskRow } from "@markartland/tasks";
import { updateAsset } from "./dataObjects/assetCommands";
import {
  transitionAssetGeneration,
  transitionImageFlowGeneration,
  transitionStoryboardAudio,
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./dataObjects/generationStateTransitions";
import { transitionGenerationAttempt } from "./dataObjects/mediaVersionCommands";
import { updateChapter } from "./dataObjects/narrativeCommands";
import { cancelDeliveryCompilation, failDeliveryCompilation } from "./deliveryCompilation";
import { cancelDeliveryTimeline, failDeliveryTimeline } from "./deliveryTimeline";
import { discardVideoCandidate, markVideoRemoteAwaitingRecovery } from "./videoRemoteRecovery";

/**
 * 终态效果枚举。命名规则：`<对象>_fail` / `<对象>_cancel`；`none` 表示不需要动关联对象
 *（文档类任务的内容由 worker 自己保证）。
 */
export type TaskTerminalEffect =
  | "none"
  | "asset_fail"
  | "asset_cancel"
  | "derived_asset_fail"
  | "derived_asset_cancel"
  | "storyboard_fail"
  | "storyboard_cancel"
  | "image_flow_fail"
  | "image_flow_cancel"
  | "prompt_target_fail"
  | "track_fail"
  | "video_cancel"
  | "audio_fail"
  | "audio_cancel"
  | "voice_fail"
  | "voice_cancel"
  | "delivery_assembly_fail"
  | "delivery_assembly_cancel"
  | "chapter_write_fail"
  | "chapter_event_fail"
  | "chapter_write_cancel"
  | "chapter_event_cancel"
  | "creation_cancel";

/** 一个任务类型的两种终态各自对应的效果。 */
export interface TaskTerminalEffectPolicy {
  /** `failed` 时的效果。 */
  failed: TaskTerminalEffect;
  /** `cancelled` 时的效果。 */
  cancelled: TaskTerminalEffect;
}

/** 两类终态都不需要动关联对象。 */
const NO_TERMINAL_EFFECTS = { failed: "none", cancelled: "none" } as const;

/**
 * 终态效果的穷尽声明表。新增 TaskType 时必须同时决定两种终态的行为，否则编译报错。
 */
export const TASK_TERMINAL_EFFECT_POLICIES = {
  creative_document_generation: NO_TERMINAL_EFFECTS,
  story_bible_generation: NO_TERMINAL_EFFECTS,
  chapter_outline_generation: NO_TERMINAL_EFFECTS,
  chapter_writing: { failed: "chapter_write_fail", cancelled: "chapter_write_cancel" },
  chapter_event_extraction: { failed: "chapter_event_fail", cancelled: "chapter_event_cancel" },
  asset_extraction: NO_TERMINAL_EFFECTS,
  asset_feature_extraction: NO_TERMINAL_EFFECTS,
  prompt_generation: { failed: "prompt_target_fail", cancelled: "none" },
  asset_image_generation: { failed: "asset_fail", cancelled: "asset_cancel" },
  derived_asset_generation: { failed: "derived_asset_fail", cancelled: "derived_asset_cancel" },
  storyboard_image_generation: { failed: "storyboard_fail", cancelled: "storyboard_cancel" },
  image_flow_generation: { failed: "image_flow_fail", cancelled: "image_flow_cancel" },
  video_prompt_generation: { failed: "track_fail", cancelled: "video_cancel" },
  video_generation: { failed: "track_fail", cancelled: "video_cancel" },
  // 排队中的取消不会进 worker；两条路径共用同一个幂等 attempt owner，已就绪的产物也保留。
  creation_generation: { failed: "none", cancelled: "creation_cancel" },
  // 在找到对账/派发 worker 之前，所有入口都禁用它——还不会有这种行。
  // 依据见 `packages/shared/src/taskCapabilities.ts` 的 `native_av_generation.disabledReason`。
  native_av_generation: NO_TERMINAL_EFFECTS,
  video_lipsync: NO_TERMINAL_EFFECTS,
  video_composite: NO_TERMINAL_EFFECTS,
  delivery_gate_check: NO_TERMINAL_EFFECTS,
  voice_binding: { failed: "voice_fail", cancelled: "voice_cancel" },
  tts_generation: { failed: "audio_fail", cancelled: "audio_cancel" },
  // 产出的是资产上的待选音色：失败 / 取消回到资产的音色绑定状态，不碰分镜音频。
  voice_design: { failed: "voice_fail", cancelled: "voice_cancel" },
  voice_clone_prepare: { failed: "voice_fail", cancelled: "voice_cancel" },
  // 装配任务持有的时间线 / 合集可能停在 queued（任务 pending 时被取消或回收），不收口就永久卡死（D-508）。
  delivery_assembly: { failed: "delivery_assembly_fail", cancelled: "delivery_assembly_cancel" },
  sound_recipe_render: NO_TERMINAL_EFFECTS,
  export: NO_TERMINAL_EFFECTS,
  lesson_plan_generation: NO_TERMINAL_EFFECTS,
  slide_generation: NO_TERMINAL_EFFECTS,
  avatar_generation: NO_TERMINAL_EFFECTS,
  concept_generation: NO_TERMINAL_EFFECTS,
  variant_generation: NO_TERMINAL_EFFECTS,
  level_generation: NO_TERMINAL_EFFECTS,
  gameplay_capture: NO_TERMINAL_EFFECTS,
  branch_design_generation: NO_TERMINAL_EFFECTS,
  branch_assembly: NO_TERMINAL_EFFECTS,
  production_operation: NO_TERMINAL_EFFECTS,
} as const satisfies Record<TaskType, TaskTerminalEffectPolicy>;

/**
 * 按策略表施加唯一的关联对象终态效果。
 *
 * 幂等：状态转换 helper 对已是目标状态的对象直接返回，重复调用不会二次推进。
 * 只读任务行，随后写关联对象；不写任务行、不入队新任务。
 * `failureReason` 为空时用兜底文案（任务在生成开始前就失败，没有具体原因可写）。
 */
export function applyTaskTerminalEffects(db: MarkArtLandDb, task: TaskRow): void {
  if (task.state !== "failed" && task.state !== "cancelled") return;
  const id = task.relatedObject?.id;
  if (!id) return;
  const taskType = TaskTypeSchema.safeParse(task.type);
  if (!taskType.success) return;

  const effect: TaskTerminalEffect = TASK_TERMINAL_EFFECT_POLICIES[taskType.data][task.state];
  if (effect === "none") return;

  const context = {
    projectId: task.projectId,
    actor: "system" as const,
    source: "task" as const,
    operationId: newId("op"),
  };
  const failureReason = task.failureReason ?? "Task failed before generation started";

  switch (effect) {
    case "creation_cancel": {
      // 只认请求 id 与 attemptId 都对得上的尝试行；缺一个就放弃（不猜）。
      const attemptId = task.payload?.attemptId;
      if (task.relatedObject?.kind !== "generation_request" || typeof attemptId !== "string")
        return;
      const attempt = db
        .select({ id: generationAttempts.id })
        .from(generationAttempts)
        .where(and(eq(generationAttempts.id, attemptId), eq(generationAttempts.requestId, id)))
        .get();
      if (attempt) transitionGenerationAttempt(db, attempt.id, { state: "cancelled" });
      return;
    }
    case "asset_fail":
      transitionAssetGeneration(db, context, { kind: "asset", id }, "fail", {
        errorReason: failureReason,
      });
      return;
    case "asset_cancel":
      transitionAssetGeneration(db, context, { kind: "asset", id }, "cancel");
      return;
    case "derived_asset_fail":
      transitionAssetGeneration(db, context, { kind: "derived_asset", id }, "fail", {
        errorReason: failureReason,
      });
      return;
    case "derived_asset_cancel":
      transitionAssetGeneration(db, context, { kind: "derived_asset", id }, "cancel");
      return;
    case "storyboard_fail":
      transitionStoryboardGeneration(db, context, id, "fail", { failureReason });
      return;
    case "storyboard_cancel":
      transitionStoryboardGeneration(db, context, id, "cancel");
      return;
    case "image_flow_fail":
      transitionImageFlowGeneration(db, context, id, "fail", { errorReason: failureReason });
      return;
    case "image_flow_cancel":
      transitionImageFlowGeneration(db, context, id, "cancel");
      return;
    case "prompt_target_fail":
      // 只有视频轨提示词把失败落到轨道上；其他 prompt_generation 目标没有对应状态。
      if (task.relatedObject?.kind === "video_track") {
        transitionTrackGeneration(db, context, id, "fail", { failureReason });
      }
      return;
    case "track_fail":
      transitionTrackGeneration(db, context, id, "fail", { failureReason });
      return;
    case "video_cancel":
      transitionTrackGeneration(db, context, id, "cancel");
      cleanupCancelledVideoCandidates(db, task.projectId, id);
      return;
    case "audio_fail":
      transitionStoryboardAudio(db, context, id, "fail", { audioError: failureReason });
      return;
    case "audio_cancel":
      transitionStoryboardAudio(db, context, id, "cancel");
      return;
    case "voice_fail":
      updateActiveVoiceBinding(db, task.projectId, id, context, "failed");
      return;
    case "voice_cancel":
      updateActiveVoiceBinding(db, task.projectId, id, context, "idle");
      return;
    case "delivery_assembly_fail":
      settleDeliveryAssembly(db, task, context, "fail");
      return;
    case "delivery_assembly_cancel":
      settleDeliveryAssembly(db, task, context, "cancel");
      return;
    case "chapter_write_fail":
    case "chapter_event_fail":
    case "chapter_write_cancel":
    case "chapter_event_cancel":
      settleChapterTask(db, task, context, failureReason);
      return;
    default:
      assertNever(effect);
  }
}

/** 同一章节已有另一活动任务时，旧任务的终态与流错误不得覆盖它。 */
export function hasOtherActiveChapterTask(db: MarkArtLandDb, task: TaskRow): boolean {
  const id = task.relatedObject?.id;
  if (!id || task.relatedObject?.kind !== "chapter") return false;
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, task.projectId),
        eq(tasks.type, task.type),
        inArray(tasks.state, ["pending", "running"]),
      ),
    )
    .all()
    .some(
      (row) =>
        row.id !== task.id && row.relatedObject?.kind === "chapter" && row.relatedObject.id === id,
    );
}

/** 只收口仍活动且未被另一任务接管的章节；迟到失败不能覆盖已保存的成功。 */
function settleChapterTask(
  db: MarkArtLandDb,
  task: TaskRow,
  context: Parameters<typeof updateChapter>[1],
  failureReason: string,
): void {
  const id = task.relatedObject?.id;
  if (!id || task.relatedObject?.kind !== "chapter") return;
  const write = task.type === "chapter_writing";
  const current = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.id, id), eq(chapters.projectId, task.projectId)))
    .get();
  if (!current || !isActiveGenerationState(write ? current.writeState : current.eventState)) return;
  if (hasOtherActiveChapterTask(db, task)) return;
  const reason =
    task.state === "cancelled"
      ? write
        ? "Chapter writing was cancelled before completion."
        : "Chapter event extraction was cancelled before completion."
      : failureReason;
  const result = updateChapter(
    db,
    context,
    id,
    write
      ? { writeState: "failed", writeError: reason }
      : { eventState: "failed", eventError: reason },
  );
  if (!result.ok) throw new Error(result.code);
}

/**
 * 把装配任务持有、仍在 `queued` / `running` 的交付时间线与合集收口：失败置 `failed`（码 `assembly_task_failed`），
 * 取消置 `cancelled`。worker 正常失败路径已经自己落了精确错误码，这里只兜住 worker 没机会运行的情形
 *（pending 时被取消、重启回收）。已是终态或不属于本任务的行不动；命令口对重复调用幂等。
 */
function settleDeliveryAssembly(
  db: MarkArtLandDb,
  task: TaskRow,
  context: Parameters<typeof updateAsset>[1],
  outcome: "fail" | "cancel",
): void {
  const active = ["queued", "running"];
  for (const timeline of db
    .select({ id: deliveryTimelines.id })
    .from(deliveryTimelines)
    .where(
      and(
        eq(deliveryTimelines.projectId, task.projectId),
        eq(deliveryTimelines.taskId, task.id),
        inArray(deliveryTimelines.status, active),
      ),
    )
    .all()) {
    if (outcome === "cancel") cancelDeliveryTimeline(db, context, timeline.id);
    else failDeliveryTimeline(db, context, timeline.id, task.id, ASSEMBLY_TASK_FAILED);
  }
  for (const compilation of db
    .select({ id: deliveryCompilations.id })
    .from(deliveryCompilations)
    .where(
      and(
        eq(deliveryCompilations.projectId, task.projectId),
        eq(deliveryCompilations.taskId, task.id),
        inArray(deliveryCompilations.status, active),
      ),
    )
    .all()) {
    if (outcome === "cancel") cancelDeliveryCompilation(db, context, compilation.id);
    else failDeliveryCompilation(db, context, compilation.id, task.id, ASSEMBLY_TASK_FAILED);
  }
}

const ASSEMBLY_TASK_FAILED = "assembly_task_failed";

/**
 * 清理该轨上仍在 `generating` 的候选：已经提交到远端的标成 `abandoned_pending`，
 * 交给远端恢复流程收尾（远端作业可能还在跑，不能当没提交过）；还没提交的直接丢弃。
 */
function cleanupCancelledVideoCandidates(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
): void {
  const timestamp = now();
  const candidates = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, projectId),
        eq(videoCandidates.trackId, trackId),
        eq(videoCandidates.state, "generating"),
      ),
    )
    .all();
  for (const candidate of candidates) {
    if (candidate.remoteJobId) {
      markVideoRemoteAwaitingRecovery(db, {
        candidateId: candidate.id,
        state: "abandoned_pending",
        reason: "Local task was cancelled after the remote API accepted the video job.",
        timestamp,
      });
    } else {
      discardVideoCandidate(db, candidate.id);
    }
  }
}

/**
 * 只改仍处于活动生成态（`queued` / `generating`）的语音绑定行：
 * 失败置 `failed`，取消置 `idle`（可以再次绑定）；已是终态的行不动，避免覆盖成功结果。
 */
function updateActiveVoiceBinding(
  db: MarkArtLandDb,
  projectId: string,
  assetId: string,
  context: Parameters<typeof updateAsset>[1],
  state: "failed" | "idle",
): void {
  const active = db
    .select({ state: assets.voiceBindState })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, assetId),
        inArray(assets.voiceBindState, [...ACTIVE_GENERATION_STATES]),
      ),
    )
    .get();
  if (active) updateAsset(db, context, assetId, { voiceBindState: state });
}

/** 穷尽性检查：策略表新增效果却漏了 switch 分支时在这里立刻报错，而不是静默什么都不做。 */
function assertNever(value: never): never {
  throw new Error(`Unhandled task terminal effect: ${String(value)}`);
}
