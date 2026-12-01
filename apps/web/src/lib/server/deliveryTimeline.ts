/**
 * 交付时间线的状态机与快照：预览冻结输入、worker 驱动状态、按源指纹判过期。
 *
 * 数据流：路由与 worker → 本模块 → `delivery_timelines`、`delivery_timeline_items`、
 * 审计轨；输出候选记在 `media_candidates`。
 * 不变量：
 *   1. 快照不可变。`timelineKey` 相同但解析出的源指纹不同时拒绝覆盖，返回 `already_exists`。
 *   2. 状态迁移一律带「当前状态」条件更新，`changes !== 1` 即视为并发冲突并返回
 *      `version_conflict`（`retryable: true`），调用方可重试。
 *   3. 过期判定 = 现在重算的源指纹与落库指纹不一致，或重算失败。读快照时显示 `stale`，
 *      启动、worker 迁移、重试这几个入口还会把存储状态也写成 `stale`。
 * 状态：`preview → queued → running → succeeded`；`failed`/`cancelled` 可 `retry` 回 `queued`；
 * `stale` 由指纹变化触发，不可再启动，只能靠重新预览。
 * 单位：`inMs`/`outMs` 单位 ms，区间 `[inMs, outMs)`。
 * 权限：所有读写都带 `projectId` 过滤，跨项目的时间线 id 一律 not_found。
 */

