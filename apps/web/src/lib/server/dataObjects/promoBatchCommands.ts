/**
 * 宣发批次的命令口：建批、请求停止、按阶段续跑、写终态，以及手工效果录入与聚合。
 *
 * 数据通道：`batches` 路由 / 页面 → 本模块 → `promoBatchRuns`；任务由 `TaskCenter` 建、停、复用；
 * 效果标签与聚合写进 `creativeMemory`（`kind` 为 `promo_outcome` / `promo_outcome_aggregate`）。
 * 边界：本模块只写批次行与效果记忆，不改任务行也不碰媒体文件。批次处在哪一阶段以任务行的
 * `payload` 为事实来源，批次行只持有不可变的 `params` 快照与状态。
 * 幂等：`stopBatch` / `resumeBatch` / `finalizePromoBatchRun` 对「已经是目标状态」的调用返回
 * `reused` 而不写库；效果录入按 `creativeId` 判重，同一创意重复提交直接回既有聚合。
 * 并发：批次行没有版本号，靠「先读再按状态早返回」防止重复建任务；`resumeBatch` 只在被停止过
 * 的批次上续跑，重复调用会命中 `reused`。
 * 隔离：所有批次查询都带 `context.projectId`，其他项目的批次一律按不存在处理。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `promoBatchRuns` 的写 owner 之一，注释里不得出现调用形态的表写入。
 */

