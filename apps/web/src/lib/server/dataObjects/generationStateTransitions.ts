/**
 * 生成状态机的唯一入口：资产、分镜、视频轨、图片流四种目标的状态迁移，以及提交前的快照冻结。
 *
 * 谁在调：任务创建（`queue`/`retry`）、worker（`start`/`succeed`/`fail`）、取消与中断
 * （`cancel`/`interrupt`）、远端恢复（`recover`/`block`）。别处不要直接改这些状态列。
 * 不变量：
 *   1. 迁移必须命中规则表的 `from`，否则 `invalid_transition`；并发改动报同一个错并带 `retryable: true`；
 *   2. 已处于目标状态按幂等返回（`reused: true`），不发 `ProjectChange`；
 *   3. 更新条件带「项目 + id + 旧状态」，用 compare-and-set 挡住并发写者；
 *   4. `succeed`/`recover` 清空上一次的错误原因；`cancel`/`interrupt` 不覆盖已有人工选择的候选。
 * 快照：提交远端前用 {@link freezeTrackGenerationSnapshot} 冻结参数；恢复读冻结快照，不读当前轨道行。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件按表变量迁移 assets/derivedAssets/storyboards/videoTracks/imageFlows 的状态，
 * 是这些状态列的唯一写入口，注释里不得出现调用形态的表写入。
 */
import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  imageFlows,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  type GenerationMode,
  type GenerationSnapshot,
  type MaterialSemanticRole,
  type SnapshotContinuity,
  computeSnapshotCanonicalHash,
  now,
  projectChange,
  withAssetProvenance,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

/** 状态库只用到读取与更新；调用方传完整 db 或事务均可。 */
type GenerationDb = Pick<MarkArtLandDb, "select" | "update">;

/** 资产侧的动作集合；每种动作在 {@link rule} 里对应一条迁移。 */
export type AssetGenerationAction =
  | "queue"
  | "retry"
  | "start"
  | "succeed"
  | "fail"
  | "cancel"
  | "interrupt";
/** 迁移目标：资产与衍生资产共用迁移表，表名按 `kind` 选。 */
type Target = { kind: "asset" | "derived_asset"; id: string };

/** 资产/衍生资产的状态迁移表：`from` 是允许的来源状态，`to` 是目标状态。 */
const rule: Record<AssetGenerationAction, { from: string[]; to: string }> = {
  queue: { from: ["idle", "failed", "succeeded"], to: "queued" },
  retry: { from: ["failed", "idle"], to: "queued" },
  start: { from: ["queued"], to: "generating" },
  succeed: { from: ["generating"], to: "succeeded" },
  // `queued` 也是合法来源（与下面的 `mediaRule` 一致）：worker 可能在走到 `start` 之前就失败
  // （没有关联对象、行被删、提示词为空、provider 解析不出来）。不允许这条迁移的话，行会永远停在
  // `queued`，而任务已经显示失败——卡片显示「排队中」且没有可操作的错误。
  fail: { from: ["queued", "generating"], to: "failed" },
  cancel: { from: ["queued", "generating"], to: "idle" },
  interrupt: { from: ["queued", "generating"], to: "idle" },
};

/**
 * 迁移资产或衍生资产的生成状态。
 *
 * 可选载荷只在显式传入时写入：`errorReason` 传 `undefined` 不覆盖旧值，`generatedImagePath` 同理。
 * `succeed` 清空 `errorReason`，并给资产行的 `structured` 打上 `synthesized` 来源标记（衍生资产无此步）；
 * 只有资产表有 `updatedAt` 列，衍生资产分支不写它。
 * 失败语义：`not_found`（目标不存在或不属于本项目）、`invalid_transition`（来源状态不允许，或并发改动时
 * 带 `retryable: true`）、`operation_failed`（迁移后读不回行）。
 */
