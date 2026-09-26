/**
 * 宣发批次的只读视图与对账读数：把批次行、任务行和剧集行投影成表格与统计。
 *
 * 数据通道：`promoBatchRuns` + `tasks` + `scriptEpisodes` → 本模块 → `batches` 路由 → `promo_batch` 页面。
 * 边界：本模块只读，不写库也不缓存派生结果；阶段状态以任务行为事实来源，删掉任务后下次读取就回到未开始。
 * 不变量：
 *   1. 被 `dataObjects/ownershipPolicy.test.ts` 按源码文本扫描（扫 `lib/server` 全目录）：注释里不得写出
 *      表写入调用形态（`.insert`/`.update`/`.delete` 后直接跟表名），要写就写「插入一行 `assets`」。
 *   2. 视图永远带 `projectId` 过滤；跨项目的任务行不得进入结果。
 *   3. 阶段没有任务行时 `taskId` 为 null；任务被删掉后，下次读取也会回到这个未开始的占位状态。
 */

import {
  type MarkArtLandDb,
  and,
  eq,
  promoBatchRuns,
  scriptEpisodes,
  tasks,
} from "@markartland/db";
import {
  PROMO_BATCH_PHASE_STAGES,
  PROMO_CLIP_STAGES,
  type PromoClipStage,
} from "./promoClipPipeline";

/** 入口与终态阶段不是任务：它们不进表格列，只是状态机两端的标记。 */
const TERMINAL_OR_ENTRY_STAGES = new Set<PromoClipStage>(["briefed", "done", "blocked"]);
/**
 * 确定性失败的关键字表：命中才在视图里显示 blocked；网络抖动等瞬时失败保持 failed，让重试还有意义。
 * 与 `promoClipPipeline.ts` 的 `classifyPromoClipFailure` 同一口径，改一处要同步另一处。
 */
const DETERMINISTIC_FAILURE =
  /model_not_configured|dependency_missing|missing_dependency|invalid_input|unauthorized|forbidden|authentication|auth_failed|invalid_credentials|quota_exceeded|insufficient_quota/i;

/** 表格里的六列任务阶段，顺序即流水线顺序。 */
export type PromoBatchStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;

/** 批次表格的六个任务列，按流水线顺序排列。 */
export const PROMO_BATCH_STAGES: readonly PromoBatchStage[] = PROMO_CLIP_STAGES.filter(
  (stage): stage is PromoBatchStage => !TERMINAL_OR_ENTRY_STAGES.has(stage),
);

/** 表格里一个阶段格的展示数据；没有任务行时各字段取空值。 */
export interface PromoBatchStageView {
  /** 任务状态；确定性失败显示 `blocked`，其余沿用任务行的状态。 */
  state: string;
  /** 该阶段最新任务的 id；null 表示这个阶段还没有任务行。 */
  taskId: string | null;
  /** 失败原因原文；null 表示任务没失败或任务行没记原因。 */
  failureReason: string | null;
  /** 当前任务已重试的次数。 */
  retryCount: number;
  /** 任务行上的重试上限；0 表示不重试。 */
  maxRetries: number;
  /** 任务创建时间，Unix 毫秒；null 表示没有任务行。 */
  createdAt: number | null;
}

/** 表格里的一行：一个片段及其六个阶段格。 */
export interface PromoBatchClipView {
  clipId: string;
  /** 片段绑定的剧集；null 表示还没归到剧集（例如只有任务行、剧集行缺失）。 */
  scriptEpisodeId: string | null;
  stages: Record<PromoBatchStage, PromoBatchStageView>;
}

/** E-05：表格里展示的质量任务状态。 */
export type EvidenceTaskStatus = "pending" | "running" | "pass" | "fail" | "uncertain";

/** 批次详情接口的返回体：批次行、片段矩阵与 production run 绑定。 */
export interface PromoBatchView {
  batch: typeof promoBatchRuns.$inferSelect;
  clips: PromoBatchClipView[];
  /** 该批次绑定的 production run；null 表示 E-05 之前的旧式批次。 */
  productionRunId: string | null;
}

/** 对账条目状态：还有任务在跑就是 running，被卡住就是 blocked。 */
export type LoopReconciliationState = "succeeded" | "blocked" | "running";