import { createHash } from "node:crypto";
import {
  type MuvkaDb,
  deliveryGateRuns,
  deliveryTimelineItems,
  deliveryTimelines,
  mediaCandidates,
  projects,
  scriptEpisodes,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { canonicalJsonStringify } from "@muvka/shared/canonicalJson";
import { and, asc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "./audit/auditOwner";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { planDeliveryAudio } from "./deliveryAudioPlan";
import type { StemItem } from "./ffmpeg";
import { loadShotDialogueLines } from "./shotDialogueTimeline";
import { dialogueSourceHash, staleDialogueAudioIds } from "./storyboardDialogueAudio";

/** 时间线状态取值；`stale` 既会由 `markStale` 落库，也会在读快照时按指纹比对算出来。 */
export const DELIVERY_TIMELINE_STATUSES = [
  "preview",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
] as const;

export type DeliveryTimelineStatus = (typeof DELIVERY_TIMELINE_STATUSES)[number];
/** `delivery_timelines` 的行类型。 */
export type DeliveryTimeline = typeof deliveryTimelines.$inferSelect;
/** `delivery_timeline_items` 的行类型。 */
export type DeliveryTimelineItem = typeof deliveryTimelineItems.$inferSelect;

/** 预览一条时间线条目的输入，单位与归属校验见各字段注释。 */
export interface DeliveryTimelineItemInput {
  scriptEpisodeId: string;
  videoTrackId: string;
  /** 已选中的合成候选 id；必须属于该视频轨且状态为 succeeded。 */
  selectedCompositeId: string;
  /** 入点，单位 ms，从 0 起。 */
  inMs: number;
  /** 出点，单位 ms，必须大于 `inMs`。 */
  outMs: number;
  /** 转场参数，自由 JSON；空对象表示硬切。 */
  transition?: Record<string, unknown>;
  /** 音频参数，自由 JSON。 */
  audio?: Record<string, unknown>;
  /** 字幕参数，自由 JSON；非空时会被导出成 caption。 */
  subtitle?: Record<string, unknown>;
  /** 叠层参数，自由 JSON；非空时导出只列为未携带项。 */
  overlay?: Record<string, unknown>;
  /** 该条目所依据的门禁 run id；必须都是同一候选的当前 pass，排序后参与指纹。 */
  gateRunIds: string[];
}

/** 预览请求：算出并冻结一份按顺序排列的时间线快照。 */
export interface PreviewDeliveryTimelineInput {
  /** 业务键，用来判重；同一键只能对应一份快照。 */
  timelineKey: string;
  aspectRatio: string;
  locale: string;
  items: DeliveryTimelineItemInput[];
}

/** 时间线快照：`effectiveStatus` 与 `stale` 是读时算出来的，不落库。 */
export interface DeliveryTimelineSnapshot {
  timeline: DeliveryTimeline;
  items: DeliveryTimelineItem[];
  /** 过期时固定为 `stale`，否则是落库状态。 */
  effectiveStatus: DeliveryTimelineStatus;
  stale: boolean;
  /** 过期原因：指纹变化给固定文案，重算失败给 DomainFailure 的 message；不过期为 null。 */
  staleReason: string | null;
}

/** worker 专用读结果：额外带上声明持有该时间线的任务 id。 */
export interface DeliveryTimelineWorkerRead extends DeliveryTimelineSnapshot {
  taskId: string;
}

/** 本模块用到的库能力子集，收窄是为了让测试能传轻量替身。 */
type TimelineDb = Pick<MuvkaDb, "select" | "insert" | "update">;
type TransactionalTimelineDb = TimelineDb & {
  transaction<T>(callback: (tx: TimelineDb) => T): T;
};

/** 参与源指纹的分镜事实；`dialogue` 是对白身份（D-507）。 */
export interface TimelineShotFact {
  id: string;
  order: number;
  relationOrder: number;
  dialogue: { audioPath: string | null; ttsTaskId: string | null; staleSourceHash?: string };
}

/** 解析后的条目：保留原始输入，外加排序键与参与指纹的源快照。 */
interface ResolvedItem {
  input: DeliveryTimelineItemInput;
  /** 剧集序号，用作第一排序键。 */
  episodeOrder: number;
  /** 视频轨序号，用作第二排序键。 */
  clipOrder: number;
  /** 参与指纹的源事实：剧集、轨道、镜头、候选、门禁 run 的精简快照。 */
  source: Record<string, unknown>;
}

/** 上下文里的项目 id，去空白后为空即视为没有项目边界。 */
function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

/** 去空白后为空串即视为没值，统一返回 null。 */
function required(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

/** 类型守卫：把 DomainResult 收窄成失败分支。 */
function isFailure<T>(value: DomainResult<T>): value is DomainFailure {
  return !value.ok;
}

/**
 * 有事务能力就用事务，否则直接在当前 db 上跑。
 * 测试替身常常没有 `transaction`，这条回退让同一段逻辑两边都能用。
 */
function withTransaction<T>(db: TimelineDb, callback: (tx: TimelineDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalTimelineDb).transaction(callback);
  }
  return callback(db);
}

/** 源快照指纹：先做键排序的规范化 JSON 再 sha256，键序不同不影响结果。 */
function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}

/** 校验一个自由 JSON 字段可序列化；`JSON.stringify` 返回 undefined 或抛错都算非法输入。 */
function jsonRecord(
  value: Record<string, unknown> | undefined,
  field: string,
): DomainResult<Record<string, unknown>> {
  const normalized = value ?? {};
  try {
    if (JSON.stringify(normalized) === undefined) {
      return domainFailure("invalid_input", `${field} must be JSON-compatible`);
    }
  } catch {
    return domainFailure("invalid_input", `${field} must be JSON-compatible`);
  }
  return domainSuccess(normalized);
}

/** 每次状态写入都记一条审计事件；`projectId` 允许为 null（系统级调用）。 */
function traceWrite(
  context: OperationContext,
  action: string,
  timelineId: string,
  status: DeliveryTimelineStatus,
): void {
  auditOwner.event("state_write", {
    aggregate: "delivery_timelines",
    action,
    timelineId,
    status,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

/** 按项目隔离读一行时间线；跨项目 id 读不到，等同于不存在。 */
function ownedTimeline(db: TimelineDb, projectId: string, timelineId: string) {
  return db
    .select()
    .from(deliveryTimelines)
    .where(and(eq(deliveryTimelines.projectId, projectId), eq(deliveryTimelines.id, timelineId)))
    .get();
}

/**
 * 读一条时间线的全部条目，按 `order` 升序、`id` 兜底排序。
 * 用 id 兜底是为了让同序条目也有确定顺序，指纹与导出都依赖这个稳定性。
 */
function timelineItems(db: TimelineDb, projectId: string, timelineId: string) {
  return db
    .select()
    .from(deliveryTimelineItems)
    .where(
      and(
        eq(deliveryTimelineItems.projectId, projectId),
        eq(deliveryTimelineItems.timelineId, timelineId),
      ),
    )
    .orderBy(asc(deliveryTimelineItems.order), asc(deliveryTimelineItems.id))
    .all();
}

/**
 * 解析一条视频轨的镜头顺序：并行挂接表 `video_track_storyboards` 优先，
 * 没挂接时退回按 `trackId` 查分镜，再退回轨道上的遗留 `storyboardId`。
 *
 * 三级回退是给旧数据的兼容路径：挂接表没有行时按 `trackId` 查分镜，最后才用轨道上的
 * `legacyStoryboardId`。
 * 同一轨内镜头不得重复；最终顺序按「分镜 order → 挂接 order → id」三级排序，
 * 保证解析结果与库里的顺序无关。
 */
export function resolveShotFacts(
  db: TimelineDb,
  projectId: string,
  episodeId: string,
  trackId: string,
  legacyStoryboardId: string | null,
): DomainResult<TimelineShotFact[]> {
  const relations = db
    .select({
      storyboardId: videoTrackStoryboards.storyboardId,
      relationOrder: videoTrackStoryboards.order,
    })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, trackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order), asc(videoTrackStoryboards.storyboardId))
    .all();

  const relationIds = relations.map((row) => row.storyboardId);
  const fallbackIds =
    relationIds.length > 0
      ? []
      : db
          .select({ id: storyboards.id })
          .from(storyboards)
          .where(
            and(
              eq(storyboards.projectId, projectId),
              eq(storyboards.scriptEpisodeId, episodeId),
              eq(storyboards.trackId, trackId),
            ),
          )
          .orderBy(asc(storyboards.order), asc(storyboards.id))
          .all()
          .map((row) => row.id);
  const ids =
    relationIds.length > 0
      ? relationIds
      : fallbackIds.length > 0
        ? fallbackIds
        : legacyStoryboardId
          ? [legacyStoryboardId]
          : [];
  if (ids.length === 0) {
    return domainFailure("invalid_relation", "Every timeline track must contain at least one shot");
  }
  if (new Set(ids).size !== ids.length) {
    return domainFailure("invalid_input", "A timeline track contains duplicate shots");
  }

  const rows = db
    .select({
      id: storyboards.id,
      projectId: storyboards.projectId,
      episodeId: storyboards.scriptEpisodeId,
      order: storyboards.order,
      audioPath: storyboards.audioPath,
      videoDesc: storyboards.videoDesc,
    })
    .from(storyboards)
    .where(inArray(storyboards.id, ids))
    .all();
  if (
    rows.length !== ids.length ||
    rows.some((row) => row.projectId !== projectId || row.episodeId !== episodeId)
  ) {
    return domainFailure(
      "invalid_relation",
      "Timeline shots must exist in the same project and episode",
    );
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const staleAudio = staleDialogueAudioIds(db, projectId, rows);
  const relationOrder = new Map(relations.map((row) => [row.storyboardId, row.relationOrder]));
  return domainSuccess(
    ids
      .map((id, index) => ({
        id,
        order: byId.get(id)?.order ?? 0,
        relationOrder: relationOrder.get(id) ?? index,
        // 对白身份（D-507）：预混文件与最近一批逐句 TTS 的任务 id；重做 TTS 或换配音文件都会改变它，让成片读时过期。
        dialogue: {
          audioPath: byId.get(id)?.audioPath ?? null,
          ttsTaskId: loadShotDialogueLines(db, projectId, id)[0]?.taskId ?? null,
          ...(staleAudio.has(id)
            ? { staleSourceHash: dialogueSourceHash(byId.get(id)?.videoDesc) }
            : {}),
        },
      }))
      .sort(
        (left, right) =>
          left.order - right.order ||
          left.relationOrder - right.relationOrder ||
          left.id.localeCompare(right.id),
      ),
  );
}

/**
 * 解析并校验单条时间线条目，返回归一化输入与参与指纹的源快照。
 *
 * 校验链：必填 id → in/out 为正整数区间 → `gateRunIds` 非空且唯一 → 四个 JSON 字段可序列化 →
 * 剧集/轨道/候选/门禁 run 的归属与状态。任一步失败返回对应的 DomainFailure，
 * 不做部分接受；`gateRunIds` 排序后入库，避免入参顺序影响指纹。
 */
function resolveItem(
  db: TimelineDb,
  projectId: string,
  aspectRatio: string,
  input: DeliveryTimelineItemInput,
): DomainResult<ResolvedItem> {
  const scriptEpisodeId = required(input.scriptEpisodeId);
  const videoTrackId = required(input.videoTrackId);
  const selectedCompositeId = required(input.selectedCompositeId);
  if (!scriptEpisodeId || !videoTrackId || !selectedCompositeId) {
    return domainFailure(
      "invalid_input",
      "scriptEpisodeId, videoTrackId, and selectedCompositeId are required",
    );
  }
  if (
    !Number.isInteger(input.inMs) ||
    !Number.isInteger(input.outMs) ||
    input.inMs < 0 ||
    input.outMs <= input.inMs
  ) {
    return domainFailure("invalid_input", "inMs and outMs must define a positive integer range");
  }
  if (!Array.isArray(input.gateRunIds) || input.gateRunIds.length === 0) {
    return domainFailure("invalid_input", "gateRunIds must contain current passing evidence");
  }
  const gateRunIds = input.gateRunIds.map((id) => id.trim());
  if (gateRunIds.some((id) => !id) || new Set(gateRunIds).size !== gateRunIds.length) {
    return domainFailure("invalid_input", "gateRunIds must be non-empty and unique");
  }
  for (const [field, value] of [
    ["transition", input.transition],
    ["audio", input.audio],
    ["subtitle", input.subtitle],
    ["overlay", input.overlay],
  ] as const) {
    const parsed = jsonRecord(value, field);
    if (isFailure(parsed)) return parsed;
  }

  const episode = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode)
    return domainFailure("invalid_relation", "Script episode does not belong to project");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
    .get();
  if (!track || track.scriptEpisodeId !== episode.id) {
    return domainFailure("invalid_relation", "Video track does not belong to the timeline episode");
  }
  if (track.aspectRatio && track.aspectRatio !== aspectRatio) {
    return domainFailure(
      "invalid_relation",
      "Video track aspect does not match the timeline aspect",
    );
  }

  const composite = db
    .select()
    .from(mediaCandidates)
    .where(
      and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, selectedCompositeId)),
    )
    .get();
  if (
    !composite ||
    composite.targetKind !== "video_track" ||
    composite.targetId !== track.id ||
    composite.mediaKind !== "video_composite"
  ) {
    return domainFailure(
      "invalid_relation",
      "Selected composite does not belong to the video track",
    );
  }
  if (!composite.selected || composite.state !== "succeeded" || !composite.filePath) {
    return domainFailure("invalid_transition", "Selected composite must be available and selected");
  }

  const gates = db
    .select()
    .from(deliveryGateRuns)
    .where(inArray(deliveryGateRuns.id, gateRunIds))
    .all();
  if (
    gates.length !== gateRunIds.length ||
    gates.some(
      (gate) =>
        gate.projectId !== projectId || gate.candidateId !== composite.id || gate.status !== "pass",
    )
  ) {
    return domainFailure(
      "invalid_relation",
      "Every gate run must be a current pass for the selected composite",
    );
  }

  const shots = resolveShotFacts(db, projectId, episode.id, track.id, track.storyboardId);
  if (isFailure(shots)) return shots;
  const normalizedInput: DeliveryTimelineItemInput = {
    scriptEpisodeId: episode.id,
    videoTrackId: track.id,
    selectedCompositeId: composite.id,
    inMs: input.inMs,
    outMs: input.outMs,
    transition: input.transition ?? {},
    audio: input.audio ?? {},
    subtitle: input.subtitle ?? {},
    overlay: input.overlay ?? {},
    gateRunIds: [...gateRunIds].sort(),
  };
  return domainSuccess({
    input: normalizedInput,
    episodeOrder: episode.episode,
    clipOrder: track.order,
    source: {
      episode: {
        id: episode.id,
        order: episode.episode,
        version: episode.version,
        updatedAt: episode.updatedAt,
      },
      track: {
        id: track.id,
        episodeId: track.scriptEpisodeId,
        order: track.order,
        selectedCandidateId: track.selectedCandidateId,
        aspectRatio: track.aspectRatio,
        resolution: track.resolution,
        durationSec: track.durationSec,
        updatedAt: track.updatedAt,
      },
      shots: shots.value,
      composite: {
        id: composite.id,
        targetKind: composite.targetKind,
        targetId: composite.targetId,
        mediaKind: composite.mediaKind,
        filePath: composite.filePath,
        state: composite.state,
        selected: composite.selected,
        selectedAt: composite.selectedAt,
      },
      gates: gates
        .map((gate) => ({
          id: gate.id,
          candidateKind: gate.candidateKind,
          candidateId: gate.candidateId,
          policyVersion: gate.policyVersion,
          sourceFingerprint: gate.sourceFingerprint,
          status: gate.status,
          updatedAt: gate.updatedAt,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    },
  });
}

/**
 * 解析整份快照：逐条解析后检查轨道与候选不得重复、同一镜头不得落在两个片段里，
 * 再按「剧集 → 轨道 → 镜头 → 剧集 id → 轨道 id」排序，算出源指纹。
 *
 * 入参顺序不参与结果：排序与集合校验之后，同一批条目无论怎么排列指纹都一样。
 */
function resolveSnapshot(
  db: TimelineDb,
  projectId: string,
  aspectRatio: string,
  locale: string,
  inputs: DeliveryTimelineItemInput[],
): DomainResult<{ items: ResolvedItem[]; sourceFingerprint: string }> {
  if (inputs.length === 0) return domainFailure("invalid_input", "Timeline items are required");
  const trackIds = inputs.map((item) => item.videoTrackId.trim());
  const compositeIds = inputs.map((item) => item.selectedCompositeId.trim());
  if (
    new Set(trackIds).size !== trackIds.length ||
    new Set(compositeIds).size !== compositeIds.length
  ) {
    return domainFailure("invalid_input", "Timeline tracks and selected composites must be unique");
  }
  const resolved: ResolvedItem[] = [];
  for (const input of inputs) {
    const item = resolveItem(db, projectId, aspectRatio, input);
    if (isFailure(item)) return item;
    resolved.push(item.value);
  }
  const shotIds = resolved.flatMap((item) =>
    (item.source.shots as Array<{ id: string }>).map((shot) => shot.id),
  );
  if (new Set(shotIds).size !== shotIds.length) {
    return domainFailure("invalid_input", "A shot cannot belong to more than one timeline clip");
  }
  resolved.sort((left, right) => {
    const leftShot = (left.source.shots as Array<{ order: number }>)[0]?.order ?? 0;
    const rightShot = (right.source.shots as Array<{ order: number }>)[0]?.order ?? 0;
    return (
      left.episodeOrder - right.episodeOrder ||
      left.clipOrder - right.clipOrder ||
      leftShot - rightShot ||
      left.input.scriptEpisodeId.localeCompare(right.input.scriptEpisodeId) ||
      left.input.videoTrackId.localeCompare(right.input.videoTrackId)
    );
  });
  return domainSuccess({
    items: resolved,
    sourceFingerprint: fingerprint({
      aspectRatio,
      locale,
      items: resolved.map((item) => ({ input: item.input, source: item.source })),
    }),
  });
}

/**
 * 用库里现有条目重算当前指纹。重算失败（例如候选已不可用）时原样返回失败，
 * 由调用方按「无法证明没过期」处理成过期。
 */
function currentSnapshotFingerprint(
  db: TimelineDb,
  timeline: DeliveryTimeline,
  items: DeliveryTimelineItem[],
): DomainResult<string> {
  const resolved = resolveSnapshot(
    db,
    timeline.projectId,
    timeline.aspectRatio,
    timeline.locale,
    items.map((item) => ({
      scriptEpisodeId: item.scriptEpisodeId,
      videoTrackId: item.videoTrackId,
      selectedCompositeId: item.selectedCompositeId,
      inMs: item.inMs,
      outMs: item.outMs,
      transition: item.transition,
      audio: item.audio,
      subtitle: item.subtitle,
      overlay: item.overlay,
      gateRunIds: item.gateRunIds,
    })),
  );
  return isFailure(resolved) ? resolved : domainSuccess(resolved.value.sourceFingerprint);
}

/**
 * 读快照并把落库状态换算成有效状态：指纹不符或重算失败即 `stale`。
 * 这里只判断不写库——标 stale 是 `markStale` 与各迁移入口的职责。
 */
function readSnapshot(
  db: TimelineDb,
  projectId: string,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const timeline = ownedTimeline(db, projectId, timelineId);
  if (!timeline) return domainFailure("not_found", "Delivery timeline not found");
  const items = timelineItems(db, projectId, timeline.id);
  const current = currentSnapshotFingerprint(db, timeline, items);
  const stale = isFailure(current) || current.value !== timeline.sourceFingerprint;
  const staleReason = isFailure(current)
    ? current.message
    : stale
      ? "Timeline source fingerprint changed"
      : null;
  return domainSuccess({
    timeline,
    items,
    effectiveStatus: stale ? "stale" : (timeline.status as DeliveryTimelineStatus),
    stale,
    staleReason,
  });
}

/**
 * 给没带 `audio` 的条目冻结分层音频（D-418）：按成片顺序（剧集 → 轨）累加起点，交给 `planDeliveryAudio`
 * 规划环境床 / 音效 / 配乐，结果连同警告写进条目的 `audio`，从而参与源指纹——素材库之后增删条目不改已冻结的时间线。
 *
 * 调用方显式给了非空 `audio` 的条目原样保留；素材库为空、或条目查不到（交给 `resolveSnapshot` 报错）时不改动。
 * 顺序以 `resolveSnapshot` 的主排序键为准（剧集序号、轨序号）。
 */
function withPlannedAudio(
  db: TimelineDb,
  context: OperationContext,
  projectId: string,
  timelineKey: string,
  inputs: DeliveryTimelineItemInput[],
): DeliveryTimelineItemInput[] {
  const needsPlan = (input: DeliveryTimelineItemInput) =>
    !input.audio || Object.keys(input.audio).length === 0;
  if (!inputs.some(needsPlan)) return inputs;
  // 同 key 的快照已存在：沿用它冻结的音频，不按「现在的」素材库重新规划——素材库之后增删条目、
  // 条目 id 的挑选哈希都会让重新规划得到另一份结果，同 key 同输入就复用不了了。
  const existing = db
    .select({ id: deliveryTimelines.id })
    .from(deliveryTimelines)
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.timelineKey, timelineKey),
      ),
    )
    .get();
  if (existing) {
    const frozen = new Map(
      db
        .select({
          videoTrackId: deliveryTimelineItems.videoTrackId,
          audio: deliveryTimelineItems.audio,
        })
        .from(deliveryTimelineItems)
        .where(eq(deliveryTimelineItems.timelineId, existing.id))
        .all()
        .map((row) => [row.videoTrackId, row.audio] as const),
    );
    return inputs.map((input) => {
      const audio = frozen.get(input.videoTrackId.trim());
      return needsPlan(input) && audio ? { ...input, audio } : input;
    });
  }
  const keyed = inputs.map((input, index) => {
    const episode = db
      .select({ order: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(
          eq(scriptEpisodes.projectId, projectId),
          eq(scriptEpisodes.id, input.scriptEpisodeId.trim()),
        ),
      )
      .get();
    const track = db
      .select({ order: videoTracks.order })
      .from(videoTracks)
      .where(
        and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, input.videoTrackId.trim())),
      )
      .get();
    return { input, index, episode: episode?.order, clip: track?.order };
  });
  if (keyed.some((entry) => entry.episode === undefined || entry.clip === undefined)) return inputs;
  keyed.sort(
    (a, b) =>
      (a.episode ?? 0) - (b.episode ?? 0) || (a.clip ?? 0) - (b.clip ?? 0) || a.index - b.index,
  );
  let cursor = 0;
  const placed = keyed.map((entry) => {
    const durationMs = entry.input.outMs - entry.input.inMs;
    const item = {
      scriptEpisodeId: entry.input.scriptEpisodeId.trim(),
      videoTrackId: entry.input.videoTrackId.trim(),
      startMs: cursor,
      durationMs,
    };
    cursor += durationMs;
    return item;
  });
  if (!placed.every((item) => item.durationMs > 0)) return inputs;
  const plan = planDeliveryAudio(db as unknown as MuvkaDb, context, placed);
  const audioByIndex = new Map<number, Record<string, unknown>>();
  keyed.forEach((entry, position) => {
    const freeze = plan.freezes[position];
    const warnings = plan.warnings[position] ?? [];
    if (!freeze && warnings.length === 0) return;
    audioByIndex.set(entry.index, {
      ...(freeze ? buildTimelineAudioJson(freeze) : {}),
      ...(warnings.length > 0 ? { qa: { warnings } } : {}),
    });
  });
  return inputs.map((input, index) => {
    const audio = audioByIndex.get(index);
    return audio && needsPlan(input) ? { ...input, audio } : input;
  });
}