export function transitionAssetGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  target: Target,
  action: AssetGenerationAction,
  payload: { errorReason?: string | null; generatedImagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const table = target.kind === "asset" ? assets : derivedAssets;
  const current = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, target.id)))
    .get();
  if (!current) return domainFailure("not_found", "Generation target not found");
  const transition = rule[action];
  if (current.generationState === transition.to)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.generationState)) {
    return domainFailure("invalid_transition", `${current.generationState} cannot ${action}`, {
      details: { currentState: current.generationState, action },
    });
  }
  const values = {
    generationState: transition.to,
    ...(payload.errorReason !== undefined
      ? { errorReason: payload.errorReason }
      : action === "succeed"
        ? { errorReason: null }
        : {}),
    ...(payload.generatedImagePath !== undefined
      ? { generatedImagePath: payload.generatedImagePath }
      : {}),
    ...(target.kind === "asset" && action === "succeed"
      ? {
          structured: withAssetProvenance(
            (current as typeof assets.$inferSelect).structured,
            "synthesized",
          ),
        }
      : {}),
    ...(target.kind === "asset" ? { updatedAt: now() } : {}),
  };
  const updated = db
    .update(table)
    .set(values)
    .where(
      and(
        eq(table.projectId, projectId),
        eq(table.id, target.id),
        eq(table.generationState, current.generationState),
      ),
    )
    .run();
  if (updated.changes === 0)
    return domainFailure("invalid_transition", "Generation state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(table)
    .where(and(eq(table.projectId, projectId), eq(table.id, target.id)))
    .get();
  if (!value)
    return domainFailure("operation_failed", "Generation target disappeared after transition");
  return domainSuccess(value, [
    projectChange(target.kind === "asset" ? "assets" : "derived_assets", {
      projectId,
      objectId: target.id,
    }),
  ]);
}

/** 媒体侧的动作集合；分镜、视频轨与图片流共用，其中 `recover`/`block` 目前只有视频轨使用。 */
export type MediaGenerationAction =
  | "queue"
  | "retry"
  | "start"
  | "succeed"
  | "fail"
  | "cancel"
  | "interrupt"
  | "recover"
  | "block";
/** 分镜、视频轨与图片流共用的迁移表；`recover`/`block` 是视频轨专用的两个分支。 */
const mediaRule: Record<MediaGenerationAction, { from: string[]; to: string }> = {
  queue: { from: ["idle", "failed", "succeeded"], to: "queued" },
  retry: { from: ["failed", "idle"], to: "queued" },
  start: { from: ["idle", "queued"], to: "generating" },
  succeed: { from: ["generating"], to: "succeeded" },
  fail: { from: ["queued", "generating"], to: "failed" },
  cancel: { from: ["queued", "generating"], to: "idle" },
  interrupt: { from: ["queued", "generating"], to: "idle" },
  // 已选中的成功候选本身就是恢复信号：即使上一次远端尝试把轨道留在 blocked 或 expired 也要允许恢复。
  recover: { from: ["idle", "failed", "blocked", "expired", "generating"], to: "succeeded" },
  // 远端接受了任务却没回 jobId（回执不明）。轨道置为 blocked——没法轮询，也不允许盲重试。
  block: { from: ["generating"], to: "blocked" },
};

/**
 * 迁移分镜的图片生成状态（`storyboards.generationState`）。
 *
 * 传入 `imagePath` 时同时把 `needsImageGeneration` 置 false：已经有图就不必再生成。
 * `succeed`/`recover` 清空 `failureReason`。错误语义同 {@link transitionAssetGeneration}，
 * 但这里读不回行时名称为分镜。
 */
export function transitionStoryboardGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { failureReason?: string | null; imagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Storyboard not found");
  const transition = mediaRule[action];
  if (current.generationState === transition.to)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.generationState))
    return domainFailure("invalid_transition", `${current.generationState} cannot ${action}`);
  const values = {
    generationState: transition.to,
    ...(payload.failureReason !== undefined
      ? { failureReason: payload.failureReason }
      : action === "succeed" || action === "recover"
        ? { failureReason: null }
        : {}),
    ...(payload.imagePath !== undefined
      ? { imagePath: payload.imagePath, needsImageGeneration: false }
      : {}),
    updatedAt: now(),
  };
  const result = db
    .update(storyboards)
    .set(values)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        eq(storyboards.id, id),
        eq(storyboards.generationState, current.generationState),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Storyboard state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Storyboard disappeared after transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}

/**
 * 迁移视频轨状态（`videoTracks.state`）。
 *
 * 已在目标状态且没有新的 `selectedCandidateId` 时按幂等返回；已在目标状态但带了候选 id 时继续执行，
 * 只更新选择而不做状态迁移。`cancel`/`interrupt` 不覆盖已有人工选择的候选，只有显式传入才写。
 * 提交远端后的 `remoteJobId` 与 `generationSnapshotRef` 都在提交时就写进来，供后续轮询与恢复。
 */