/** 对账列表里的一条片段记录。 */
export interface LoopReconciliationItem {
  clipId: string;
  state: LoopReconciliationState;
  /** 卡住该片段的失败原因；null 表示没有阻塞任务。 */
  blockedReason: string | null;
  /** 交付门判定：没有质量任务时是 pending。 */
  deliveryGate: "pass" | "pending" | "failed";
  /** E-05：新式批次的真实质量证据状态；旧式批次恒为 null。 */
  evidenceStatus: EvidenceTaskStatus | null;
  /** 特征卡置信度；null 表示任务里没有任何特征卡信息。 */
  featureCardConfidence: "high" | "medium" | "low" | null;
  /** 用于对账展示的标签快照；null 表示任务里找不到标签字段。 */
  tagVector: Record<string, unknown> | null;
}

/** 一次循环实验的对账读数：计数、占比、标签与两相进度。 */
export interface LoopReconciliation {
  batchId: string;
  /** 计划条目数：取批次 params 里的配方数与实际片段数的较大值，缺的用 untracked 占位补齐。 */
  planned: number;
  succeeded: number;
  blocked: {
    total: number;
    byReason: Record<string, number>;
  };
  running: number;
  passedGate: number;
  lowConfidenceFeatureCards: number;
  /** 合成（synthesized）素材占已标注素材的比例，取值 0..1；没有样本时为 0。 */
  syntheticGameplayProofRatio: number;
  /** 批次声明的实验轴；null 表示没声明。 */
  variantAxis: string | null;
  /** 复现用的随机种子；null 表示批次没记录。 */
  seed: string | null;
  phaseProgress: LoopReconciliationPhaseProgress;
  items: LoopReconciliationItem[];
}

/** 相位名，取值与 `PROMO_BATCH_PHASE_STAGES` 的键一致。 */
export type LoopReconciliationPhase = keyof typeof PROMO_BATCH_PHASE_STAGES;
/** 阶段状态：`waiting` 是相 2 在屏障未开时的对外状态，和「还没开始」区分开。 */
export type LoopReconciliationPhaseState =
  | "pending"
  | "running"
  | "blocked"
  | "completed"
  | "waiting";

/** 单个相位的进度摘要，供进度条直接渲染。 */
export interface LoopReconciliationPhaseSummary {
  phase: LoopReconciliationPhase;
  /** 给 UI 的英文阶段名，不是 i18n key。 */
  label: string;
  stages: readonly string[];
  completed: number;
  total: number;
  blocked: number;
  /** 完成百分比，四舍五入的整数；total 为 0 时是 0。 */
  percent: number;
  state: LoopReconciliationPhaseState;
}

/** 两相摘要加屏障状态。 */
export interface LoopReconciliationPhaseProgress {
  phase1: LoopReconciliationPhaseSummary;
  phase2: LoopReconciliationPhaseSummary;
  /** 屏障：相 1 全完成前 locked，相 1 完成后 open，相 2 也全完成则 complete。 */
  barrier: "locked" | "open" | "complete";
}

type TaskRow = typeof tasks.$inferSelect;

interface LegacyBatchMember {
  clipId: string;
  scriptEpisodeId: string;
  episode: number;
  createdAt: number;
}

interface ClipAccumulator {
  clipId: string;
  scriptEpisodeId: string | null;
  episode: number | null;
  createdAt: number;
  taskByStage: Map<PromoBatchStage, TaskRow>;
}

/** 只把非数组对象当成记录；payload 来自 JSON 列，数组与 null 一律按「没有」处理。 */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** trim 后为空的字符串按「没有」处理，避免空白值被当成有效归属。 */
function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const result = value.trim();
  return result.length > 0 ? result : null;
}

/**
 * 从剧集的 `structured.clipBrief` 反推旧式批次成员。
 *
 * 判据是 `clipBrief.batchId` 与目标批次一致——E-05 之前的任务 payload 里没有 `batchId`，
 * 只能靠剧集上冻结的简短信息找回归属。片段 id 缺失时退回剧集 id。
 */
function legacyBatchMember(episode: typeof scriptEpisodes.$inferSelect, batchId: string) {
  const structured = record(episode.structured);
  const clipBrief = record(structured?.clipBrief);
  if (nonEmptyString(clipBrief?.batchId) !== batchId) return null;

  return {
    clipId: nonEmptyString(clipBrief?.id) ?? episode.id,
    scriptEpisodeId: episode.id,
    episode: episode.episode,
    createdAt: episode.createdAt,
  } satisfies LegacyBatchMember;
}