/**
 * 创建不可变、按规范顺序排列的预览。
 *
 * 同一 `timelineKey` 且源指纹一致时复用已有行（返回 `reused: true`）；
 * 同一 key 但输入不同则返回 `already_exists`（details.reason 为 `timeline_stale`），
 * 覆盖旧快照是不允许的。插入用 `onConflictDoNothing` 让并发下的第二个调用者读到已存在的行。
 */
export function previewDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  input: PreviewDeliveryTimelineInput,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const timelineKey = required(input.timelineKey);
  const aspectRatio = required(input.aspectRatio);
  const locale = required(input.locale);
  if (!timelineKey || !aspectRatio || !locale) {
    return domainFailure("invalid_input", "timelineKey, aspectRatio, and locale are required");
  }
  if (!db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get()) {
    return domainFailure("not_found", "Project not found");
  }

  return withTransaction(db, (tx) => {
    const items = withPlannedAudio(tx, context, projectId, timelineKey, input.items);
    const snapshot = resolveSnapshot(tx, projectId, aspectRatio, locale, items);
    if (isFailure(snapshot)) return snapshot;
    const timestamp = now();
    const id = newId("dtl");
    tx.insert(deliveryTimelines)
      .values({
        id,
        projectId,
        timelineKey,
        sourceFingerprint: snapshot.value.sourceFingerprint,
        aspectRatio,
        locale,
        status: "preview",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .onConflictDoNothing()
      .run();
    const stored = tx
      .select()
      .from(deliveryTimelines)
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.timelineKey, timelineKey),
        ),
      )
      .get();
    if (!stored) return domainFailure("operation_failed", "Delivery timeline was not persisted");
    if (stored.sourceFingerprint !== snapshot.value.sourceFingerprint) {
      return domainFailure("already_exists", "timelineKey already names a different snapshot", {
        details: { reason: "timeline_stale", timelineId: stored.id },
      });
    }
    // 落库行的 id 与本次生成的 id 不同，说明是别的调用者先插入了同一 key 的快照。
    const reused = stored.id !== id;
    if (!reused) {
      snapshot.value.items.forEach((item, order) => {
        tx.insert(deliveryTimelineItems)
          .values({
            id: newId("dti"),
            projectId,
            timelineId: stored.id,
            scriptEpisodeId: item.input.scriptEpisodeId,
            videoTrackId: item.input.videoTrackId,
            selectedCompositeId: item.input.selectedCompositeId,
            order,
            episodeOrder: item.episodeOrder,
            clipOrder: item.clipOrder,
            inMs: item.input.inMs,
            outMs: item.input.outMs,
            transition: item.input.transition ?? {},
            audio: item.input.audio ?? {},
            subtitle: item.input.subtitle ?? {},
            overlay: item.input.overlay ?? {},
            gateRunIds: item.input.gateRunIds,
            createdAt: timestamp,
          })
          .run();
      });
      traceWrite(context, "preview", stored.id, "preview");
    }
    const value = readSnapshot(tx, projectId, stored.id);
    return isFailure(value) ? value : domainSuccess(value.value, [], { reused });
  });
}