import { type MarkArtLandDb, creativeMemory, promoBatchRuns } from "@markartland/db";
import {
  type CreativeTags,
  CreativeTagsSchema,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import { admitEpisodeContinuity } from "../continuityAdmission";
import {
  PROMO_BATCH_PHASE_STAGES,
  PROMO_CLIP_STAGES,
  type PromoBatchPhase,
  type PromoBatchStage,
  type PromoClipStage,
} from "../promoClipPipeline";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { createCreativeMemory } from "./narrativeCommands";

/** 批次的两种终态：全成功与「跑完但有失败片段」；两者都不再续跑。 */
export type PromoBatchTerminalState = "completed" | "completed_with_failures";

/** 手工效果指标键，也决定聚合结果里各指标的顺序。缺样本的指标记 null，不按 0 参与平均。 */
export const PROMO_OUTCOME_METRICS = [
  "retention3s",
  "completionRate",
  "ctr",
  "ipm",
  "roas",
] as const;

/** 单个效果指标名；比例与金额均为平台侧口径，本模块不做换算。 */
export type PromoOutcomeMetric = (typeof PROMO_OUTCOME_METRICS)[number];
/** 创意标签键（`CreativeTags` 的键）；真正参与聚合的只有下面 `CREATIVE_TAG_KEYS` 白名单。 */
export type PromoOutcomeTag = keyof CreativeTags;
type PromoOutcomeMetricValues = Record<PromoOutcomeMetric, number | null>;
type PromoOutcomeMetricSamples = Record<PromoOutcomeMetric, number>;

/** 聚合用的标签白名单与顺序；与 `CreativeTags` 新增字段时同步，否则新标签不参与反馈。 */
const CREATIVE_TAG_KEYS = [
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
] as const satisfies readonly PromoOutcomeTag[];

export interface PromoOutcomeInput {
  /** 可选关联批次；给了就必须属于本项目，空串按无效拒绝。 */
  batchId?: string;
  /** 创意标识，也是去重键：同一项目同一 `creativeId` 只保留一条记录。 */
  creativeId: string;
  /** 创意标签；由 `CreativeTagsSchema` 校验，聚合按 `CREATIVE_TAG_KEYS` 分组。 */
  tags: CreativeTags;
  /** 平台回传指标；null 与缺省同义 —— 该指标没有样本。 */
  metrics?: Partial<Record<PromoOutcomeMetric, number | null>>;
}

export interface PromoOutcomeRecord {
  /** 记忆行内容格式版本，写死 1；解析时对不上就丢弃该行。 */
  version: 1;
  /** 记录来源；当前只有手工录入。 */
  kind: "manual";
  id: string;
  /** 录入时关联的批次；null 表示没关联。 */
  batchId: string | null;
  creativeId: string;
  tags: CreativeTags;
  metrics: PromoOutcomeMetricValues;
  /** 录入时间，毫秒时间戳。 */
  recordedAt: number;
}

export interface PromoOutcomeGroup {
  /** 该标签的一个取值；多值标签会展开成多个组。 */
  value: string;
  /** 落进本组的记录数；同一记录的多值标签在各个组里各计一次。 */
  sampleCount: number;
  /** 每个指标各自的非空样本数，即平均值的分母。 */
  metricSamples: PromoOutcomeMetricSamples;
  /** 无样本的指标为 null。 */
  averages: PromoOutcomeMetricValues;
  /** 加权选角用的单指标权重；按 `roas → ipm → ctr → completionRate → retention3s` 取第一个有值的，全空为 null。 */
  weight: number | null;
}

export type PromoOutcomeAggregates = Record<PromoOutcomeTag, PromoOutcomeGroup[]>;
export type PromoOutcomeWeights = Record<PromoOutcomeTag, Record<string, number>>;

export interface PromoOutcomeSummary {
  record: PromoOutcomeRecord;
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
  /** 聚合记忆行 id；null 表示本次只是回读了既有记录，没有新写聚合。 */
  memoryId: string | null;
}

interface PromoOutcomeAggregateMemory {
  version: 1;
  kind: "promo_outcome_aggregate";
  source: "manual";
  /** 参与本次聚合的记录总数，便于判断聚合是否过期。 */
  recordCount: number;
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
}

/** 记忆表里区分两种行的 `kind` 值：单条录入记录与整批聚合。 */
const PROMO_OUTCOME_RECORD_KIND = "promo_outcome";
const PROMO_OUTCOME_AGGREGATE_KIND = "promo_outcome_aggregate";

/** 批次 `params` 快照；键由各阶段自己约定，本模块只做整体拷贝与补写流水线字段。 */
type PromoBatchParams = Record<string, unknown>;
/** 只依赖任务中心的这三个方法，测试可以注入替身。 */
type PromoBatchTaskCenter = Pick<TaskCenter, "list" | "cancel" | "createOrReuseActive">;
type PromoBatchTask = ReturnType<PromoBatchTaskCenter["list"]>[number];
/** 可排任务的阶段：入口与两个终态不是任务。 */
type PromoBatchWorkStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;
type PromoBatchPhaseStage = PromoBatchStage;

/** 由 `PROMO_CLIP_STAGES` 派生，顺序即推进顺序；续跑按这个顺序找第一个未成功的阶段。 */
const PROMO_BATCH_WORK_STAGES = PROMO_CLIP_STAGES.filter(
  (stage): stage is PromoBatchWorkStage => !["briefed", "done", "blocked"].includes(stage),
);

/** 归一化项目 id：空白串等于没有项目，返回 null 交给调用方转 `invalid_input`。 */
function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

/**
 * 批次 `params` 的深拷贝快照。建批后调用方仍可能改自己传进来的对象，落库前先切断引用，
 * 否则已冻结的批次会跟着变。
 */
function snapshotParams(params: PromoBatchParams): PromoBatchParams {
  return JSON.parse(JSON.stringify(params)) as PromoBatchParams;
}

/** 任务的 `payload` 列没有形状保证，统一按对象处理，非对象视为空。 */
function taskPayload(task: PromoBatchTask): Record<string, unknown> {
  return task.payload && typeof task.payload === "object"
    ? (task.payload as Record<string, unknown>)
    : {};
}

/** 任务属于哪个批次；取不到非空串就是没有归属（这类任务不进任何一种批次续跑）。 */
function taskBatchId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).batchId;
  return typeof value === "string" && value.trim() ? value : null;
}

/** 任务属于哪个片段；与 `batchId` 一起构成批次内的编排坐标。 */
function taskClipId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).clipId;
  return typeof value === "string" && value.trim() ? value : null;
}

/** 单相批次的阶段；不属于可排阶段的值一律当没有，避免把脏 payload 当编排依据。 */
function taskStage(task: PromoBatchTask): PromoBatchWorkStage | null {
  const value = taskPayload(task).stage;
  return typeof value === "string" && PROMO_BATCH_WORK_STAGES.includes(value as PromoBatchWorkStage)
    ? (value as PromoBatchWorkStage)
    : null;
}

/** 两相批次的相；旧单相任务没有这个字段，返回 null。 */
function taskPhase(task: PromoBatchTask): PromoBatchPhase | null {
  const value = taskPayload(task).phase;
  return value === "phase1" || value === "phase2" ? value : null;
}