/** 解析任务所属的表格阶段；`recipe`、`delivery_gate` 这类不在六列里的阶段返回 null。 */
function taskStage(task: TaskRow): PromoBatchStage | null {
  const stage = nonEmptyString(record(task.payload)?.stage);
  return stage && PROMO_BATCH_STAGES.includes(stage as PromoBatchStage)
    ? (stage as PromoBatchStage)
    : null;
}

function taskBatchId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.batchId);
}

function taskClipId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.clipId);
}

function taskScriptEpisodeId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.scriptEpisodeId);
}

/**
 * 同一阶段多条任务行时的取舍：创建时间晚的胜出；同一毫秒创建的任务（批量入队很常见）用 id 兜底，
 * 保证两次读取结果一致。
 */
function isNewerTask(candidate: TaskRow, current: TaskRow): boolean {
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
  return candidate.id > current.id;
}

/** 任务状态投影：确定性失败显示 `blocked`，让用户看出重试也没用。 */
function stageState(task: TaskRow): string {
  return task.state === "failed" &&
    task.failureReason &&
    DETERMINISTIC_FAILURE.test(task.failureReason)
    ? "blocked"
    : task.state;
}

/** 没有任务行时的占位：显示为未开始，且没有可跳转的任务 id。 */
function emptyStage(): PromoBatchStageView {
  return {
    state: "pending",
    taskId: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 0,
    createdAt: null,
  };
}

/** 把片段每个阶段的最新任务投影成一行视图；阶段缺任务就填占位，保证六列齐全。 */
function stagesFor(clip: ClipAccumulator): Record<PromoBatchStage, PromoBatchStageView> {
  const stages = {} as Record<PromoBatchStage, PromoBatchStageView>;
  for (const stage of PROMO_BATCH_STAGES) {
    const task = clip.taskByStage.get(stage);
    stages[stage] = task
      ? {
          state: stageState(task),
          taskId: task.id,
          failureReason: task.failureReason,
          retryCount: task.retryCount,
          maxRetries: task.maxRetries,
          createdAt: task.createdAt,
        }
      : emptyStage();
  }
  return stages;
}

/**
 * 读取批次快照，并从当前行推导片段与阶段的矩阵。
 *
 * 只读：不缓存、不持久化推导结果，所以删掉某个任务行后，那一格下次读取就回到未开始。
 * 批次不存在或不属于该项目时返回 null（项目隔离）。
 * 归属判定以任务 payload 里显式的 `batchId` 为准；只有 E-05 之前没有该字段的行才靠剧集或片段的
 * 旧式成员关系归位。
 */