/** 按项目和 id 读快照；项目边界由 `context.projectId` 决定，缺项目即 `invalid_input`。 */
export function getDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return readSnapshot(db, projectId, timelineId.trim());
}

/** 列出项目下全部时间线，按创建时间升序、id 兜底；只回时间线行，不含条目。 */
export function listDeliveryTimelines(
  db: TimelineDb,
  context: OperationContext,
): DomainResult<DeliveryTimeline[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(deliveryTimelines)
      .where(eq(deliveryTimelines.projectId, projectId))
      .orderBy(asc(deliveryTimelines.createdAt), asc(deliveryTimelines.id))
      .all(),
  );
}

/**
 * 标记时间线过期并返回 `invalid_transition` 失败。状态条件带原始状态，
 * 因此并发下只有一个调用者能写成；写不进去也照样返回失败，调用方按过期处理。
 */
function markStale(
  db: TimelineDb,
  context: OperationContext,
  timeline: DeliveryTimeline,
  reason: string,
): DomainFailure {
  const timestamp = now();
  db.update(deliveryTimelines)
    .set({ status: "stale", errorCode: "timeline_stale", updatedAt: timestamp })
    .where(
      and(
        eq(deliveryTimelines.projectId, timeline.projectId),
        eq(deliveryTimelines.id, timeline.id),
        eq(deliveryTimelines.status, timeline.status),
      ),
    )
    .run();
  traceWrite(context, "mark_stale", timeline.id, "stale");
  return domainFailure("invalid_transition", "Delivery timeline inputs changed", {
    details: { reason: "timeline_stale", detail: reason },
  });
}