/** 两相批次的阶段；阶段名必须属于该相自己的阶段表（两相共用 `stage` 字段）。 */
function taskPhaseStage(task: PromoBatchTask): PromoBatchPhaseStage | null {
  const phase = taskPhase(task);
  const value = taskPayload(task).stage;
  if (!phase || typeof value !== "string") return null;
  return (PROMO_BATCH_PHASE_STAGES[phase] as readonly string[]).includes(value)
    ? (value as PromoBatchPhaseStage)
    : null;
}

/** 取某个批次的任务行。`TaskCenter.list` 只按项目查，批次过滤在这里做。 */
function batchTasks(
  taskCenter: PromoBatchTaskCenter,
  projectId: string,
  batchId: string,
): PromoBatchTask[] {
  return taskCenter.list(projectId).filter((task) => taskBatchId(task) === batchId);
}

/**
 * 挑出续跑时要重排的任务模板：每个片段最多一个，用被停止请求取消的那一行做模板，
 * 交给 `createOrReuseActive` 复用或重建。
 *
 * 只挑 `cancelled` 的行：`pending` / `running` 说明这一步还在跑，重排会撞上同一媒体目标；
 * `succeeded` 的步骤不该重跑。有 `phase` 字段的任务走两相路径，其余走旧单相路径。
 */
function resumeTemplates(tasks: readonly PromoBatchTask[]): PromoBatchTask[] {
  const byClip = new Map<string, PromoBatchTask[]>();
  for (const task of tasks) {
    const clipId = taskClipId(task);
    if (!clipId || (!taskStage(task) && !taskPhaseStage(task))) continue;
    const clipTasks = byClip.get(clipId) ?? [];
    clipTasks.push(task);
    byClip.set(clipId, clipTasks);
  }

  const templates: PromoBatchTask[] = [];
  for (const clipTasks of byClip.values()) {
    const phaseTasks = clipTasks.filter(
      (task) => taskPhase(task) !== null && taskPhaseStage(task) !== null,
    );
    if (phaseTasks.length > 0) {
      const phase1 = resumePhaseTemplate(phaseTasks, "phase1");
      if (phase1.template) {
        templates.push(phase1.template);
        continue;
      }
      // phase1 还有没成功的阶段却不给模板，说明它在跑或没有可复用的取消行，整条片段跳过。
      if (!phase1.complete) continue;

      const phase2 = resumePhaseTemplate(phaseTasks, "phase2");
      if (phase2.template) templates.push(phase2.template);
      continue;
    }

    const completedStages = new Set(
      clipTasks
        .filter((task) => task.state === "succeeded")
        .map((task) => taskStage(task))
        .filter((stage): stage is PromoBatchWorkStage => stage !== null),
    );
    const currentStage = PROMO_BATCH_WORK_STAGES.find((stage) => !completedStages.has(stage));
    if (!currentStage) continue;

    const currentStageTasks = clipTasks.filter((task) => taskStage(task) === currentStage);
    if (currentStageTasks.some((task) => task.state === "pending" || task.state === "running")) {
      continue;
    }
    // 同一阶段可能留下多条被取消的行，取 createdAt 最新的一条做模板。
    const template = currentStageTasks
      .filter((task) => task.state === "cancelled")
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    if (template) templates.push(template);
  }
  return templates;
}

/**
 * 两相路径的单相版本：判断某一相是否已全部成功，并给出该相当前阶段的续跑模板。
 * `complete: true` 表示这一相没有未完成阶段，可以去看下一个相。
 */
function resumePhaseTemplate(
  tasks: readonly PromoBatchTask[],
  phase: PromoBatchPhase,
): { complete: boolean; template?: PromoBatchTask } {
  const phaseTasks = tasks.filter(
    (task) => taskPhase(task) === phase && taskPhaseStage(task) !== null,
  );
  if (phaseTasks.length === 0) return { complete: false };

  const completedStages = new Set(
    phaseTasks
      .filter((task) => task.state === "succeeded")
      .map((task) => taskPhaseStage(task))
      .filter((stage): stage is PromoBatchPhaseStage => stage !== null),
  );
  const currentStage = PROMO_BATCH_PHASE_STAGES[phase].find((stage) => !completedStages.has(stage));
  if (!currentStage) return { complete: true };

  const currentStageTasks = phaseTasks.filter((task) => taskPhaseStage(task) === currentStage);
  if (currentStageTasks.some((task) => task.state === "pending" || task.state === "running")) {
    return { complete: false };
  }
  const template = currentStageTasks
    .filter((task) => task.state === "cancelled")
    .sort((left, right) => right.createdAt - left.createdAt)[0];
  return { complete: false, ...(template ? { template } : {}) };
}