export function readPromoBatchView(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
): PromoBatchView | null {
  const batch = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!batch) return null;

  const episodes = db
    .select()
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const legacyMembers = episodes
    .map((episode) => legacyBatchMember(episode, batchId))
    .filter((member): member is LegacyBatchMember => member !== null);
  const legacyByClipId = new Map(legacyMembers.map((member) => [member.clipId, member]));
  const legacyByEpisodeId = new Map(
    legacyMembers.map((member) => [member.scriptEpisodeId, member]),
  );
  const episodeById = new Map(episodes.map((episode) => [episode.id, episode]));
  const clips = new Map<string, ClipAccumulator>();

  for (const member of legacyMembers) {
    clips.set(member.clipId, {
      clipId: member.clipId,
      scriptEpisodeId: member.scriptEpisodeId,
      episode: member.episode,
      createdAt: member.createdAt,
      taskByStage: new Map(),
    });
  }

  const projectTasks = db.select().from(tasks).where(eq(tasks.projectId, projectId)).all();
  for (const task of projectTasks) {
    const explicitBatchId = taskBatchId(task);
    const clipId = taskClipId(task);
    const scriptEpisodeId = taskScriptEpisodeId(task);
    const linkedEpisode = scriptEpisodeId ? episodeById.get(scriptEpisodeId) : undefined;
    const legacyMember =
      (scriptEpisodeId && legacyByEpisodeId.get(scriptEpisodeId)) ||
      (clipId && legacyByClipId.get(clipId)) ||
      null;

    // payload 里写了 batchId 就以此为准：属于别的批次就跳过，不再做旧式推断。
    // 没有 batchId 的行才看旧式成员关系（E-05 之前写入的任务）。
    if (explicitBatchId && explicitBatchId !== batchId) continue;
    if (!explicitBatchId && !legacyMember) continue;

    const resolvedClipId = clipId ?? legacyMember?.clipId;
    if (!resolvedClipId) continue;
    const stage = taskStage(task);
    if (!stage) continue;

    const clip =
      clips.get(resolvedClipId) ??
      (() => {
        const created: ClipAccumulator = {
          clipId: resolvedClipId,
          scriptEpisodeId: scriptEpisodeId ?? null,
          episode: legacyMember?.episode ?? linkedEpisode?.episode ?? null,
          createdAt: linkedEpisode?.createdAt ?? task.createdAt,
          taskByStage: new Map(),
        };
        clips.set(resolvedClipId, created);
        return created;
      })();
    if (!clip.scriptEpisodeId) {
      clip.scriptEpisodeId = scriptEpisodeId ?? legacyMember?.scriptEpisodeId ?? null;
    }
    if (!clip.episode && legacyMember) clip.episode = legacyMember.episode;
    if (!clip.episode && linkedEpisode) clip.episode = linkedEpisode.episode;
    const currentTask = clip.taskByStage.get(stage);
    if (!currentTask || isNewerTask(task, currentTask)) {
      clip.taskByStage.set(stage, task);
    }
  }

  const orderedClips = [...clips.values()].sort((left, right) => {
    if (left.episode !== null && right.episode !== null && left.episode !== right.episode) {
      return left.episode - right.episode;
    }
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.clipId.localeCompare(right.clipId);
  });

  const batchParams = record(batch.params) ?? {};
  const productionRunId =
    typeof batchParams.productionRunId === "string" && batchParams.productionRunId.trim().length > 0
      ? batchParams.productionRunId.trim()
      : null;

  return {
    batch,
    productionRunId,
    clips: orderedClips.map((clip) => ({
      clipId: clip.clipId,
      scriptEpisodeId: clip.scriptEpisodeId,
      stages: stagesFor(clip),
    })),
  };
}

/** 取第一个非数组对象；历史 payload 把同一含义放在不同字段名下，按顺序碰运气。 */
function firstRecord(...values: unknown[]): Record<string, unknown> | null {
  for (const value of values) {
    const candidate = record(value);
    if (candidate) return candidate;
  }
  return null;
}

/** payload 本身加上 `result`/`output`/`metadata`/`data` 四个可能嵌套结果的位置，供逐个探测。 */
function nestedPayloadRecords(payload: Record<string, unknown>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [payload];
  for (const key of ["result", "output", "metadata", "data"]) {
    const nested = record(payload[key]);
    if (nested) records.push(nested);
  }
  return records;
}

/** 阶段名：优先 `stage`，老任务没有 stage 时用 `target` 兜底。 */
function taskStageName(task: TaskRow): string | null {
  const payload = record(task.payload);
  return nonEmptyString(payload?.stage) ?? nonEmptyString(payload?.target);
}

/** 失败原因按「任务行 failureReason → payload.blockedReason → 取消」的顺序取第一个有值的。 */
function taskFailureReason(task: TaskRow): string | null {
  const payload = record(task.payload);
  return (
    nonEmptyString(task.failureReason) ??
    nonEmptyString(payload?.blockedReason) ??
    (task.state === "cancelled" ? "cancelled" : null)
  );
}

function isRunningTask(task: TaskRow): boolean {
  return task.state === "pending" || task.state === "running";
}

/** 成功判定接受三种写法：任务中心现在写 `succeeded`，`completed`/`done` 是文本状态列里的历史口径。 */
function isSuccessfulTask(task: TaskRow): boolean {
  return task.state === "succeeded" || task.state === "completed" || task.state === "done";
}

/**
 * 按 `phase:clipId:stage` 收集每个阶段最新的一行。
 *
 * 重试会新建任务行，所以必须按创建时间取最新，否则相进度会把已重试的阶段算成没完成。
 * 键里带 clipId，是为了让同一阶段的不同片段各算各的。
 */