/**
 * 把 `preview` 时间线交给一个任务：状态转 `queued` 并记下 `taskId`。
 *
 * 幂等：已经是 `queued`/`running`/`succeeded` 且属于同一任务时原样返回（`reused: true`），
 * 属于别的任务则 `already_exists`。过期时间线先标 stale 再失败，不会静默启动。
 * 条件更新的影响行数不为 1 时再读一次库，只为确认「并发者就是同一个任务」这一种可复用情形，
 * 其余返回 `version_conflict` 且 `retryable: true`。
 */
export function startDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId) {
    return domainFailure("invalid_input", "projectId and taskId are required");
  }
  return withTransaction(db, (tx) => {
    const snapshot = readSnapshot(tx, projectId, timelineId.trim());
    if (isFailure(snapshot)) return snapshot;
    if (snapshot.value.stale) {
      return markStale(
        tx,
        context,
        snapshot.value.timeline,
        snapshot.value.staleReason ?? "source changed",
      );
    }
    const current = snapshot.value.timeline;
    if (["queued", "running", "succeeded"].includes(current.status)) {
      if (current.taskId !== normalizedTaskId) {
        return domainFailure("already_exists", "Delivery timeline already belongs to another task");
      }
      return domainSuccess(snapshot.value, [], { reused: true });
    }
    if (current.status !== "preview") {
      return domainFailure("invalid_transition", `${current.status} timeline cannot start`);
    }
    const transition = tx
      .update(deliveryTimelines)
      .set({ status: "queued", taskId: normalizedTaskId, errorCode: null, updatedAt: now() })
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.id, current.id),
          eq(deliveryTimelines.status, "preview"),
        ),
      )
      .run();
    if (transition.changes !== 1) {
      const concurrent = readSnapshot(tx, projectId, current.id);
      if (
        !isFailure(concurrent) &&
        ["queued", "running", "succeeded"].includes(concurrent.value.timeline.status) &&
        concurrent.value.timeline.taskId === normalizedTaskId
      ) {
        return domainSuccess(concurrent.value, [], { reused: true });
      }
      return domainFailure("version_conflict", "Delivery timeline changed while starting", {
        retryable: true,
      });
    }
    traceWrite(context, "start", current.id, "queued");
    return readSnapshot(tx, projectId, current.id);
  });
}

/**
 * worker 读时间线：不校验操作上下文，而是要求调用方显式传 `projectId` 与 `taskId`，
 * 并校验任务确实持有该时间线。只有 `queued`/`running` 可读，过期直接失败。
 */