/**
 * 用模板行重建建任务入参：保留 `payload`（批次、片段、阶段等编排字段）与任务类型、模型、
 * 关联对象、重试上限；不带 id 与状态，判重交给 `createOrReuseActive`。
 */
function taskCreationInput(
  task: PromoBatchTask,
): Parameters<PromoBatchTaskCenter["createOrReuseActive"]>[0] {
  return {
    projectId: task.projectId,
    type: task.type as Parameters<PromoBatchTaskCenter["createOrReuseActive"]>[0]["type"],
    relatedObject: task.relatedObject,
    model: task.model,
    description: task.description,
    // 恢复时保留历史的批次关联。新建片段走 createPromoClipTask，那里才第一次确定任务身份，
    // 不带 batchId；这条路径只重建已取消的既有行。
    payload: task.payload,
    maxRetries: task.maxRetries,
  };
}

export interface PromoBatchContinuityAdmissionItem {
  episodeId: string;
  /** 该集是否已满足连续性准入。 */
  ready: boolean;
  /** 未通过时的稳定错误码；通过为 null。 */
  code: string | null;
  /** 原始准入结果，路由直接回传给前端做逐集提示。 */
  admission: ReturnType<typeof admitEpisodeContinuity>;
}

export interface PromoBatchContinuityAdmission {
  /** 所有集都通过才为 true；只要有一集不通过就整批拒绝。 */
  ready: boolean;
  /** 逐集证据，顺序与入参去重后的顺序一致。 */
  items: PromoBatchContinuityAdmissionItem[];
}

/** 只认 `params.episodeIds` 里的非空字符串，去重并 trim；其他形状一律当没给。 */
function episodeIdsFromParams(params: PromoBatchParams): string[] {
  const value = params.episodeIds;
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.flatMap((episodeId) =>
        typeof episodeId === "string" && episodeId.trim() ? [episodeId.trim()] : [],
      ),
    ),
  ];
}

/** 续跑前要重新过准入，剧集 id 从任务 payload 里取，而不是批次 `params`。 */
function taskEpisodeId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).scriptEpisodeId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 批次版的连续性准入：逐个剧集调用唯一 owner，某一集被拒也把剩下的算完，
 * 调用方拿到的是逐集证据，而不是只看第一处失败。
 */
export function admitPromoBatchContinuity(
  db: MarkArtLandDb,
  projectId: string,
  episodeIds: readonly string[],
  confirmed = false,
): PromoBatchContinuityAdmission {
  const items = [...new Set(episodeIds.map((episodeId) => episodeId.trim()).filter(Boolean))].map(
    (episodeId): PromoBatchContinuityAdmissionItem => {
      const admission = admitEpisodeContinuity(db, { projectId, episodeId, confirmed });
      const ready = admission.ok && admission.value.decision === "ready";
      const code = admission.ok
        ? ready
          ? null
          : (admission.value.errorCode ?? "continuity_unavailable")
        : admission.code;
      return { episodeId, ready, code, admission };
    },
  );
  return { ready: items.every((item) => item.ready), items };
}

/** 把逐集准入压成一个失败结果：取第一个未通过项的错误码，全部证据留在 `details.admissions`。 */
function continuityFailure(admission: PromoBatchContinuityAdmission): DomainResult<never> {
  const firstDenied = admission.items.find((item) => !item.ready);
  return domainFailure("operation_failed", firstDenied?.code ?? "continuity_unavailable", {
    details: { admissions: admission.items },
  });
}

/** 全指标为 null 的初值；null 表示该指标没有样本，聚合时不算 0。 */
function emptyMetricValues(): PromoOutcomeMetricValues {
  return Object.fromEntries(
    PROMO_OUTCOME_METRICS.map((metric) => [metric, null]),
  ) as PromoOutcomeMetricValues;
}

/** 全指标样本数为 0 的初值，作为平均值的分母。 */
function emptyMetricSamples(): PromoOutcomeMetricSamples {
  return Object.fromEntries(
    PROMO_OUTCOME_METRICS.map((metric) => [metric, 0]),
  ) as PromoOutcomeMetricSamples;
}