function phaseLatestTasks(taskRows: readonly TaskRow[]): Map<string, TaskRow> {
  const latest = new Map<string, TaskRow>();
  for (const task of taskRows) {
    const payload = taskPayloadRecord(task);
    if (payload.pipeline !== "game_promo_clip") continue;
    const phase = payload.phase;
    const stage = payload.phaseStage ?? payload.stage;
    const clipId = typeof payload.clipId === "string" ? payload.clipId.trim() : "";
    if ((phase !== "phase1" && phase !== "phase2") || typeof stage !== "string" || !clipId) {
      continue;
    }
    const key = `${phase}:${clipId}:${stage}`;
    const current = latest.get(key);
    if (!current || isNewerTask(task, current)) latest.set(key, task);
  }
  return latest;
}

/**
 * 单个相位的完成度：分母是「片段数 × 该相阶段数」，有任务被卡住就整相位报 blocked。
 * 状态优先级 blocked → completed → running → pending，保证 UI 不会把有失败项的相位显示成进行中。
 */
function phaseSummary(
  phase: LoopReconciliationPhase,
  clipIds: readonly string[],
  latest: Map<string, TaskRow>,
): LoopReconciliationPhaseSummary {
  const stages = PROMO_BATCH_PHASE_STAGES[phase];
  const total = clipIds.length * stages.length;
  let completed = 0;
  let blocked = 0;
  for (const clipId of clipIds) {
    for (const stage of stages) {
      const task = latest.get(`${phase}:${clipId}:${stage}`);
      if (task && isSuccessfulTask(task)) completed += 1;
      if (
        task &&
        (task.state === "failed" || task.state === "blocked" || task.state === "cancelled")
      ) {
        blocked += 1;
      }
    }
  }
  const state: LoopReconciliationPhaseState =
    blocked > 0
      ? "blocked"
      : total > 0 && completed === total
        ? "completed"
        : completed > 0
          ? "running"
          : "pending";
  return {
    phase,
    label: phase === "phase1" ? "Phase 1: text / visual" : "Phase 2: video / composite",
    stages,
    completed,
    total,
    blocked,
    percent: total === 0 ? 0 : Math.round((completed / total) * 100),
    state,
  };
}

/**
 * 两相进度与屏障状态。
 *
 * 相 2 在屏障未开时对外报 `waiting`（而不是 `pending`）：差别在于「等相 1 结束」和「还没排到」，
 * UI 据此显示不同的提示。屏障由相 1 是否全完成决定，相 2 全完成则收口为 complete。
 */
function phaseProgress(
  taskRows: readonly TaskRow[],
  clipIds: readonly string[],
): LoopReconciliationPhaseProgress {
  const latest = phaseLatestTasks(taskRows);
  const phase1 = phaseSummary("phase1", clipIds, latest);
  const phase2Base = phaseSummary("phase2", clipIds, latest);
  const barrier =
    phase2Base.state === "completed"
      ? "complete"
      : phase1.state === "completed"
        ? "open"
        : "locked";
  return {
    phase1,
    phase2: { ...phase2Base, state: barrier === "locked" ? "waiting" : phase2Base.state },
    barrier,
  };
}

function isBlockingTask(task: TaskRow): boolean {
  return task.state === "failed" || task.state === "blocked" || taskFailureReason(task) !== null;
}

/**
 * 每个阶段的最新任务，键取阶段名；没有阶段名的任务用任务 id 当键，避免它们互相覆盖。
 * 这里不做相位区分，返回顺序取决于 Map 插入顺序。
 */
function newestTasksByStage(taskRows: readonly TaskRow[]): TaskRow[] {
  const latest = new Map<string, TaskRow>();
  for (const task of taskRows) {
    const stage = taskStageName(task) ?? task.id;
    const current = latest.get(stage);
    if (!current || isNewerTask(task, current)) latest.set(stage, task);
  }
  return [...latest.values()];
}

function taskPayloadRecord(task: TaskRow): Record<string, unknown> {
  return record(task.payload) ?? {};
}

/**
 * 从最新任务往前找标签快照：先认 `tags`/`creativeTags`/`attributionTags` 成对的标签对象，
 * 找不到再从 15 个直列字段里挑出有值的拼一个。返回 null 表示这批任务没有任何可展示的标签。
 */