export function readDeliveryTimelineForWorker(
  db: TimelineDb,
  projectId: string,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineWorkerRead> {
  const normalizedProjectId = required(projectId);
  const normalizedTaskId = required(taskId);
  if (!normalizedProjectId || !normalizedTaskId) {
    return domainFailure("invalid_input", "projectId and taskId are required");
  }
  const snapshot = readSnapshot(db, normalizedProjectId, timelineId.trim());
  if (isFailure(snapshot)) return snapshot;
  if (snapshot.value.stale) {
    return domainFailure("invalid_transition", "Delivery timeline inputs changed", {
      details: { reason: "timeline_stale", detail: snapshot.value.staleReason },
    });
  }
  if (!["queued", "running"].includes(snapshot.value.timeline.status)) {
    return domainFailure("invalid_transition", "Delivery timeline is not runnable");
  }
  if (snapshot.value.timeline.taskId !== normalizedTaskId) {
    return domainFailure("invalid_relation", "Task does not own the delivery timeline");
  }
  return domainSuccess({ ...snapshot.value, taskId: normalizedTaskId });
}

/**
 * worker 状态迁移的公共实现：校验任务归属、过期先标 stale、已是目标状态直接读回（幂等），
 * 再按 `from` 白名单做条件更新，冲突时复查是否已被同一任务改成目标状态。
 * 冲突复查只认「同一任务 + 目标状态」，其余一律 `version_conflict` 可重试。
 */
function workerTransition(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  from: DeliveryTimelineStatus[],
  to: DeliveryTimelineStatus,
  values: Partial<typeof deliveryTimelines.$inferInsert> = {},
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, projectId, timelineId.trim());
  if (isFailure(snapshot)) return snapshot;
  const current = snapshot.value.timeline;
  if (snapshot.value.stale) {
    return markStale(db, context, current, snapshot.value.staleReason ?? "source changed");
  }
  if (current.taskId !== normalizedTaskId) {
    return domainFailure("invalid_relation", "Task does not own the delivery timeline");
  }
  if (current.status === to) return readSnapshot(db, projectId, current.id);
  if (!from.includes(current.status as DeliveryTimelineStatus)) {
    return domainFailure("invalid_transition", `${current.status} timeline cannot become ${to}`);
  }
  const transition = db
    .update(deliveryTimelines)
    .set({ ...values, status: to, updatedAt: now() })
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.id, current.id),
        eq(deliveryTimelines.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedTimeline(db, projectId, current.id);
    if (concurrent?.status === to && concurrent.taskId === normalizedTaskId) {
      return readSnapshot(db, projectId, current.id);
    }
    return domainFailure("version_conflict", "Delivery timeline changed during worker transition", {
      retryable: true,
    });
  }
  traceWrite(context, to, current.id, to);
  return readSnapshot(db, projectId, current.id);
}

/** `queued → running`，同时记 `startedAt`。 */
export function markDeliveryTimelineRunning(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  return workerTransition(db, context, timelineId, taskId, ["queued"], "running", {
    startedAt: now(),
  });
}

/**
 * `running → succeeded`，同时挂上输出候选。
 *
 * 输出候选必须是本项目里 `targetKind: "delivery_timeline"`、`targetId` 指向本时间线、
 * 状态 `succeeded` 且已有 `filePath` 的 `video_composite`；否则 `invalid_relation`，
 * 不允许把别处或未完成的候选记成输出。
 */
export function completeDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  outputCandidateId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const candidateId = required(outputCandidateId);
  if (!projectId || !candidateId) {
    return domainFailure("invalid_input", "projectId and outputCandidateId are required");
  }
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
    .get();
  if (
    !candidate ||
    candidate.targetKind !== "delivery_timeline" ||
    candidate.targetId !== timelineId.trim() ||
    candidate.mediaKind !== "video_composite" ||
    candidate.state !== "succeeded" ||
    !candidate.filePath
  ) {
    return domainFailure(
      "invalid_relation",
      "Output candidate is not a completed timeline composite",
    );
  }
  return workerTransition(db, context, timelineId, taskId, ["running"], "succeeded", {
    outputCandidateId: candidate.id,
    errorCode: null,
    completedAt: now(),
  });
}

/** `queued`/`running → failed`，同时清掉输出候选并记错误码与完成时间。 */
export function failDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  errorCode: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const normalizedError = required(errorCode);
  if (!normalizedError) return domainFailure("invalid_input", "errorCode is required");
  return workerTransition(db, context, timelineId, taskId, ["queued", "running"], "failed", {
    outputCandidateId: null,
    errorCode: normalizedError,
    completedAt: now(),
  });
}

/**
 * 取消时间线：可取消集合是 `preview`/`queued`/`running`/`failed`，已是 `cancelled` 时幂等返回；
 * `succeeded` 与 `stale` 不在集合里。取消会清掉输出候选，错误码固定为 `cancelled`。
 */
export function cancelDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = ownedTimeline(db, projectId, timelineId.trim());
  if (!current) return domainFailure("not_found", "Delivery timeline not found");
  if (current.status === "cancelled") return readSnapshot(db, projectId, current.id);
  if (!["preview", "queued", "running", "failed"].includes(current.status)) {
    return domainFailure("invalid_transition", `${current.status} timeline cannot be cancelled`);
  }
  const transition = db
    .update(deliveryTimelines)
    .set({
      status: "cancelled",
      outputCandidateId: null,
      errorCode: "cancelled",
      updatedAt: now(),
      completedAt: now(),
    })
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.id, current.id),
        eq(deliveryTimelines.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedTimeline(db, projectId, current.id);
    if (concurrent?.status === "cancelled") return readSnapshot(db, projectId, current.id);
    return domainFailure("version_conflict", "Delivery timeline changed while cancelling", {
      retryable: true,
    });
  }
  traceWrite(context, "cancel", current.id, "cancelled");
  return readSnapshot(db, projectId, current.id);
}

/**
 * 重试：`failed`/`cancelled → queued`，换绑传入的任务并清掉上次的输出、错误码与起止时间。
 * 同一任务已在 `queued` 时幂等返回。`succeeded`、`running` 与过期的快照都不可重试。
 */
export function retryDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  return withTransaction(db, (tx) => {
    const snapshot = readSnapshot(tx, projectId, timelineId.trim());
    if (isFailure(snapshot)) return snapshot;
    if (snapshot.value.stale) {
      return markStale(
        tx,
        context,
        snapshot.value.timeline,
        snapshot.value.staleReason ?? "source changed",
      );
    }
    const current = snapshot.value.timeline;
    if (current.status === "queued" && current.taskId === normalizedTaskId) {
      return domainSuccess(snapshot.value, [], { reused: true });
    }
    if (!["failed", "cancelled"].includes(current.status)) {
      return domainFailure("invalid_transition", `${current.status} timeline cannot retry`);
    }
    const transition = tx
      .update(deliveryTimelines)
      .set({
        status: "queued",
        taskId: normalizedTaskId,
        outputCandidateId: null,
        errorCode: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.id, current.id),
          eq(deliveryTimelines.status, current.status),
        ),
      )
      .run();
    if (transition.changes !== 1) {
      const concurrent = ownedTimeline(tx, projectId, current.id);
      if (concurrent?.status === "queued" && concurrent.taskId === normalizedTaskId) {
        const reused = readSnapshot(tx, projectId, current.id);
        return isFailure(reused) ? reused : domainSuccess(reused.value, [], { reused: true });
      }
      return domainFailure("version_conflict", "Delivery timeline changed while retrying", {
        retryable: true,
      });
    }
    traceWrite(context, "retry", current.id, "queued");
    return readSnapshot(tx, projectId, current.id);
  });
}

/** 一条字幕：区间 `[startMs, endMs)`，单位 ms，时间轴为成片时间线（含镜头偏移）。 */
export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