/** 指标归一化：缺省与显式 null 都留 null；负数与非有限数拒绝（返回 message 而不是 code）。 */
function normalizeMetrics(
  metrics: PromoOutcomeInput["metrics"],
): { ok: true; value: PromoOutcomeMetricValues } | { ok: false; message: string } {
  const normalized = emptyMetricValues();
  for (const metric of PROMO_OUTCOME_METRICS) {
    const value = metrics?.[metric];
    if (value === undefined || value === null) continue;
    if (!Number.isFinite(value) || value < 0) {
      return {
        ok: false,
        message: `${metric} must be a finite non-negative number or null`,
      };
    }
    normalized[metric] = value;
  }
  return { ok: true, value: normalized };
}

/** 有的标签是多值（如 `castRoles`），统一展开成字符串数组再分组。 */
function tagValues(value: CreativeTags[PromoOutcomeTag]): string[] {
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

/**
 * 加权选角的权重：只取最靠前的一个有值指标（roas → ipm → ctr → completionRate → retention3s），
 * 不做多指标合成，避免把金额和比例混在一个权重里。
 */
function feedbackWeight(averages: PromoOutcomeMetricValues): number | null {
  for (const metric of ["roas", "ipm", "ctr", "completionRate", "retention3s"] as const) {
    const value = averages[metric];
    if (value !== null) return value;
  }
  return null;
}

/** 组排序：有权重在前（降序）、再按样本数降序、最后按取值字典序，保证结果可复现。 */
function compareGroups(left: PromoOutcomeGroup, right: PromoOutcomeGroup): number {
  const leftWeight = left.weight ?? Number.NEGATIVE_INFINITY;
  const rightWeight = right.weight ?? Number.NEGATIVE_INFINITY;
  if (leftWeight !== rightWeight) return rightWeight - leftWeight;
  if (left.sampleCount !== right.sampleCount) return right.sampleCount - left.sampleCount;
  return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
}

/** 每次全量重算所有记录，不做增量累加，避免删改记录后聚合漂移。 */
function aggregateOutcomes(records: readonly PromoOutcomeRecord[]): {
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
} {
  type Accumulator = {
    value: string;
    sampleCount: number;
    sums: Record<PromoOutcomeMetric, number>;
    metricSamples: PromoOutcomeMetricSamples;
  };

  const accumulators = Object.fromEntries(
    CREATIVE_TAG_KEYS.map((key) => [key, new Map<string, Accumulator>()]),
  ) as Record<PromoOutcomeTag, Map<string, Accumulator>>;

  for (const record of records) {
    for (const key of CREATIVE_TAG_KEYS) {
      for (const value of tagValues(record.tags[key])) {
        const groups = accumulators[key];
        const current = groups.get(value) ?? {
          value,
          sampleCount: 0,
          sums: Object.fromEntries(PROMO_OUTCOME_METRICS.map((metric) => [metric, 0])) as Record<
            PromoOutcomeMetric,
            number
          >,
          metricSamples: emptyMetricSamples(),
        };
        current.sampleCount += 1;
        for (const metric of PROMO_OUTCOME_METRICS) {
          const metricValue = record.metrics[metric];
          if (metricValue === null) continue;
          current.sums[metric] += metricValue;
          // 每个指标各自记分母：某条记录只填了部分指标时，不能让空值拉低其他指标的平均。
          current.metricSamples[metric] += 1;
        }
        groups.set(value, current);
      }
    }
  }

  const aggregates = {} as PromoOutcomeAggregates;
  const weightsByTag = {} as PromoOutcomeWeights;
  for (const key of CREATIVE_TAG_KEYS) {
    const groups: PromoOutcomeGroup[] = [];
    const weights: Record<string, number> = {};
    for (const accumulator of accumulators[key].values()) {
      const averages = emptyMetricValues();
      for (const metric of PROMO_OUTCOME_METRICS) {
        const samples = accumulator.metricSamples[metric];
        averages[metric] = samples > 0 ? accumulator.sums[metric] / samples : null;
      }
      const weight = feedbackWeight(averages);
      groups.push({
        value: accumulator.value,
        sampleCount: accumulator.sampleCount,
        metricSamples: accumulator.metricSamples,
        averages,
        weight,
      });
      if (weight !== null) weights[accumulator.value] = weight;
    }
    groups.sort(compareGroups);
    aggregates[key] = groups;
    weightsByTag[key] = weights;
  }

  return { aggregates, weightsByTag };
}

/**
 * 解析一条 `promo_outcome` 记忆行。记忆内容可能来自旧版本或被手改，所以这里按「不可信输入」
 * 处理：任何一步校验不过都返回 null，调用方跳过该行而不是让整次读取失败。
 */
function parseOutcomeRecord(content: string): PromoOutcomeRecord | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Partial<PromoOutcomeRecord>;
    if (
      record.version !== 1 ||
      record.kind !== "manual" ||
      typeof record.id !== "string" ||
      typeof record.creativeId !== "string" ||
      typeof record.recordedAt !== "number"
    ) {
      return null;
    }
    const tags = CreativeTagsSchema.safeParse(record.tags);
    if (!tags.success) return null;
    const metrics = normalizeMetrics(record.metrics);
    if (!metrics.ok) return null;
    return {
      version: 1,
      kind: "manual",
      id: record.id,
      batchId: typeof record.batchId === "string" ? record.batchId : null,
      creativeId: record.creativeId,
      tags: tags.data,
      metrics: metrics.value,
      recordedAt: record.recordedAt,
    };
  } catch {
    return null;
  }
}