function taskTagVector(taskRows: readonly TaskRow[]): Record<string, unknown> | null {
  for (const task of [...taskRows].sort((left, right) => (isNewerTask(right, left) ? 1 : -1))) {
    const payload = taskPayloadRecord(task);
    for (const candidate of nestedPayloadRecords(payload)) {
      const tags = firstRecord(candidate.tags, candidate.creativeTags, candidate.attributionTags);
      if (tags) return tags;
      const direct = [
        "purpose",
        "hookType",
        "hookVariantId",
        "narrativeStyleId",
        "sceneStyleId",
        "castRoles",
        "durationTier",
        "aspect",
        "gameplayProofKind",
        "gameplayProofProvenance",
        "ctaVariant",
        "audioTone",
        "engine",
        "seed",
      ].filter((key) => candidate[key] !== undefined);
      if (direct.length > 0) {
        return Object.fromEntries(direct.map((key) => [key, candidate[key]]));
      }
    }
  }
  return null;
}

/** 取特征卡置信度：兼容 `featureCard.confidence` 与平铺的 `featureCardConfidence`；null 表示没有这个信息。 */
function featureCardConfidence(taskRows: readonly TaskRow[]): "high" | "medium" | "low" | null {
  for (const task of taskRows) {
    const payload = taskPayloadRecord(task);
    for (const candidate of nestedPayloadRecords(payload)) {
      const featureCard = record(candidate.featureCard);
      const confidence =
        nonEmptyString(candidate.featureCardConfidence) ?? nonEmptyString(featureCard?.confidence);
      if (confidence === "low" || confidence === "medium" || confidence === "high") {
        return confidence;
      }
    }
  }
  return null;
}

/**
 * E-05：从任务行推导真实的质量证据状态（新式批次专用）。
 *
 * 没有质量任务算 pending，还在跑算 running，失败算 fail。有 checks 时任一 fail 即 fail，
 * 否则有 uncertain 即 uncertain，全通过才 pass。成功但没带 checks 的任务只能算 uncertain——
 * 没有证据不等于通过。
 */
function evidenceTaskStatus(taskRows: readonly TaskRow[]): EvidenceTaskStatus {
  const gateTasks = taskRows.filter((task) => {
    const stage = taskStageName(task);
    return (
      stage === "delivery_gate" ||
      stage === "delivery_gate_check" ||
      task.type === "delivery_gate_check"
    );
  });
  const latest = newestTasksByStage(gateTasks).at(-1);
  if (!latest) return "pending";
  if (latest.state === "running" || latest.state === "pending") return "running";
  if (latest.state === "failed" || latest.state === "cancelled") return "fail";
  const payload = taskPayloadRecord(latest);
  const checksArray: unknown[] = Array.isArray(payload.checks) ? payload.checks : [];
  if (checksArray.length > 0) {
    const uncertain = checksArray.some((check: unknown) => record(check)?.status === "uncertain");
    const failed = checksArray.some((check: unknown) => record(check)?.status === "fail");
    if (failed) return "fail";
    if (uncertain) return "uncertain";
    return "pass";
  }
  return "uncertain";
}

/** 交付门状态：没有质量任务算 pending，任务没成功算 failed；任务带的 gate 字段只要不是 pass 也算 failed。 */
function deliveryGateState(taskRows: readonly TaskRow[]): LoopReconciliationItem["deliveryGate"] {
  const gateTasks = taskRows.filter((task) => {
    const stage = taskStageName(task);
    return (
      stage === "delivery_gate" ||
      stage === "delivery_gate_check" ||
      task.type === "delivery_gate_check"
    );
  });
  const latest = newestTasksByStage(gateTasks).at(-1);
  if (!latest) return "pending";
  if (!isSuccessfulTask(latest)) return "failed";
  const payload = taskPayloadRecord(latest);
  const gate =
    nonEmptyString(payload.gate) ??
    nonEmptyString(payload.deliveryGate) ??
    nonEmptyString(record(payload.result)?.gate);
  return gate && gate !== "pass" ? "failed" : "pass";
}

/** 取批次参数：先看 params 顶层，再看 `recipe`/`loopRecipe` 里冻结的配方——历史批次把配方放在两个键下。 */
function loopParam(batch: typeof promoBatchRuns.$inferSelect, key: string): unknown {
  const params = record(batch.params) ?? {};
  const recipe = firstRecord(params.recipe, params.loopRecipe);
  return params[key] ?? recipe?.[key];
}