/** 毫秒 → SRT 时间戳 `HH:MM:SS,mmm`。 */
export function formatSrtTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) throw new Error("srt_timestamp_invalid");
  const total = Math.round(ms);
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)},${pad(total % 1000, 3)}`;
}

/**
 * 构造外挂 `.srt` 文本（D-309：不烧录，作为交付附件）。调用方按 UTF-8 写文件，不加 BOM。
 * cue 按开始时间排序后编号；文本内的空行折叠成换行（空行在 SRT 里表示 cue 结束）；
 * 去空白后为空的 cue 丢弃；区间非法（非有限、起点为负、终点不大于起点）抛 `srt_cue_invalid`。
 * 没有可输出的 cue 返回空串。
 */
export function buildSrt(cues: SubtitleCue[]): string {
  const blocks = cues
    .map((cue) => {
      if (
        !Number.isFinite(cue.startMs) ||
        !Number.isFinite(cue.endMs) ||
        cue.startMs < 0 ||
        cue.endMs <= cue.startMs
      ) {
        throw new Error("srt_cue_invalid");
      }
      const text = cue.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");
      return { ...cue, text };
    })
    .filter((cue) => cue.text.length > 0)
    .sort((a, b) => a.startMs - b.startMs)
    .map(
      (cue, index) =>
        `${index + 1}\n${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}\n${cue.text}`,
    );
  return blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`;
}

/** 台词时间轴间隔，数值是设计稿 D-309 的自评初值，样片校准后在此统一改。 */
const DIALOGUE_LEAD_MS = 300;
const DIALOGUE_GAP_MS = 250;
const DIALOGUE_SPEAKER_SWITCH_GAP_MS = 400;

/**
 * 台词按 TTS 实测时长排进镜头时间轴，产出对应的字幕 cue（与对白预混 stem 同一套间隔，保证口型 / 字幕 / 声音对齐）：
 * 第一句在镜头起点 + lead 开始，之后每句接在上一句结束 + gap 之后，说话人切换时 gap 加长；各句不重叠。
 * `startMs` 是镜头在成片时间线上的起点；`durationMs` 必须是 ffprobe 实测值，非正抛 `srt_cue_invalid`。
 */
export function layoutDialogueCues(input: {
  startMs: number;
  lines: Array<{ speaker: string; text: string; durationMs: number }>;
}): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  let cursor = input.startMs + DIALOGUE_LEAD_MS;
  let previousSpeaker: string | null = null;
  for (const line of input.lines) {
    if (!Number.isFinite(line.durationMs) || line.durationMs <= 0) {
      throw new Error("srt_cue_invalid");
    }
    if (previousSpeaker !== null) {
      cursor += line.speaker === previousSpeaker ? DIALOGUE_GAP_MS : DIALOGUE_SPEAKER_SWITCH_GAP_MS;
    }
    cues.push({ startMs: cursor, endMs: cursor + line.durationMs, text: line.text });
    cursor += line.durationMs;
    previousSpeaker = line.speaker;
  }
  return cues;
}

// ── 分层音频冻结与 stem 规划（D-417 / D-418）──────────────────────────────────────

/** 时间线条目 `audio` JSON 里冻结的分层音频；只存素材条目 / 媒体版本 id 与摆放，不存字节。 */
export interface TimelineAudioFreeze {
  /** 场景环境床；`offsetMs` 是床内读取偏移（按时间线累计时间连续读取）。 */
  ambient?: { entryId: string; mediaVersionId: string; offsetMs: number; gainDb: number };
  /** 一次性音效；`atMs` 相对条目起点。 */
  sfx: Array<{ entryId: string; mediaVersionId: string; atMs: number; gainDb: number }>;
  music?: {
    entryId: string;
    mediaVersionId: string;
    offsetMs: number;
    gainDb: number;
    fadeInMs: number;
    fadeOutMs: number;
  };
}

function requireText(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("timeline_audio_invalid");
  return value;
}

function requireNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("timeline_audio_invalid");
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("timeline_audio_invalid");
  }
  return value as Record<string, unknown>;
}

/**
 * 校验并规整冻结结构：sfx 按 `atMs`、`entryId` 排序，使同一规划恒得同一 JSON（进指纹的输入必须确定）。
 * 非法（缺字段、非有限数）抛 `timeline_audio_invalid`。
 */
export function normalizeTimelineAudioFreeze(freeze: TimelineAudioFreeze): TimelineAudioFreeze {
  const result: TimelineAudioFreeze = {
    sfx: freeze.sfx
      .map((item) => ({
        entryId: requireText(item.entryId),
        mediaVersionId: requireText(item.mediaVersionId),
        atMs: requireNumber(item.atMs),
        gainDb: requireNumber(item.gainDb),
      }))
      .sort((a, b) => a.atMs - b.atMs || a.entryId.localeCompare(b.entryId)),
  };
  if (freeze.ambient) {
    result.ambient = {
      entryId: requireText(freeze.ambient.entryId),
      mediaVersionId: requireText(freeze.ambient.mediaVersionId),
      offsetMs: requireNumber(freeze.ambient.offsetMs),
      gainDb: requireNumber(freeze.ambient.gainDb),
    };
  }
  if (freeze.music) {
    result.music = {
      entryId: requireText(freeze.music.entryId),
      mediaVersionId: requireText(freeze.music.mediaVersionId),
      offsetMs: requireNumber(freeze.music.offsetMs),
      gainDb: requireNumber(freeze.music.gainDb),
      fadeInMs: requireNumber(freeze.music.fadeInMs),
      fadeOutMs: requireNumber(freeze.music.fadeOutMs),
    };
  }
  return result;
}

/** 生成写入 `DeliveryTimelineItemInput.audio` 的 JSON；`audio` 本就参与源指纹，素材版本变化即指纹变化。 */
export function buildTimelineAudioJson(freeze: TimelineAudioFreeze): Record<string, unknown> {
  return normalizeTimelineAudioFreeze(freeze) as unknown as Record<string, unknown>;
}

/** 读回冻结的分层音频；没有 ambient / sfx / music 任何一项（空对象）返回 `null`。 */
export function parseTimelineAudioFreeze(
  audio: Record<string, unknown>,
): TimelineAudioFreeze | null {
  const hasSfx = Array.isArray(audio.sfx) && audio.sfx.length > 0;
  if (!audio.ambient && !audio.music && !hasSfx) return null;
  const parsed: TimelineAudioFreeze = {
    sfx: (Array.isArray(audio.sfx) ? audio.sfx : []).map((item) => {
      const record = asRecord(item);
      return {
        entryId: requireText(record.entryId),
        mediaVersionId: requireText(record.mediaVersionId),
        atMs: requireNumber(record.atMs),
        gainDb: requireNumber(record.gainDb),
      };
    }),
  };
  if (audio.ambient) {
    const record = asRecord(audio.ambient);
    parsed.ambient = {
      entryId: requireText(record.entryId),
      mediaVersionId: requireText(record.mediaVersionId),
      offsetMs: requireNumber(record.offsetMs),
      gainDb: requireNumber(record.gainDb),
    };
  }
  if (audio.music) {
    const record = asRecord(audio.music);
    parsed.music = {
      entryId: requireText(record.entryId),
      mediaVersionId: requireText(record.mediaVersionId),
      offsetMs: requireNumber(record.offsetMs),
      gainDb: requireNumber(record.gainDb),
      fadeInMs: requireNumber(record.fadeInMs),
      fadeOutMs: requireNumber(record.fadeOutMs),
    };
  }
  return normalizeTimelineAudioFreeze(parsed);
}