/** 本项目全部效果记录；先按 `kind` 过滤再逐行解析，解析失败的行静默跳过。 */
function storedOutcomeRecords(db: MarkArtLandDb, projectId: string): PromoOutcomeRecord[] {
  return db
    .select({ kind: creativeMemory.kind, content: creativeMemory.content })
    .from(creativeMemory)
    .where(eq(creativeMemory.projectId, projectId))
    .all()
    .filter((row) => row.kind === PROMO_OUTCOME_RECORD_KIND)
    .flatMap((row) => {
      const parsed = parseOutcomeRecord(row.content);
      return parsed ? [parsed] : [];
    });
}

/** 用「本次记录 + 既有记录」重算聚合，再和单条记录一起返回。 */
function summaryFor(
  records: readonly PromoOutcomeRecord[],
  record: PromoOutcomeRecord,
  memoryId: string | null,
): PromoOutcomeSummary {
  const { aggregates, weightsByTag } = aggregateOutcomes(records);
  return { record, aggregates, weightsByTag, memoryId };
}

/** 审计事件统一出口：`state_write` 默认记在 `promo_batch_runs` 聚合上，效果记忆传 `creative_memory`。 */
function traceWrite(
  context: OperationContext,
  action: string,
  batchId: string,
  state: string,
  aggregate = "promo_batch_runs",
): void {
  auditOwner.event("state_write", {
    aggregate,
    action,
    batchId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
    state,
  });
}

/** 批次行是不是 E-05 新流水线批次：`params.productionRunId` 非空才算。 */
export function isProductionRunBatch(batch: typeof promoBatchRuns.$inferSelect): boolean {
  const params = (batch.params ?? {}) as Record<string, unknown>;
  return typeof params.productionRunId === "string" && params.productionRunId.trim().length > 0;
}

/** E-05 之前的批次（含只带 `pipelineVersion` 的半成品），保持历史行为。 */
export function isLegacyBatch(batch: typeof promoBatchRuns.$inferSelect): boolean {
  return !isProductionRunBatch(batch);
}

/**
 * 新建一条 `pending` 批次行。
 *
 * 幂等：`input.id` 就是判重键，同一 id 已存在返回 `already_exists`，不会静默复用。
 * 前置：给了 `pipelineVersion` 就必须同时给 `productionRunId`（E-05 新流水线批次），
 * 否则 `invalid_input`；`params.episodeIds` 里的每个剧集都要通过连续性准入，
 * 只要有一集不通过就整批拒绝、不落库，逐集证据放在 `details.admissions`。
 * 副作用：`params` 先深拷贝快照，再把 `pipelineVersion` / `productionRunId` 写进快照；
 * 成功后记一条 `state_write` 审计并返回 `promo_batches` 的项目变更。
 */