/**
 * 直接从冻结的批次行与现有任务行算对账读数。
 *
 * 不写库，也不为每个片段另存一份状态：重试或删除任务会在下次读取时自然反映出来。
 * 批次不存在或不属于该项目时返回 null。片段顺序按各自最早任务的创建时间；数量不足计划数时补
 * `untracked-N` 占位，让对账能显示缺口，而不是悄悄少算。质量证据只对新式批次（params 里带
 * `productionRunId`）计算，旧式批次该字段为 null。
 */
export function loopReconciliation(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
): LoopReconciliation | null {
  const batch = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!batch) return null;

  const batchParams = record(batch.params) ?? {};

  const taskRows = db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .all()
    .filter((task) => taskBatchId(task) === batchId && taskClipId(task) !== null);
  const tasksByClip = new Map<string, TaskRow[]>();
  for (const task of taskRows) {
    const clipId = taskClipId(task);
    if (!clipId) continue;
    const rows = tasksByClip.get(clipId) ?? [];
    rows.push(task);
    tasksByClip.set(clipId, rows);
  }

  const paramCount = loopParam(batch, "count");
  const requestedCount =
    typeof paramCount === "number" && Number.isInteger(paramCount) && paramCount > 0
      ? paramCount
      : 0;
  const clipIds = [...tasksByClip.keys()].sort((left, right) => {
    const leftCreatedAt = Math.min(...(tasksByClip.get(left) ?? []).map((task) => task.createdAt));
    const rightCreatedAt = Math.min(
      ...(tasksByClip.get(right) ?? []).map((task) => task.createdAt),
    );
    if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt - rightCreatedAt;
    return left.localeCompare(right);
  });
  const planned = Math.max(requestedCount, clipIds.length);
  for (let index = clipIds.length; index < planned; index += 1) {
    const untrackedId = `untracked-${index + 1}`;
    clipIds.push(untrackedId);
    tasksByClip.set(untrackedId, []);
  }

  const isNewStyle = typeof batchParams.productionRunId === "string";
  const items = clipIds.map((clipId): LoopReconciliationItem => {
    const rows = tasksByClip.get(clipId) ?? [];
    const latestTasks = newestTasksByStage(rows);
    const blockingTask = latestTasks.find(isBlockingTask);
    const running = latestTasks.some(isRunningTask) || latestTasks.length === 0;
    const state: LoopReconciliationState = blockingTask
      ? "blocked"
      : running
        ? "running"
        : "succeeded";
    return {
      clipId,
      state,
      blockedReason: blockingTask ? taskFailureReason(blockingTask) : null,
      deliveryGate: deliveryGateState(rows),
      evidenceStatus: isNewStyle ? evidenceTaskStatus(rows) : null,
      featureCardConfidence: featureCardConfidence(rows),
      tagVector: taskTagVector(rows),
    };
  });

  const blockedByReason: Record<string, number> = {};
  for (const item of items) {
    if (item.state !== "blocked") continue;
    const reason = item.blockedReason ?? "unknown";
    blockedByReason[reason] = (blockedByReason[reason] ?? 0) + 1;
  }
  const blocked = items.filter((item) => item.state === "blocked").length;
  const succeeded = items.filter((item) => item.state === "succeeded").length;
  const running = items.filter((item) => item.state === "running").length;
  const proofItems = items.filter((item) => {
    const provenance = item.tagVector?.gameplayProofProvenance;
    return provenance === "imported" || provenance === "synthesized";
  });
  const syntheticProofs = proofItems.filter(
    (item) => item.tagVector?.gameplayProofProvenance === "synthesized",
  ).length;

  const variantAxis = loopParam(batch, "variantAxis");
  const casting = firstRecord(loopParam(batch, "casting"));
  const rawSeed = loopParam(batch, "seed") ?? casting?.seed;

  return {
    batchId,
    planned,
    succeeded,
    blocked: { total: blocked, byReason: blockedByReason },
    running,
    passedGate: items.filter((item) => item.deliveryGate === "pass").length,
    lowConfidenceFeatureCards: items.filter((item) => item.featureCardConfidence === "low").length,
    syntheticGameplayProofRatio: proofItems.length === 0 ? 0 : syntheticProofs / proofItems.length,
    variantAxis: typeof variantAxis === "string" ? variantAxis : null,
    seed: typeof rawSeed === "string" ? rawSeed : null,
    phaseProgress: phaseProgress(taskRows, clipIds),
    items,
  };
}