export function transitionTrackGeneration(
  db: GenerationDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: {
    failureReason?: string | null;
    selectedCandidateId?: string | null;
    /** 冻结的 GenerationSnapshot JSON，提交远端之前生成。 */
    generationSnapshotRef?: string | null;
    /** 提交时立即保存的远端 job id，用于轮询。 */
    remoteJobId?: string | null;
  } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Video track not found");
  const transition = mediaRule[action];
  if (current.state === transition.to && payload.selectedCandidateId === undefined)
    return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.state) && current.state !== transition.to)
    return domainFailure("invalid_transition", `${current.state} cannot ${action}`);

  const values = {
    state: transition.to,
    ...(payload.failureReason !== undefined
      ? { failureReason: payload.failureReason }
      : action === "succeed" || action === "recover"
        ? { failureReason: null }
        : {}),
    // cancel/interrupt 不得覆盖已有人工选择：只有显式传入才写 selectedCandidateId。
    ...(payload.selectedCandidateId !== undefined
      ? { selectedCandidateId: payload.selectedCandidateId }
      : {}),
    ...(payload.generationSnapshotRef !== undefined
      ? { generationSnapshotRef: payload.generationSnapshotRef }
      : {}),
    ...(payload.remoteJobId !== undefined ? { remoteJobId: payload.remoteJobId } : {}),
    updatedAt: now(),
  };
  const result = db
    .update(videoTracks)
    .set(values)
    .where(
      and(
        eq(videoTracks.projectId, projectId),
        eq(videoTracks.id, id),
        eq(videoTracks.state, current.state),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Video track state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Video track disappeared after transition");
  return domainSuccess(value, [projectChange("video_tracks", { projectId, objectId: id })]);
}

/**
 * 图片流（`imageFlows.state`）也走 {@link mediaRule}。
 *
 * 在这之前 worker 与取消处理是裸更新语句直接写 `imageFlows.state`：没有来源状态校验、没有乐观并发保护，
 * worker 那处条件里还缺 projectId——它是四种图片目标里唯一不归本模块管的一个，所以补成了迁移入口。
 */
export function transitionImageFlowGeneration(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { errorReason?: string | null; resultImagePath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(imageFlows)
    .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Image flow not found");
  const transition = mediaRule[action];
  if (current.state === transition.to) return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.state))
    return domainFailure("invalid_transition", `${current.state} cannot ${action}`);
  const values = {
    state: transition.to,
    ...(payload.errorReason !== undefined
      ? { errorReason: payload.errorReason }
      : action === "succeed" || action === "recover"
        ? { errorReason: null }
        : {}),
    ...(payload.resultImagePath !== undefined ? { resultImagePath: payload.resultImagePath } : {}),
  };
  const result = db
    .update(imageFlows)
    .set(values)
    .where(
      and(
        eq(imageFlows.projectId, projectId),
        eq(imageFlows.id, id),
        eq(imageFlows.state, current.state),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Image flow state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(imageFlows)
    .where(and(eq(imageFlows.projectId, projectId), eq(imageFlows.id, id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Image flow disappeared after transition");
  return domainSuccess(value, []);
}

/**
 * 迁移分镜的配音状态（`storyboards.audioState`）。
 *
 * 与图片状态各走各的列，用同一张 {@link mediaRule} 表；传入 `audioPath` 时写入路径，
 * `succeed`/`recover` 清空 `audioError`。成功时发 `storyboards` 变更。
 */
export function transitionStoryboardAudio(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  action: MediaGenerationAction,
  payload: { audioError?: string | null; audioPath?: string } = {},
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Storyboard not found");
  const transition = mediaRule[action];
  if (current.audioState === transition.to) return domainSuccess(current, [], { reused: true });
  if (!transition.from.includes(current.audioState))
    return domainFailure("invalid_transition", `${current.audioState} cannot ${action}`);
  const values = {
    audioState: transition.to,
    ...(payload.audioError !== undefined
      ? { audioError: payload.audioError }
      : action === "succeed" || action === "recover"
        ? { audioError: null }
        : {}),
    ...(payload.audioPath !== undefined ? { audioPath: payload.audioPath } : {}),
    updatedAt: now(),
  };
  const result = db
    .update(storyboards)
    .set(values)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        eq(storyboards.id, id),
        eq(storyboards.audioState, current.audioState),
      ),
    )
    .run();
  if (result.changes === 0)
    return domainFailure("invalid_transition", "Storyboard audio state changed concurrently", {
      retryable: true,
    });
  const value = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
    .get();
  if (!value)
    return domainFailure("operation_failed", "Storyboard disappeared after audio transition");
  return domainSuccess(value, [projectChange("storyboards", { projectId, objectId: id })]);
}

// ── 快照冻结 ───────────────────────────────────────────────────────────────
// 提交时冻结生成参数：远端恢复读同一份冻结上下文，不重读当前轨道参数（那可能已经变了）。
// ───────────────────────────────────────────────────────────────────────────

/** 冻结一条视频轨快照所需的输入；字段与 `GenerationSnapshot` 的投影一一对应。 */
export interface FreezeTrackSnapshotInput {
  snapshotId: string;
  /** 生成模式，决定 provider 侧走哪条提交路径。 */
  mode: GenerationMode;
  planId: string;
  /** 规划版本号；与 planId 一起构成 `planRef`。 */
  planRevision: number;
  groupId: string;
  profileId: string;
  profileVersion: number;
  adapter: string;
  skillRef?: string;
  /** 生成时所用 workflow 的内容 hash，用于判断 workflow 是否被换过。 */
  workflowHash?: string;
  track: {
    prompt: string;
    /** 缺省即不发送负向提示（不是发空串）。 */
    negativePrompt?: string;
    /** 时长，单位秒；换算成毫秒与整数秒写入快照，见 {@link freezeTrackGenerationSnapshot}。 */
    durationSec: number;
    /** null = 未指定，由 provider 默认模型处理。 */
    model: string | null;
    /** null = 未指定分辨率。 */
    resolution: string | null;
    /** null = 未指定画幅。 */
    aspectRatio: string | null;
    /** 随机种子；null = 由 provider 决定。 */
    seed?: string | null;
    /** 是否请求同时生成音频。 */
    generateAudio: boolean;
    references: Array<{
      materialId: string;
      /** 材料内容 hash，用于校验引用没被替换。 */
      contentHash: string;
      semanticRole: MaterialSemanticRole;
      providerRole?: string;
      /** 关联主体 id；写入快照前排序，保证同一集合得到同一 hash。 */
      subjectIds?: string[];
      /** 引用在提示词里的次序。 */
      order: number;
    }>;
  };
  /** 调用方有规划器决定时附上的 D-009 覆盖证明。 */
  continuity?: SnapshotContinuity;
}

/**
 * 把输入参数拼成冻结的 GenerationSnapshot JSON 字符串。
 *
 * 快照在提交远端之前生成，存到候选（与轨道）的 `generationSnapshotRef`，恢复时按它重建提交上下文，
 * 不再读当前轨道行。时长只在这里换算：毫秒取整写 `targetDurationMs`，秒取整写 `providerDurationSec`。
 *
 * 缺失的可选字段一律**省略键**，不写成 `undefined`：canonical 投影把值为 `undefined` 的自有键渲染成
 * `null`，而 `JSON.stringify` 会丢掉同一个键——那样写出的正文重算不出它自己序列化体的哈希，
 * `verifyFrozenVideoSnapshot` 会对每个没有负向提示或没有 provider 角色的请求报 `snapshot_unverifiable`。
 * canonical 投影与序列化体必须一致，hash 比较本身保持原有严格度。
 * `frameCount` 固定 null：本仓库不按帧数提交，保留该键以对齐 GenerationSnapshot 形状。
 */
export function freezeTrackGenerationSnapshot(input: FreezeTrackSnapshotInput): string {
  const snapshot: GenerationSnapshot = {
    snapshotId: input.snapshotId,
    mode: input.mode,
    planRef: { planId: input.planId, revision: input.planRevision },
    groupId: input.groupId,
    profileRef: { profileId: input.profileId, profileVersion: input.profileVersion },
    adapter: input.adapter,
    ...(input.skillRef ? { skillRef: input.skillRef } : {}),
    ...(input.workflowHash ? { workflowHash: input.workflowHash } : {}),
    prompt: {
      stage: "creative_instruction",
      final: input.track.prompt,
      ...(input.track.negativePrompt ? { negative: input.track.negativePrompt } : {}),
    },
    parameters: {
      targetDurationMs: Math.round(input.track.durationSec * 1000),
      providerDurationSec: Math.round(input.track.durationSec),
      resolution: input.track.resolution ?? null,
      aspectRatio: input.track.aspectRatio ?? null,
      seed: input.track.seed ?? null,
      generateAudio: input.track.generateAudio,
      frameCount: null,
    },
    references: input.track.references.map((ref) => ({
      materialId: ref.materialId,
      contentHash: ref.contentHash,
      semanticRole: ref.semanticRole,
      ...(ref.providerRole ? { providerRole: ref.providerRole } : {}),
      ...(ref.subjectIds ? { subjectIds: [...ref.subjectIds].sort() } : {}),
      order: ref.order,
    })),
    ...(input.continuity ? { continuity: input.continuity } : {}),
    canonicalHash: "",
  };
  snapshot.canonicalHash = computeSnapshotCanonicalHash(snapshot);
  return JSON.stringify(snapshot);
}