export function createPromoBatchRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    id?: string;
    name?: string;
    params: PromoBatchParams;
    confirmed?: boolean;
    pipelineVersion?: string | null;
    productionRunId?: string | null;
  },
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  // E-05：新模式批次必须绑定一条 production run。
  const pipelineVersion = input.pipelineVersion?.trim() || null;
  const productionRunId = input.productionRunId?.trim() || null;
  if (pipelineVersion && !productionRunId) {
    return domainFailure("invalid_input", "production batches must specify a productionRunId");
  }

  const continuity = admitPromoBatchContinuity(
    db,
    projectId,
    episodeIdsFromParams(input.params),
    input.confirmed === true,
  );
  if (!continuity.ready) return continuityFailure(continuity);
  const id = input.id ?? newId("batch");
  if (
    db.select({ id: promoBatchRuns.id }).from(promoBatchRuns).where(eq(promoBatchRuns.id, id)).get()
  ) {
    return domainFailure("already_exists", "Promo batch already exists");
  }
  const timestamp = now();
  const params: Record<string, unknown> = {
    ...snapshotParams(input.params),
  };
  if (pipelineVersion) params.pipelineVersion = pipelineVersion;
  if (productionRunId) params.productionRunId = productionRunId;

  const row = {
    id,
    projectId,
    name: input.name ?? "",
    params,
    state: "pending",
    stopRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof promoBatchRuns.$inferInsert;
  db.insert(promoBatchRuns).values(row).run();
  traceWrite(context, "create", id, row.state);
  return domainSuccess(row, [projectChange("promo_batches", { projectId, objectId: id })]);
}

/**
 * 手工录入一条创意效果，并重算整批聚合。
 *
 * 幂等：去重键是 `(projectId, creativeId)`，同一创意已经有记录时直接返回既有记录与当前聚合
 * （`reused`），不再写记忆行 —— 重复提交同一个表单不会把样本数刷大。
 * 前置：`batchId` 可省，给了就必须属于本项目；`tags` 走 `CreativeTagsSchema`；`metrics` 只接受
 * 非负有限数或 null，null 表示该指标没有样本。
 * 副作用：写两条 `creative_memory` 行 —— 单条记录与整批聚合（全量重算）。两次写入不是一个
 * 事务，聚合写失败会留下没有聚合的记录，下次录入会重算覆盖。
 */
export function recordOutcome(
  db: MarkArtLandDb,
  context: OperationContext,
  input: PromoOutcomeInput,
): DomainResult<PromoOutcomeSummary> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  const creativeId = input.creativeId.trim();
  if (!creativeId) return domainFailure("invalid_input", "creativeId is required");

  const batchId = input.batchId?.trim() || null;
  if (input.batchId !== undefined && !batchId) {
    return domainFailure("invalid_input", "batchId must not be blank");
  }
  if (batchId) {
    const batch = db
      .select({ id: promoBatchRuns.id })
      .from(promoBatchRuns)
      .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
      .get();
    if (!batch) return domainFailure("invalid_relation", "Promo batch does not belong to project");
  }

  const tags = CreativeTagsSchema.safeParse(input.tags);
  if (!tags.success) {
    return domainFailure("invalid_input", "creative tags are invalid", {
      details: tags.error.issues,
    });
  }
  const metrics = normalizeMetrics(input.metrics);
  if (!metrics.ok) return domainFailure("invalid_input", metrics.message);

  const records = storedOutcomeRecords(db, projectId);
  const existing = records.find((record) => record.creativeId === creativeId);
  if (existing) {
    const aggregateMemory = db
      .select({ id: creativeMemory.id })
      .from(creativeMemory)
      .where(
        and(
          eq(creativeMemory.projectId, projectId),
          eq(creativeMemory.kind, PROMO_OUTCOME_AGGREGATE_KIND),
        ),
      )
      .all()
      .at(-1);
    return domainSuccess(summaryFor(records, existing, aggregateMemory?.id ?? null), [], {
      reused: true,
    });
  }

  const record: PromoOutcomeRecord = {
    version: 1,
    kind: "manual",
    id: newId("outcome"),
    batchId,
    creativeId,
    tags: tags.data,
    metrics: metrics.value,
    recordedAt: now(),
  };
  const nextRecords = [...records, record];
  const { aggregates, weightsByTag } = aggregateOutcomes(nextRecords);

  const recordMemory = createCreativeMemory(db, context, {
    kind: PROMO_OUTCOME_RECORD_KIND,
    title: `Promo outcome ${creativeId}`,
    content: JSON.stringify(record),
  });
  if (!recordMemory.ok) return recordMemory;

  const aggregate: PromoOutcomeAggregateMemory = {
    version: 1,
    kind: "promo_outcome_aggregate",
    source: "manual",
    recordCount: nextRecords.length,
    aggregates,
    weightsByTag,
  };
  const aggregateMemory = createCreativeMemory(db, context, {
    kind: PROMO_OUTCOME_AGGREGATE_KIND,
    title: "Promo outcome aggregates",
    content: JSON.stringify(aggregate),
  });
  if (!aggregateMemory.ok) return aggregateMemory;

  traceWrite(context, "record_outcome", batchId ?? creativeId, "recorded", "creative_memory");
  return domainSuccess({ record, aggregates, weightsByTag, memoryId: aggregateMemory.value.id }, [
    ...recordMemory.changes,
    ...aggregateMemory.changes,
  ]);
}