/** 一个时间线条目参与 stem 规划所需的最小信息：在成片时间线上的起点 / 长度与冻结的 `audio` JSON。 */
export interface TimelineStemItemInput {
  startMs: number;
  durationMs: number;
  audio: Record<string, unknown>;
}

/** 素材库媒体版本解析出的本地文件；解析不到返回 `null`。 */
export type ResolveSoundFile = (
  mediaVersionId: string,
) => { path: string; durationMs: number } | null;

/** 床 / 配乐在时间线上衔接的容差，ms（读取偏移取整误差）。 */
const STEM_CONTIGUITY_TOLERANCE_MS = 1;

interface LoopTail {
  item: StemItem;
  versionId: string;
}

/**
 * 把冻结的 `audio` 展开成两条 stem 的素材清单（D-416 / D-417 / D-419）：
 * `ambient` 含环境床与一次性音效（同一条 ambient stem），`music` 是配乐。
 * 床 / 配乐：相邻条目引用同一媒体版本且读取偏移正好衔接（`prev.offset + prev.duration ≡ next.offset`，
 * 按素材时长取模）时合并成一段，剪切点不重启、不做多余淡化；配乐合并后取首段淡入、末段淡出。
 * 场景切换处的床交叉淡化由调用方对 `ambient` 里的床再套 `withSceneCrossfade`（本函数不做，
 * 因为 sfx 与床混在一起，淡化只该作用于床）。素材文件解析不到的媒体版本 id 记入 `missing`，该素材不进清单。
 */
export function planTimelineStems(
  items: TimelineStemItemInput[],
  resolveFile: ResolveSoundFile,
): { ambient: StemItem[]; music: StemItem[]; missing: string[] } {
  const ambient: StemItem[] = [];
  const music: StemItem[] = [];
  const missing = new Set<string>();
  const lookup = (mediaVersionId: string) => {
    const file = resolveFile(mediaVersionId);
    if (!file) missing.add(mediaVersionId);
    return file;
  };
  let lastBed: LoopTail | null = null;
  let lastMusic: LoopTail | null = null;

  /** 与上一段衔接则并入上一段，返回新的「上一段」。 */
  const appendLoop = (
    target: StemItem[],
    previous: LoopTail | null,
    versionId: string,
    next: StemItem,
  ): LoopTail => {
    if (previous && previous.versionId === versionId) {
      const expected =
        ((previous.item.readOffsetMs ?? 0) + previous.item.durationMs) % next.fileDurationMs;
      const wanted = (next.readOffsetMs ?? 0) % next.fileDurationMs;
      const contiguous =
        previous.item.startMs + previous.item.durationMs === next.startMs &&
        Math.abs(expected - wanted) <= STEM_CONTIGUITY_TOLERANCE_MS;
      if (contiguous) {
        previous.item.durationMs += next.durationMs;
        previous.item.fadeOutMs = next.fadeOutMs;
        return previous;
      }
    }
    target.push(next);
    return { item: next, versionId };
  };

  for (const item of [...items].sort((a, b) => a.startMs - b.startMs)) {
    const freeze = parseTimelineAudioFreeze(item.audio);
    if (!freeze) {
      lastBed = null;
      lastMusic = null;
      continue;
    }
    const bedFile = freeze.ambient ? lookup(freeze.ambient.mediaVersionId) : null;
    if (freeze.ambient && bedFile) {
      lastBed = appendLoop(ambient, lastBed, freeze.ambient.mediaVersionId, {
        path: bedFile.path,
        fileDurationMs: bedFile.durationMs,
        startMs: item.startMs,
        durationMs: item.durationMs,
        loop: true,
        readOffsetMs: freeze.ambient.offsetMs,
        gainDb: freeze.ambient.gainDb,
      });
    } else {
      lastBed = null;
    }
    for (const shot of freeze.sfx) {
      const file = lookup(shot.mediaVersionId);
      if (!file) continue;
      ambient.push({
        path: file.path,
        fileDurationMs: file.durationMs,
        startMs: item.startMs + shot.atMs,
        durationMs: file.durationMs,
        gainDb: shot.gainDb,
      });
    }
    const musicFile = freeze.music ? lookup(freeze.music.mediaVersionId) : null;
    if (freeze.music && musicFile) {
      lastMusic = appendLoop(music, lastMusic, freeze.music.mediaVersionId, {
        path: musicFile.path,
        fileDurationMs: musicFile.durationMs,
        startMs: item.startMs,
        durationMs: item.durationMs,
        loop: true,
        readOffsetMs: freeze.music.offsetMs,
        gainDb: freeze.music.gainDb,
        fadeInMs: freeze.music.fadeInMs || undefined,
        fadeOutMs: freeze.music.fadeOutMs || undefined,
      });
    } else {
      lastMusic = null;
    }
  }
  return { ambient, music, missing: [...missing] };
}

/** 署名清单的一个条目；只有 `license.kind === "cc_by"` 的会被收录。 */
export interface SoundAttributionSource {
  entryId: string;
  title: string;
  license: { kind: string; attribution?: string };
}

/**
 * 汇总本次交付用到的 `cc_by` 素材署名（D-418），生成随成片交付的文本附件内容（UTF-8，调用方写文件）。
 * 按 `entryId` 去重、按标题排序；没有 `cc_by` 条目返回空串；`cc_by` 缺署名抛 `sound_attribution_missing`
 * （授权枚举要求 `cc_by` 必填署名，漏了说明库数据有问题，不能静默交付）。
 */
export function buildSoundAttributionText(entries: SoundAttributionSource[]): string {
  const unique = new Map<string, SoundAttributionSource>();
  for (const entry of entries) {
    if (entry.license.kind !== "cc_by") continue;
    if (!entry.license.attribution) throw new Error("sound_attribution_missing");
    unique.set(entry.entryId, entry);
  }
  if (unique.size === 0) return "";
  const lines = [...unique.values()]
    .sort((a, b) => a.title.localeCompare(b.title))
    .map((entry) => `- ${entry.title}: ${entry.license.attribution}`);
  return `Sound credits\n\n${lines.join("\n")}\n`;
}