/**
 * 请求停止一个批次：先置 `stopRequested` 与 `state = "stopping"`，再取消该批次所有
 * `pending` / `running` 任务（按 `payload.batchId` 匹配）。
 *
 * 幂等：已经是终态、或已经请求过停止，都直接返回 `reused`，不改行也不再取消任务。
 * 前置：批次必须属于 `context.projectId`，否则 `not_found`。
 * `taskCenter` 可省（只翻批次行，不碰任务），路由会传。
 */
export function stopBatch(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  taskCenter?: PromoBatchTaskCenter,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainSuccess(current, [], { reused: true });
  }
  if (current.stopRequested) return domainSuccess(current, [], { reused: true });
  db.update(promoBatchRuns)
    .set({ stopRequested: true, state: "stopping", updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  if (taskCenter) {
    for (const task of taskCenter.list(projectId, ["pending", "running"])) {
      if (taskBatchId(task) === batchId) taskCenter.cancel(task.id);
    }
  }
  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value)
    return domainFailure("operation_failed", "Promo batch disappeared after stop request");
  traceWrite(context, "request_stop", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}

/** 向后兼容入口：只持有数据库、没有任务中心的调用方走这条，等价于不带任务中心地请求停止。 */
export function requestPromoBatchStop(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  return stopBatch(db, context, batchId);
}

/**
 * 续跑一个被停止过的批次：挑出每个片段当前该做的那一步，重新过连续性准入后重排任务。
 *
 * 幂等：只有 `stopRequested` 或 `state === "stopping"` 的批次会被续跑，其他状态（含终态）
 * 直接返回 `reused`；任务本身再由 `createOrReuseActive` 判重，所以重复调用不会多排任务。
 * 顺序：先算出续跑模板并把这些片段涉及的剧集连同 `params.episodeIds` 一起重新过准入；
 * 不通过就保持 `stopping` 不动（不落任何状态变更），调用方拿到的仍是「已请求停止」的批次。
 * 每排一个任务前再单独过一次该片段的准入，避免一个片段的拒绝拖住整批。
 */
export function resumeBatch(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  taskCenter?: PromoBatchTaskCenter,
  options: { confirmed?: boolean } = {},
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainSuccess(current, [], { reused: true });
  }
  if (!current.stopRequested && current.state !== "stopping") {
    return domainSuccess(current, [], { reused: true });
  }

  const templates = taskCenter ? resumeTemplates(batchTasks(taskCenter, projectId, batchId)) : [];
  const episodeIds = [
    ...episodeIdsFromParams(current.params as PromoBatchParams),
    ...templates.flatMap((template) => {
      const episodeId = taskEpisodeId(template);
      return episodeId ? [episodeId] : [];
    }),
  ];
  const continuity = admitPromoBatchContinuity(
    db,
    projectId,
    episodeIds,
    options.confirmed === true,
  );
  if (!continuity.ready) return continuityFailure(continuity);
  db.update(promoBatchRuns)
    .set({ stopRequested: false, state: "pending", updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  for (const template of templates) {
    const episodeId = taskEpisodeId(template);
    if (episodeId) {
      const recreateAdmission = admitPromoBatchContinuity(
        db,
        projectId,
        [episodeId],
        options.confirmed === true,
      );
      if (!recreateAdmission.ready) continue;
    }
    taskCenter?.createOrReuseActive(taskCreationInput(template));
  }

  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value) return domainFailure("operation_failed", "Promo batch disappeared after resume");
  traceWrite(context, "resume", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}

/**
 * 给批次写终态，由编排方在所有任务结束后调用。
 *
 * 幂等与守卫：已经是同一终态返回 `reused`；已经是另一个终态返回 `invalid_transition`
 * —— 终态不可改写，避免两次收尾把「有失败」覆盖成「全成功」。
 */
export function finalizePromoBatchRun(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  state: PromoBatchTerminalState,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === state) return domainSuccess(current, [], { reused: true });
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainFailure("invalid_transition", "Promo batch already has a terminal state");
  }
  db.update(promoBatchRuns)
    .set({ state, updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value)
    return domainFailure("operation_failed", "Promo batch disappeared after finalization");
  traceWrite(context, "finalize", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}
