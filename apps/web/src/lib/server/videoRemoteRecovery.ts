/**
 * 远端视频生成的恢复循环：本地等待结束后接手，按 `remoteJobId` 继续查 provider，把晚到的结果落成
 * 候选并接回轨道状态。
 *
 * 数据通道：视频 worker 提交远端成功后写 `video_candidates`（远端 provider/model/jobId + 冻结输入
 * 指纹）→ 本模块按间隔扫可恢复候选 → 轮询 provider → `storeRemoteAsset` 落盘 → 候选 succeeded →
 * 满足条件时让轨道选中；候选变化经 `onCandidateChange` 发给项目变更流。
 * 判据：「远端可能还在跑」= 候选有 `remoteJobId`、state 属于 `RECOVERABLE_STATES`、`recoveryState`
 * 不是 `interrupted` 且 `recoverAfter` 已到，或 `submission_unknown` 已超过
 * `SUBMISSION_UNKNOWN_TIMEOUT_MS`；「远端结果拿不到」= provider 报 failed/cancelled/expired，或
 * succeeded 但结果链接重查后仍不可下载 / 被拒 / 超限（终态），或没有可下载的 URL（只标 blocked，
 * 下一轮再试）。
 * 轮询与超时：本地 task 超时或取消只表示本地不再等，不代表远端失败；晚到的成功按候选接入，不静默
 * 丢弃，也不覆盖用户后来选中或更新的版本。
 * 失败的用户可见后果：候选落到 failed/expired 后不再自动恢复，`recoveryState` 记 `ignored`，只能等
 * 用户重新生成；blocked 的候选按退避重试，轨道保持原来的选中态。
 * 重试分类（D-1114～D-1116）：
 * - 查询错误、瞬时下载失败、未预期异常算「查询中断类」，从首次失败起计窗口，退避前 10 分钟 30 s、
 *   之后 5 min，满 `RECOVERY_INTERRUPT_WINDOW_MS` 转 `interrupted` 并停止自动轮询，等用户重查或放弃；
 * - 下载 `link_expired`：同一轮立即重查原任务，拿到不同 URL 就再下载，仍过期累计
 *   `LINK_REFRESH_LIMIT` 次判 `expired`；`rejected` / `too_large` 直接判 failed；
 * - provider 定义不可见或凭证解析不到直接判 failed；非法 URL 与无 URL 落 blocked 继续重试；
 * - 所有终态都不调用结算。
 * 隔离：owner 由 `resolveOwnerIdForProject` 从候选所属项目反查，凭证按 owner 解析；解析不到就失败，
 * 不换别人的端点（D-024）。
 * @see docs/designs/2026-06-22-video-remote-result-recovery-design.md
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  type MuvkaDb,
  and,
  comfyApiFiles,
  eq,
  materializeForProvider,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import {
  AsyncJobPendingError,
  AsyncJobPollError,
  createAsyncJobTransport,
  isVendorVideoTransport,
  pollVendorVideoJob,
  providerBaseUrl,
} from "@muvka/providers";
import type { ProviderConfig } from "@muvka/shared";
import { GenerationSnapshotSchema, computeSnapshotCanonicalHash, newId, now } from "@muvka/shared";
import { desc, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  type ComfyReconcileResult,
  pollComfyJobResult,
  reconcileComfySubmission,
} from "./comfyClient";
import { settleRecoveredRequest } from "./commerce";
import { transitionTrackGeneration } from "./dataObjects/generationStateTransitions";
import { providerPolicyFetch } from "./outboundPolicy";
import {
  resolveOwnerIdForProject,
  resolveProviderConfigForOwner,
} from "./providerConfigResolution";
import { findVisibleProviderDefinition } from "./providerDefinitions";
import { hydrateProviderConfig } from "./secrets";
import { RemoteMediaDownloadError, storeRemoteAsset } from "./storage";
import { VideoIngestPostprocessError, finalizeVideoForIngest } from "./videoAudioPolicy";

type Candidate = typeof videoCandidates.$inferSelect;

/** 恢复入库前由宿主按镜头音轨策略（D-307）决定是否去掉模型音轨。 */
export type ShouldStripAudio = (candidate: Candidate) => boolean;
type Track = typeof videoTracks.$inferSelect;

/**
 * 会被恢复扫描挑中的候选状态：`remote_pending`（本地超时）与 `abandoned_pending`（用户取消）是
 * 主要来源；`generating` 也放进来，因为远端提交成功后本地行可能还停在这个状态。
 */
const RECOVERABLE_STATES = ["remote_pending", "abandoned_pending", "generating"];
/**
 * 恢复节奏，单位 ms：循环的 tick 间隔与轮询后写给候选的 `recoverAfter` 退避量都用它，
 * 没有配置项，改这里会同时改变扫描频率和重试间隔。
 */
const RECOVERY_INTERVAL_MS = 30_000;
/** 同一候选结果链接重查后仍过期的累计上限，达到即终态 `expired`。 */
export const LINK_REFRESH_LIMIT = 3;
/** 「查询中断类」失败持续多久转 `interrupted`（6 小时），覆盖一夜断网之外的短时故障。 */
export const RECOVERY_INTERRUPT_WINDOW_MS = 6 * 3_600_000;
/** 中断窗口里前 10 分钟用短退避。 */
const INTERRUPT_FAST_PHASE_MS = 10 * 60_000;
/** 不再自动轮询、等待用户处理的 `recoveryState`。 */
const HALTED_RECOVERY_STATES = ["interrupted", "abandoned"];

/** 查询中断窗口里的退避：前 10 分钟 30 s，之后 5 min。参数是已持续失败的毫秒数。 */
export function interruptBackoffMs(failingForMs: number): number {
  return failingForMs < INTERRUPT_FAST_PHASE_MS ? RECOVERY_INTERVAL_MS : 5 * 60_000;
}
const execFile = promisify(execFileCallback);

/**
 * 会输出原生音画（同一份 latent 解码出音频+视频）的 provider 家族。名单里的 provider 恢复时要用
 * ffprobe 确认结果里真的有音轨；这些家族的能力口径见 `packages/providers` 的契约测试
 * `generationContractMatrix.test.ts` 与各 provider 的 polling 实现，此处只按 provider id 前缀归类。
 */
const NATIVE_AUDIO_VIDEO_PROVIDERS = new Set(["minimax", "h3", "seedance", "byteplus", "ark"]);

/**
 * `submission_unknown` 候选的等待上限，单位 ms（5 分钟）：超过这段时间还没轮询到回执（或压根没有
 * `remoteJobId`），就不再等，转入 blocked 交人工处理。
 */
const SUBMISSION_UNKNOWN_TIMEOUT_MS = 300_000; // 5 分钟
/**
 * 无作业号的 ComfyUI `submission_unknown` 候选开始对账前的最短等待，单位 ms（2 分钟）：
 * 一次 `/prompt` 在途最多要 3 次 30 s 超时加退避，早于它对账可能撞上还没返回的提交，
 * 把「在途」误判成 absent。
 */
const SUBMISSION_RECONCILE_MIN_AGE_MS = 120_000;
/** 对账判定的记账标记；errorReason 里的 `absent=N` 是「连续 N 次确认网关里没有」。 */
const RECONCILING_MARKER = "[comfy_submission_reconciling]";
/** 连续确认几次 absent 才判「未受理」。 */
const ABSENT_CONFIRMATIONS = 2;

/**
 * 新建一条 `generating` 候选，作为一次远端生成的可追踪记录。
 *
 * `id` 由调用方生成：换个 id 就是另一条候选，重复插入同一 id 会撞主键。
 * `billingReference` 是派发时预留的那次计费的幂等引用（D-008），恢复结算靠它按原价结；
 * 不传就表示这次生成不走账本。
 */
export function createVideoGenerationCandidate(
  db: MuvkaDb,
  input: {
    id: string;
    projectId: string;
    trackId: string;
    taskId: string;
    /** 视频时长，单位秒；恢复结算按它计费。 */
    durationSec: number;
    generationSnapshotRef?: string | null;
    inputFingerprint?: string | null;
    /** 本次派发预留计费时用的幂等引用（D-008）。 */
    billingReference?: string;
    /** 创建时刻，epoch ms；缺省取当前时间。 */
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

/**
 * 记录一条对口型产物：文件已经在本地，直接写成 `succeeded` 候选，`origin` 标 `lipsync`。
 * 这类候选没有远端任务，恢复扫描不会碰它。返回新候选 id。
 */
export function recordVideoLipsyncCandidate(
  db: MuvkaDb,
  input: {
    projectId: string;
    trackId: string;
    taskId: string;
    filePath: string;
    /** 视频时长，单位秒。 */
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

/**
 * 把候选收成成功态并写文件路径。
 *
 * `remoteSubmitted` 为 false 时 `remoteState` 写 null——本地生成路径没有远端任务，别留一个假的
 * `succeeded` 远端态；同时把 `recoveryState` 归零、清掉错误原因。
 */
export function completeVideoCandidate(
  db: MuvkaDb,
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

/** 把候选置为失败终态，记下原因，并把 `remoteState` 一并写成 failed。 */
export function failVideoCandidate(db: MuvkaDb, candidateId: string, reason: string) {
  db.update(videoCandidates)
    .set({ state: "failed", errorReason: reason, remoteState: "failed" })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

/**
 * 删除候选行（轨删除、回滚等场景）。
 *
 * 行没了，远端晚到的结果就不会复活它：恢复扫描只处理存在的候选，找不到轨道时也会忽略。
 */
export function discardVideoCandidate(db: MuvkaDb, candidateId: string) {
  db.delete(videoCandidates).where(eq(videoCandidates.id, candidateId)).run();
}

/**
 * 把一次视频生成请求的冻结输入算成 sha256 指纹。
 *
 * 参与指纹的是 prompt（去首尾空白）、时长、模型、按序的引用材料哈希、是否要音频，以及载体身份
 * （mode/profileId/profileVersion/workflowHash）。空值一律归一成 `undefined` 再序列化，
 * 免得「没传」和「传了空串」算出两个指纹。指纹用来判断晚到的远端结果是不是属于当前输入。
 */
export function videoTrackInputFingerprint(input: {
  prompt: string;
  durationSec: number;
  model: string | null | undefined;
  /** 有序的引用材料哈希（reference/extend 模式）。 */
  referenceHashes?: readonly string[];
  /** 是否请求了音频生成。 */
  generateAudio?: boolean;
  /** 冻结的载体/profile 身份；变了就必须重新派发。 */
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
 * 从冻结的 `GenerationSnapshot` JSON 算输入指纹。
 *
 * 返回指纹；JSON 解析不了、schema 校验不过、或 `canonicalHash` 与实际内容不符时返回 `null`
 * （`null` = 快照不可信，不是「没有变化」）。引用材料先按 `order`、同 `order` 再按 `materialId`
 * 排序后取内容哈希，同一份引用集合不会因数组顺序不同算出两个指纹。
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

/**
 * 冻结请求的校验结论：`verified` 表示快照能解析、`canonicalHash` 对得上且指纹算得出；
 * `legacy_unverifiable` 表示这行没有冻结快照（老数据）；`snapshot_unverifiable` 表示有快照但
 * schema 或 hash 校验不过。后两种不阻断恢复，只在候选上留一条说明。
 */
export type FrozenSnapshotVerification =
  | { status: "verified"; canonicalHash: string; inputFingerprint: string }
  | { status: "legacy_unverifiable" }
  | { status: "snapshot_unverifiable" };

/** 只核对冻结请求本身，不读可变的轨道或资产行——恢复期间这些可能已被用户改过。 */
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

/**
 * 记下远端提交成功：provider/model/jobId、`remoteState = running`、提交与最近轮询时刻。
 *
 * 同时把 `recoveryState` 归零、清空 `recoverAfter`（下一轮扫描立刻可见），并用入参覆盖
 * `generationSnapshotRef`——传 undefined 时不改写，传 null 会把旧快照清掉，所以只在首次提交时调。
 */
export function markVideoRemoteSubmissionStarted(
  db: MuvkaDb,
  input: { candidateId: string; providerId: string; model: string },
): void {
  db.transaction((tx) => {
    const candidate = tx
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, input.candidateId))
      .get();
    if (!candidate?.taskId || !candidate.billingReference)
      throw new Error("video_submission_checkpoint_missing");
    const previous = tx
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(
        and(
          eq(videoCandidates.projectId, candidate.projectId),
          eq(videoCandidates.taskId, candidate.taskId),
          eq(videoCandidates.trackId, candidate.trackId),
          eq(videoCandidates.billingReference, candidate.billingReference),
          ne(videoCandidates.id, candidate.id),
          or(isNotNull(videoCandidates.remoteJobId), eq(videoCandidates.remoteState, "unknown")),
        ),
      )
      .get();
    if (previous)
      throw new AsyncJobPendingError(
        previous.id,
        "remote_receipt_exists: recover the existing shot checkpoint",
      );
    const timestamp = now();
    const changed = tx
      .update(videoCandidates)
      .set({
        state: "submission_unknown",
        remoteState: "unknown",
        recoveryState: "pending",
        remoteProviderId: input.providerId,
        remoteModel: input.model,
        remoteSubmittedAt: timestamp,
        lastPolledAt: timestamp,
      })
      .where(
        and(
          eq(videoCandidates.id, candidate.id),
          eq(videoCandidates.state, "generating"),
          isNull(videoCandidates.remoteJobId),
        ),
      )
      .run();
    if (changed.changes !== 1)
      throw new AsyncJobPendingError(
        candidate.id,
        "remote_receipt_exists: shot submission was already started",
      );
  });
}

/**
 * `/prompt` 已发出但没拿到回执（送达未确认）：候选保持 `submission_unknown`，只记下原因。
 * 与 {@link markVideoRemoteUnknownReceipt} 的区别是不转 `blocked`——恢复循环会按候选 id
 * 向网关对账，对账不出结论、超过 `SUBMISSION_UNKNOWN_TIMEOUT_MS` 才转人工。
 */
export function markVideoRemoteSubmissionUnconfirmed(
  db: MuvkaDb,
  input: { candidateId: string; reason: string },
): void {
  db.update(videoCandidates)
    .set({ errorReason: input.reason })
    .where(
      and(
        eq(videoCandidates.id, input.candidateId),
        eq(videoCandidates.state, "submission_unknown"),
      ),
    )
    .run();
}

/** 将提交前的未知检查点推进到已受理；迟到回执保留其他终态，不复活取消的候选。 */
export function markVideoRemoteSubmitted(
  db: MuvkaDb,
  input: {
    candidateId: string;
    taskId: string;
    providerId: string;
    model: string;
    remoteJobId: string;
    inputFingerprint: string;
    /** 提交前冻结的 GenerationSnapshot JSON。 */
    generationSnapshotRef?: string;
    /** 提交时刻，epoch ms；缺省取当前时间。 */
    timestamp?: number;
  },
): void {
  const timestamp = input.timestamp ?? now();
  const changed = db
    .update(videoCandidates)
    .set({
      state: sql`CASE WHEN ${videoCandidates.state} = 'submission_unknown' THEN 'generating' ELSE ${videoCandidates.state} END`,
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
  if (changed.changes !== 1)
    throw new AsyncJobPendingError(input.remoteJobId, "Remote receipt persistence failed");
}

/**
 * 本地不再等远端时把候选放进恢复队列：`remote_pending` = 本地超时，`abandoned_pending` = 用户取消。
 *
 * `remoteState` 仍是 running（远端可能确实还在跑），`recoverAfter` 置为当前时刻，下一轮扫描立刻接手；
 * 取消语义只影响自动选中，不影响是否继续回收。
 */
export function markVideoRemoteAwaitingRecovery(
  db: MuvkaDb,
  input: {
    candidateId: string;
    state: "remote_pending" | "abandoned_pending";
    reason: string;
    /** 标记时刻，epoch ms；缺省取当前时间。 */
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
 * provider 收了提交却没有给 `remoteJobId` 时，把候选置为 `blocked`。
 *
 * 没有 job id 就没法查询，这段候选永远不会进入轮询扫描，只能人工处理或重新排队。
 * 轨道状态不由这里改，由调用方另行 `transitionTrackGeneration`。
 */
export function markVideoRemoteUnknownReceipt(
  db: MuvkaDb,
  input: {
    candidateId: string;
    reason?: string;
    /** 标记时刻，epoch ms；缺省取当前时间。 */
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

/** 一轮恢复扫描的计数；每个被处理的候选恰好落进一个计数。 */
export interface VideoRemoteRecoveryResult {
  /** 本轮实际处理的候选数（两条扫描各自截断之后的和）。 */
  checked: number;
  /** 远端成功、结果已落盘的候选数。 */
  recovered: number;
  /** 远端仍在跑，下一轮继续查。 */
  pending: number;
  /** 终态失败或过期。 */
  failed: number;
  /** 缺 job id、结果没有 URL 或 URL 非法，等人工处理或下一轮重试。 */
  blocked: number;
  /** 轨道或候选已经不存在，远端结果直接丢弃。 */
  ignored: number;
}

/**
 * 跑一轮恢复扫描，返回本轮计数。
 *
 * 两条查询：有 `remoteJobId` 的候选（可恢复状态 + 超时的 `submission_unknown`，最多 `limit` 条，
 * 缺省 25），以及没有 `remoteJobId` 的 `submission_unknown`（最多 10 条）；超出的留到下一轮。
 * 轮询期间候选可能被用户取消或删除，所以每个候选在下载后还会重读一次再写结果。
 * 副作用：写 `video_candidates`、可能下载文件到本地、可能按原预留结算一次计费、可能让轨道选中候选；
 * 通过 `onCandidateChange` 通知调用方（pending 不通知，避免每轮都推变更）。
 */
export async function recoverVideoRemoteResults(
  db: MuvkaDb,
  options: {
    /** 本轮基准时刻，epoch ms；缺省取当前时间。 */
    nowMs?: number;
    /** 有 job id 的候选每轮处理上限，缺省 25。 */
    limit?: number;
    /** 候选状态变化回调；调用方用它发项目变更事件。 */
    onCandidateChange?: (event: { projectId: string; trackId: string }) => void;
    /** 向网关对账的实现；测试注入替身，缺省走真实的只读查询。 */
    reconcile?: typeof reconcileComfySubmission;
    /**
     * 对账判「未受理」后的重新入队回调（D-211/D-214）：参数是候选所属任务 id。
     * 由宿主接到任务中心的 `requeueAfterReconciledAbsent`；缺省不通知（任务保持失败，等用户重试）。
     */
    requeueTask?: (taskId: string) => void;
    /** 恢复入库前是否去掉模型音轨（D-307 按镜头音轨策略）；缺省不去。 */
    shouldStripAudio?: ShouldStripAudio;
  } = {},
): Promise<VideoRemoteRecoveryResult> {
  const timestamp = options.nowMs ?? now();
  // 先处理没有作业号的候选：对账命中的会在同一轮转成 remote_pending，随后被下面的常规扫描接手。
  const unknownResult = await processSubmissionUnknownRows(db, {
    timestamp,
    limit: options.limit ?? 10,
    reconcile: options.reconcile ?? reconcileComfySubmission,
    onCandidateChange: options.onCandidateChange,
    requeueTask: options.requeueTask,
  });

  // 扫描范围包含可恢复状态，以及超过等待上限的 submission_unknown；后者当前没有生产写入方，
  // 是给「provider 收了但没回执」预留的兜底分支。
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
      // submission_unknown 看等待上限：从上次轮询起算，超时才处理。
      if (row.state === "submission_unknown") {
        return (
          row.lastPolledAt != null && row.lastPolledAt + SUBMISSION_UNKNOWN_TIMEOUT_MS <= timestamp
        );
      }
      // interrupted / abandoned 等用户处理：不自动轮询。
      if (HALTED_RECOVERY_STATES.includes(row.recoveryState)) return false;
      // 其余状态看退避时刻；未设置表示立即可查。
      return row.recoverAfter == null || row.recoverAfter <= timestamp;
    })
    .slice(0, options.limit ?? 25);
  // rows 在对账之后才查（见函数开头），所以同一轮转成 remote_pending 的候选也在其中。

  const result: VideoRemoteRecoveryResult = {
    checked: rows.length + unknownResult.checked,
    recovered: 0,
    pending: unknownResult.pending,
    failed: unknownResult.failed,
    blocked: unknownResult.blocked,
    ignored: 0,
  };

  for (const row of rows) {
    // 逐行隔离：一个候选的未预期异常只落在它自己身上，不能挡住同批其余候选。
    let outcome: Awaited<ReturnType<typeof recoverOneVideoCandidate>>;
    try {
      outcome = await recoverOneVideoCandidate(db, row, timestamp, true, options.shouldStripAudio);
    } catch (error) {
      console.warn("[video-remote-recovery] candidate recovery failed", row.id, error);
      outcome = recordInterruptFailure(db, row, timestamp, {
        reason: `recovery_unexpected_error: ${errorMessage(error).slice(0, 200)}`,
        recoveryState: "blocked",
      });
    }
    result[outcome] += 1;
    // pending 不算真正的状态变化，不推变更事件。
    if (outcome !== "pending") {
      options.onCandidateChange?.({ projectId: row.projectId, trackId: row.trackId });
    }
  }
  return result;
}

/** 取 ComfyUI 候选的网关地址；候选不属于 ComfyUI（或解析不到）返回 null。口径同 `pollRemoteCandidate`。 */
function resolveComfyBaseUrlForCandidate(db: MuvkaDb, candidate: Candidate): string | null {
  const providerId = candidate.remoteProviderId;
  if (!providerId) return null;
  const ownerId = resolveOwnerIdForProject(db, candidate.projectId);
  const def = findVisibleProviderDefinition(db, ownerId, providerId);
  const resolved = resolveProviderConfigForOwner(db, providerId, ownerId);
  if (!def || !resolved || def.transport !== "comfyui") return null;
  const config = hydrateProviderConfig(resolved.config);
  return config.inputValues.baseUrl || def.endpoints.baseUrl || null;
}

/** errorReason 里已记的「连续 absent 次数」；没有对账记账返回 0。 */
function recordedAbsentCount(reason: string | null): number {
  if (!reason?.startsWith(RECONCILING_MARKER)) return 0;
  return Number(/absent=(\d+)/.exec(reason)?.[1] ?? 0);
}

/** 对账命中：写回作业号，候选转 `remote_pending` 交常规恢复轮询。 */
function markSubmissionFound(
  db: MuvkaDb,
  candidateId: string,
  promptId: string,
  timestamp: number,
): void {
  db.update(videoCandidates)
    .set({
      state: "remote_pending",
      remoteJobId: promptId,
      remoteState: "running",
      recoveryState: "pending",
      recoverAfter: null,
      errorReason: null,
      lastPolledAt: timestamp,
    })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

/** 连续确认网关里没有该提交：候选标「未受理」（failed + `remoteState = not_accepted`）。 */
function markSubmissionNotAccepted(
  db: MuvkaDb,
  candidateId: string,
  absent: number,
  timestamp: number,
): void {
  db.update(videoCandidates)
    .set({
      state: "failed",
      remoteState: "not_accepted",
      recoveryState: "none",
      recoverAfter: null,
      lastPolledAt: timestamp,
      errorReason: `[comfy_submission_not_delivered] The generation service has no submission with this id after ${absent} consecutive checks; it was not accepted.`,
    })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

/** 记一次 absent 并退避一个恢复周期（连续计数写在 errorReason 的对账标记里）。 */
function recordSubmissionAbsent(
  db: MuvkaDb,
  candidateId: string,
  absent: number,
  timestamp: number,
): void {
  db.update(videoCandidates)
    .set({
      recoverAfter: timestamp + RECOVERY_INTERVAL_MS,
      lastPolledAt: timestamp,
      errorReason: `${RECONCILING_MARKER} absent=${absent}`,
    })
    .where(eq(videoCandidates.id, candidateId))
    .run();
}

/** 回收续跑时对一条「无作业号、送达未确认」候选的对账结论。 */
export type ResumeReconcileVerdict =
  /** 网关里有：已写回作业号，调用方走常规恢复轮询，绝不重提。 */
  | "found"
  /** 连续两次确认没有：候选已标「未受理」，允许重提。 */
  | "not_accepted"
  /** 还没凑够两次 absent（或提交太新）：保持待确认，交恢复循环继续，不重提。 */
  | "pending"
  /** 对账不可用或不确定：候选已转 blocked 交人工，不重提。 */
  | "blocked";

/**
 * 回收续跑（D-214）时对无作业号的 `submission_unknown` 候选先对账再决定动作。
 *
 * 与恢复循环共用同一套记账：absent 要连续 {@link ABSENT_CONFIRMATIONS} 次（续跑这一次算一次，
 * 下一次由循环在一个恢复周期后补）；提交不满 {@link SUBMISSION_RECONCILE_MIN_AGE_MS} 不对账，
 * 避免把在途请求误判为 absent。与循环的差别：续跑要的是立刻的结论，所以 unknown、网关地址解析不到
 * （非 ComfyUI 或配置缺失）、对账抛错一律转 blocked 交人工——不退避等待，更不重提。
 * 候选不是「无作业号的 submission_unknown」时不写任何东西：已有作业号返回 found，其余返回 blocked。
 */
export async function reconcileUnconfirmedSubmissionForResume(
  db: MuvkaDb,
  candidateId: string,
  options: { nowMs?: number; reconcile?: typeof reconcileComfySubmission } = {},
): Promise<ResumeReconcileVerdict> {
  const timestamp = options.nowMs ?? now();
  const row = db.select().from(videoCandidates).where(eq(videoCandidates.id, candidateId)).get();
  if (!row) return "blocked";
  if (row.remoteJobId) return "found";
  if (row.state !== "submission_unknown") return "blocked";

  const baseUrl = resolveComfyBaseUrlForCandidate(db, row);
  if (!baseUrl) {
    markVideoRemoteUnknownReceipt(db, {
      candidateId,
      reason:
        "Cannot reconcile this submission with the generation service after the restart. Manual inspection required.",
      timestamp,
    });
    return "blocked";
  }
  const submittedAt = row.remoteSubmittedAt ?? row.lastPolledAt ?? timestamp;
  if (timestamp - submittedAt < SUBMISSION_RECONCILE_MIN_AGE_MS) return "pending";

  let verdict: ComfyReconcileResult;
  try {
    verdict = await (options.reconcile ?? reconcileComfySubmission)(baseUrl, row.id, {
      sinceMs: submittedAt,
    });
  } catch {
    verdict = { state: "unknown", reason: "reconcile_threw" };
  }
  if (verdict.state === "found") {
    markSubmissionFound(db, row.id, verdict.promptId, timestamp);
    return "found";
  }
  if (verdict.state === "absent") {
    const absent = recordedAbsentCount(row.errorReason) + 1;
    if (absent >= ABSENT_CONFIRMATIONS) {
      markSubmissionNotAccepted(db, row.id, absent, timestamp);
      return "not_accepted";
    }
    recordSubmissionAbsent(db, row.id, absent, timestamp);
    return "pending";
  }
  markVideoRemoteUnknownReceipt(db, {
    candidateId,
    reason: `Could not confirm whether the generation service received this submission (${verdict.reason}). Manual inspection required.`,
    timestamp,
  });
  return "blocked";
}

/**
 * 处理没有 `remoteJobId` 的 `submission_unknown` 候选（D-211）。
 *
 * ComfyUI 候选：提交满 `SUBMISSION_RECONCILE_MIN_AGE_MS` 后向网关按候选 id 对账——found 写回
 * promptId 转 `remote_pending`；absent 连续 `ABSENT_CONFIRMATIONS` 次（每次间隔一个恢复周期）
 * 才标「未受理」（`failed` + `remoteState = not_accepted`，供后续自动重提；本函数不重提、不动计费）；
 * unknown 或对账抛错：清零计数、退避重查，满 `SUBMISSION_UNKNOWN_TIMEOUT_MS` 仍 unknown 才转 blocked。
 * 其他 provider 没有对账能力，保持旧规则：从最近轮询起满上限直接转 blocked 交人工。
 */
async function processSubmissionUnknownRows(
  db: MuvkaDb,
  input: {
    timestamp: number;
    limit: number;
    reconcile: typeof reconcileComfySubmission;
    onCandidateChange?: (event: { projectId: string; trackId: string }) => void;
    requeueTask?: (taskId: string) => void;
  },
): Promise<{ checked: number; pending: number; failed: number; blocked: number }> {
  const { timestamp } = input;
  const out = { checked: 0, pending: 0, failed: 0, blocked: 0 };
  const rows = db
    .select()
    .from(videoCandidates)
    .where(
      and(isNull(videoCandidates.remoteJobId), eq(videoCandidates.state, "submission_unknown")),
    )
    .all();
  for (const row of rows) {
    if (out.checked >= input.limit) break;
    if (row.lastPolledAt == null) continue;
    const changed = () =>
      input.onCandidateChange?.({ projectId: row.projectId, trackId: row.trackId });
    const baseUrl = resolveComfyBaseUrlForCandidate(db, row);

    if (!baseUrl) {
      // 无对账能力：没有 job id 就查不了 provider，等够时间转人工。
      if (row.lastPolledAt + SUBMISSION_UNKNOWN_TIMEOUT_MS > timestamp) continue;
      out.checked += 1;
      markVideoRemoteUnknownReceipt(db, {
        candidateId: row.id,
        reason:
          "Submission accepted but no remote job ID returned after timeout. " +
          "Manual inspection required.",
        timestamp,
      });
      out.blocked += 1;
      changed();
      continue;
    }

    const submittedAt = row.remoteSubmittedAt ?? row.lastPolledAt;
    if (timestamp - submittedAt < SUBMISSION_RECONCILE_MIN_AGE_MS) continue;
    if (row.recoverAfter != null && row.recoverAfter > timestamp) continue;
    out.checked += 1;

    let verdict: ComfyReconcileResult;
    try {
      // client_id 就是候选 id（见 workers 的视频派发）；sinceMs 让对账能判断历史窗口是否覆盖提交时刻。
      verdict = await input.reconcile(baseUrl, row.id, { sinceMs: submittedAt });
    } catch {
      verdict = { state: "unknown", reason: "reconcile_threw" };
    }

    if (verdict.state === "found") {
      markSubmissionFound(db, row.id, verdict.promptId, timestamp);
      // 不在这里计数：它会被紧随其后的常规扫描当作 remote_pending 候选处理并计数。
      out.checked -= 1;
      changed();
      continue;
    }

    if (verdict.state === "absent") {
      const absent = recordedAbsentCount(row.errorReason) + 1;
      if (absent >= ABSENT_CONFIRMATIONS) {
        markSubmissionNotAccepted(db, row.id, absent, timestamp);
        out.failed += 1;
        changed();
        // 任务此前已因「待确认」结束为 failed：通知宿主把它重新入队一次（预算由任务中心管）。
        // 回调故障不得回滚候选标记，也不得让整轮扫描中断。
        if (row.taskId && input.requeueTask) {
          try {
            input.requeueTask(row.taskId);
          } catch (error) {
            console.warn("[video-remote-recovery] requeue after reconcile failed", error);
          }
        }
        continue;
      }
      recordSubmissionAbsent(db, row.id, absent, timestamp);
      out.pending += 1;
      continue;
    }

    // unknown：满上限才转人工，否则清零连续计数、退避重查。
    if (timestamp - submittedAt >= SUBMISSION_UNKNOWN_TIMEOUT_MS) {
      markVideoRemoteUnknownReceipt(db, {
        candidateId: row.id,
        reason: `Could not confirm whether the generation service received this submission (${verdict.reason}). Manual inspection required.`,
        timestamp,
      });
      out.blocked += 1;
      changed();
      continue;
    }
    db.update(videoCandidates)
      .set({
        recoverAfter: timestamp + RECOVERY_INTERVAL_MS,
        lastPolledAt: timestamp,
        errorReason: `${RECONCILING_MARKER} absent=0 (${verdict.reason})`,
      })
      .where(eq(videoCandidates.id, row.id))
      .run();
    out.pending += 1;
  }
  return out;
}

/**
 * 启动常驻恢复循环，返回停止函数。
 *
 * 用 `setTimeout` 串行自调度而不是 `setInterval`：一次扫描可能比间隔更久，串行保证不会叠着跑。
 * `running` 标志是额外护栏。tick 抛错只打日志，循环继续下一轮。返回的停止函数只置 `stopped`，
 * 不打断正在跑的那一轮（进程退出时允许最后一轮收尾）。
 */
export function startVideoRemoteRecoveryLoop(
  db: MuvkaDb,
  options: {
    /** tick 间隔，单位 ms；缺省 `RECOVERY_INTERVAL_MS`。 */
    intervalMs?: number;
    onCandidateChange?: (event: { projectId: string; trackId: string }) => void;
    /** 对账判「未受理」后的重新入队回调，见 {@link recoverVideoRemoteResults}。 */
    requeueTask?: (taskId: string) => void;
    /** 见 {@link recoverVideoRemoteResults}。 */
    shouldStripAudio?: ShouldStripAudio;
  } = {},
): () => void {
  const intervalMs = options.intervalMs ?? RECOVERY_INTERVAL_MS;
  let stopped = false;
  let running = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await recoverVideoRemoteResults(db, {
        onCandidateChange: options.onCandidateChange,
        requeueTask: options.requeueTask,
        shouldStripAudio: options.shouldStripAudio,
      });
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

/**
 * 处理一个候选：查一次远端，把结果落到候选与轨道上。返回的归类与
 * `VideoRemoteRecoveryResult` 的计数字段同名。
 *
 * 顺序：确认轨道还在（不在就 ignored，不复活已删对象）→ 缺 provider/jobId 就 block → 按候选所属项目
 * 反查 owner 与凭证轮询 → running 只更新退避时刻 → 失败/过期落终态 → 成功但没有可用 URL 就 block
 * 等下一轮 → 校验 URL 必须是 http(s) 且不带用户名密码 → 下载落盘（原生音画 provider 顺带查音轨）→
 * 重读轨道与候选（下载期间可能被取消或删除）→ 成功态（附核查备注）与轨道 transition recover 同事务
 * 落库（轨道还没有选中候选、也没有成功过时才推 recover）→ 事务外按原预留结算。
 */
async function recoverOneVideoCandidate(
  db: MuvkaDb,
  candidate: Candidate,
  timestamp: number,
  updateTrackLifecycle = true,
  shouldStripAudio?: ShouldStripAudio,
): Promise<RecoveryOutcome> {
  const track = db
    .select()
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, candidate.projectId), eq(videoTracks.id, candidate.trackId)),
    )
    .get();
  // 轨道已被删除：远端结果没有落点，标 ignored 留痕，绝不按候选把轨道建回来。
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
  // 扫描条件已经要求有 jobId，这里兜住脏数据；缺了就只能 block，不能猜着查。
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
  // 用候选自己记的 provider/model 查：远端任务是用当时那份提交的，不跟着轨道当前模型走。
  const ownerId = resolveOwnerIdForProject(db, candidate.projectId);
  let polled: PolledCandidate;
  try {
    polled = await pollRemoteCandidate(db, providerId, ownerId, candidate.remoteModel, remoteJobId);
  } catch (error) {
    if (!(error instanceof AsyncJobPollError)) throw error;
    // HTTP/网络查询失败无法证明远端失败。保留同一回执，按中断窗口退避后下一轮再查。
    return recordInterruptFailure(db, candidate, timestamp, { recoveryState: "pending" });
  }
  const notSucceeded = applyNonSuccessPoll(db, candidate, polled, timestamp);
  if (notSucceeded) return notSucceeded;
  // 成功但拿不到结果地址：标 blocked 等下一轮（可能是 provider 侧回执延迟或响应缺字段）。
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

  // provider 给的结果必须是可下载的 URL，不能是本地存储引用，也不能是长得像命令的字符串——
  // 否则 `storeRemoteAsset` 的本地路径快路径会把它当本地文件处理。
  const remoteResultUrl = parseRemoteResultUrl(polled.resultUrl);
  if (!remoteResultUrl) {
    blockCandidate(
      db,
      candidate.projectId,
      candidate.id,
      "Remote video returned an invalid URL.",
      timestamp,
    );
    return "blocked";
  }

  // 落盘远端结果；原生音画 provider（H3、Seedance 等）顺带确认音轨在不在。
  // 下载失败按 D-1114 分类处理：过期链接同轮重查，瞬时失败退避，被拒 / 超限判终态。
  let downloaded: Awaited<ReturnType<typeof storeRemoteAssetWithAudioValidation>>;
  try {
    downloaded = await storeRemoteAssetWithAudioValidation(
      db,
      remoteResultUrl,
      polled.allowedPrivateOrigins ?? [],
      polled.hasNativeAudio,
      candidate.id,
      candidate.projectId,
      timestamp,
    );
  } catch (error) {
    if (!(error instanceof RemoteMediaDownloadError)) throw error;
    const handled = await handleDownloadFailure(db, candidate, error, {
      providerId,
      ownerId,
      remoteJobId,
      failedUrl: remoteResultUrl,
      timestamp,
    });
    if (handled.outcome) return handled.outcome;
    downloaded = handled.downloaded;
  }
  const { filePath, audioMissing } = downloaded;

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
  // 取消可能和这次轮询抢跑：远端结果照样留成未选候选，但不能让它把用户取消过的轨道救活。
  const taskWasCancelled = currentCandidate.state === "abandoned_pending";

  // 身份核对只看冻结请求：可变的轨道 prompt、当前资产位置和刷新过的 URL token 都不参与。
  const frozen = verifyFrozenVideoSnapshot(candidate.generationSnapshotRef, {
    prompt: "",
    durationSec: candidate.durationSec,
    model: candidate.remoteModel,
  });
  const fingerprintMismatch =
    frozen.status === "verified" &&
    (!candidate.inputFingerprint || candidate.inputFingerprint !== frozen.inputFingerprint);

  // 入库后处理与首次入库共用同一个 owner（D-215）。失败时候选保持可恢复态并退避，
  // 绝不以未处理的文件写 succeeded；下一轮会重新下载并重试。
  const ingestScope = resolveIngestWholeTrack(db, currentCandidate);
  let postprocess: Awaited<ReturnType<typeof finalizeVideoForIngest>>;
  try {
    postprocess = await finalizeVideoForIngest({
      localPath: materializeForProvider(filePath),
      wholeTrack: ingestScope.wholeTrack,
      stripAudio: shouldStripAudio?.(currentCandidate) ?? false,
    });
  } catch (error) {
    if (!(error instanceof VideoIngestPostprocessError)) throw error;
    blockCandidate(db, candidate.projectId, candidate.id, error.message, timestamp);
    return "blocked";
  }

  // 把核不上的事实记进候选的 errorReason；这一列同时承担「成功但有备注」的说明。
  const recoveryNotes: string[] = [];
  if (postprocess.audioStripped && ingestScope.assumed) {
    recoveryNotes.push(
      "audio_policy_assumed_whole_track: shot layout unknown, treated as whole track.",
    );
  }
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

  // 结果落成成功候选；`errorReason` 只放备注（核不上的快照、缺音轨），不是失败。
  // 候选成功与轨道 recover 必须同事务提交：候选一旦置 succeeded 就永久离开 RECOVERABLE_STATES，
  // 中间崩溃不能让轨道还卡在 generating/blocked 而失去恢复入口。
  const shouldTransitionTrack =
    updateTrackLifecycle &&
    !taskWasCancelled &&
    !currentTrack.selectedCandidateId &&
    currentTrack.state !== "succeeded";
  db.transaction((tx) => {
    tx.update(videoCandidates)
      .set({
        state: "succeeded",
        filePath,
        remoteState: "succeeded",
        recoveryState: "recovered",
        recoveryFailingSince: null,
        linkRefreshCount: 0,
        errorReason: recoveryNotes.length > 0 ? recoveryNotes.join(" ") : null,
        lastPolledAt: timestamp,
      })
      .where(
        and(
          eq(videoCandidates.projectId, candidate.projectId),
          eq(videoCandidates.id, candidate.id),
        ),
      )
      .run();
    // 恢复出来的结果仍是未评估的候选：选哪个由候选选择流程按连续性质量证据决定，恢复只负责把轨道生命
    // 周期推到 recover，且不覆盖已有的人工/质量选择；用户取消过的轨道也不在这里被自动选中。
    if (shouldTransitionTrack) {
      transitionTrackGeneration(
        tx,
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
  });
  // 结算用原预留和原价，绝不按当前价重新报价（D-008）。账本写失败也不回滚媒体：候选保持已恢复，
  // 预留留在待人工对账。结算自身是「不回滚」语义，保持事务外。
  if (candidate.taskId && candidate.billingReference && candidate.durationSec > 0) {
    try {
      settleRecoveredRequest(db, candidate.billingReference, filePath, candidate.durationSec);
    } catch (error) {
      console.warn("[video-remote-recovery] billing settle failed", error);
    }
  }
  return "recovered";
}

type RecoveryOutcome = "recovered" | "pending" | "failed" | "blocked" | "ignored";
type PolledCandidate = Awaited<ReturnType<typeof pollRemoteCandidate>>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 比较结果链接是否同一个：去掉查询串（签名 token 每次都变）后的完整 URL。 */
function stripUrlQuery(url: string): string {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** 结果地址必须是不带凭证的 http(s) URL；不合格返回 null。 */
function parseRemoteResultUrl(raw: string): string | null {
  try {
    const resultUrl = new URL(raw);
    if (
      !["http:", "https:"].includes(resultUrl.protocol) ||
      resultUrl.username ||
      resultUrl.password
    ) {
      return null;
    }
    return resultUrl.toString();
  } catch {
    return null;
  }
}

/**
 * 记一次「查询中断类」失败（查询错误、瞬时下载失败、未预期异常）：首次失败写 `recoveryFailingSince`，
 * 按已持续时长退避；满 `RECOVERY_INTERRUPT_WINDOW_MS` 转 `interrupted` 并清空 `recoverAfter`，
 * 扫描不再拾起。`interrupted` 对外按 blocked 计数（等人处理）。
 */
function recordInterruptFailure(
  db: MuvkaDb,
  candidate: Candidate,
  timestamp: number,
  input: { reason?: string; recoveryState: "pending" | "blocked" },
): "pending" | "blocked" {
  const failingSince = candidate.recoveryFailingSince ?? timestamp;
  const failingFor = timestamp - failingSince;
  const interrupted = failingFor >= RECOVERY_INTERRUPT_WINDOW_MS;
  db.update(videoCandidates)
    .set(
      interrupted
        ? {
            recoveryState: "interrupted",
            errorReason: "remote_recovery_interrupted",
            recoveryFailingSince: failingSince,
            lastPolledAt: timestamp,
            recoverAfter: null,
          }
        : {
            recoveryState: input.recoveryState,
            ...(input.reason ? { errorReason: input.reason } : {}),
            recoveryFailingSince: failingSince,
            lastPolledAt: timestamp,
            recoverAfter: timestamp + interruptBackoffMs(failingFor),
          },
    )
    .where(
      and(eq(videoCandidates.projectId, candidate.projectId), eq(videoCandidates.id, candidate.id)),
    )
    .run();
  return interrupted ? "blocked" : input.recoveryState;
}

/**
 * 处理一次轮询的非成功结果：running 只更新退避并清空中断窗口；failed / cancelled / expired
 * 落供应商终态（`recoveryState = ignored`，不结算）。成功返回 null，交调用方取结果。
 */
function applyNonSuccessPoll(
  db: MuvkaDb,
  candidate: Candidate,
  polled: PolledCandidate,
  timestamp: number,
): "pending" | "failed" | null {
  const where = and(
    eq(videoCandidates.projectId, candidate.projectId),
    eq(videoCandidates.id, candidate.id),
  );
  if (polled.state === "running") {
    db.update(videoCandidates)
      .set({
        remoteState: "running",
        recoveryState: "pending",
        recoveryFailingSince: null,
        lastPolledAt: timestamp,
        recoverAfter: timestamp + RECOVERY_INTERVAL_MS,
      })
      .where(where)
      .run();
    return "pending";
  }
  if (polled.state === "succeeded") return null;
  // 终态失败：过期是 provider 的保留窗口过了，只记状态、不当成错误重试。
  db.update(videoCandidates)
    .set({
      state: polled.state === "expired" ? "expired" : "failed",
      remoteState: polled.state,
      recoveryState: "ignored",
      recoveryFailingSince: null,
      errorReason: polled.error ?? `Remote video job ${polled.state}`,
      lastPolledAt: timestamp,
    })
    .where(where)
    .run();
  return "failed";
}

/** 结果拿不到且重试无益：写失败 / 过期终态，`recoveryState = ignored`，不结算。 */
function finalizeUnavailableResult(
  db: MuvkaDb,
  candidate: Candidate,
  input: { state: "failed" | "expired"; reason: string; timestamp: number },
): "failed" {
  db.update(videoCandidates)
    .set({
      state: input.state,
      ...(input.state === "expired" ? { remoteState: "expired" } : {}),
      recoveryState: "ignored",
      recoveryFailingSince: null,
      errorReason: input.reason,
      lastPolledAt: input.timestamp,
      recoverAfter: null,
    })
    .where(
      and(eq(videoCandidates.projectId, candidate.projectId), eq(videoCandidates.id, candidate.id)),
    )
    .run();
  return "failed";
}

/** 非 `link_expired` 的下载失败分类：rejected / too_large 终态，transient 退避并计入中断窗口。 */
function settleNonExpiredDownloadFailure(
  db: MuvkaDb,
  candidate: Candidate,
  error: RemoteMediaDownloadError,
  timestamp: number,
): RecoveryOutcome {
  if (error.kind === "rejected") {
    return finalizeUnavailableResult(db, candidate, {
      state: "failed",
      reason: "remote_result_unavailable",
      timestamp,
    });
  }
  if (error.kind === "too_large") {
    return finalizeUnavailableResult(db, candidate, {
      state: "failed",
      reason: "remote_result_too_large",
      timestamp,
    });
  }
  return recordInterruptFailure(db, candidate, timestamp, {
    reason: `remote_result_download_transient: ${error.message.slice(0, 200)}`,
    recoveryState: "blocked",
  });
}

/**
 * 下载失败的分类处理（D-1115）。`link_expired`：同一轮立即重查一次原任务；查询失败走中断窗口，
 * 非成功终态走供应商终态，拿到与上次不同的 URL 就再下载一次（成功则返回新结果继续入库）；
 * 仍过期或 URL 相同则累计 `linkRefreshCount`，达到 `LINK_REFRESH_LIMIT` 判 `expired`，否则
 * blocked + 退避。返回 `outcome` 表示本候选本轮已处理完，否则返回重查后下载成功的结果。
 */
async function handleDownloadFailure(
  db: MuvkaDb,
  candidate: Candidate,
  error: RemoteMediaDownloadError,
  context: {
    providerId: string;
    ownerId: string | null;
    remoteJobId: string;
    failedUrl: string;
    timestamp: number;
  },
): Promise<
  | { outcome: RecoveryOutcome }
  | {
      outcome?: undefined;
      downloaded: Awaited<ReturnType<typeof storeRemoteAssetWithAudioValidation>>;
    }
> {
  const { timestamp } = context;
  if (error.kind !== "link_expired") {
    return { outcome: settleNonExpiredDownloadFailure(db, candidate, error, timestamp) };
  }

  let requeried: PolledCandidate;
  try {
    requeried = await pollRemoteCandidate(
      db,
      context.providerId,
      context.ownerId,
      candidate.remoteModel,
      context.remoteJobId,
    );
  } catch (pollError) {
    if (!(pollError instanceof AsyncJobPollError)) throw pollError;
    return {
      outcome: recordInterruptFailure(db, candidate, timestamp, { recoveryState: "pending" }),
    };
  }
  const notSucceeded = applyNonSuccessPoll(db, candidate, requeried, timestamp);
  if (notSucceeded) return { outcome: notSucceeded };
  const freshUrl = requeried.resultUrl ? parseRemoteResultUrl(requeried.resultUrl) : null;
  if (!freshUrl) {
    blockCandidate(
      db,
      candidate.projectId,
      candidate.id,
      requeried.resultUrl
        ? "Remote video returned an invalid URL."
        : "Remote video succeeded without a result URL.",
      timestamp,
    );
    return { outcome: "blocked" };
  }

  if (stripUrlQuery(freshUrl) !== stripUrlQuery(context.failedUrl)) {
    try {
      const downloaded = await storeRemoteAssetWithAudioValidation(
        db,
        freshUrl,
        requeried.allowedPrivateOrigins ?? [],
        requeried.hasNativeAudio,
        candidate.id,
        candidate.projectId,
        timestamp,
      );
      return { downloaded };
    } catch (retryError) {
      if (!(retryError instanceof RemoteMediaDownloadError)) throw retryError;
      if (retryError.kind !== "link_expired") {
        return { outcome: settleNonExpiredDownloadFailure(db, candidate, retryError, timestamp) };
      }
    }
  }

  const refreshCount = candidate.linkRefreshCount + 1;
  const where = and(
    eq(videoCandidates.projectId, candidate.projectId),
    eq(videoCandidates.id, candidate.id),
  );
  if (refreshCount >= LINK_REFRESH_LIMIT) {
    finalizeUnavailableResult(db, candidate, {
      state: "expired",
      reason: "remote_result_link_expired",
      timestamp,
    });
    db.update(videoCandidates).set({ linkRefreshCount: refreshCount }).where(where).run();
    return { outcome: "failed" };
  }
  blockCandidate(db, candidate.projectId, candidate.id, "remote_result_link_expired", timestamp);
  db.update(videoCandidates).set({ linkRefreshCount: refreshCount }).where(where).run();
  return { outcome: "blocked" };
}

/** 重查中断的候选：回到待轮询并清空计数；仅 `interrupted` 允许（D-1116）。 */
export function recheckVideoCandidateRecovery(
  db: MuvkaDb,
  input: { projectId: string; candidateId: string; nowMs?: number },
) {
  return applyInterruptedAction(db, input, (timestamp) => ({
    recoveryState: "pending",
    recoverAfter: timestamp,
    recoveryFailingSince: null,
    linkRefreshCount: 0,
    errorReason: null,
  }));
}

/** 放弃一个中断的候选：落 `failed` / `abandoned`，不再提供重查。 */
export function abandonVideoCandidateRecovery(
  db: MuvkaDb,
  input: { projectId: string; candidateId: string; nowMs?: number },
) {
  return applyInterruptedAction(db, input, () => ({
    state: "failed",
    recoveryState: "abandoned",
    recoverAfter: null,
    errorReason: "remote_recovery_abandoned",
  }));
}

/** 任务中心「远端结果」小节的数据：该任务最新一条候选的恢复进度；任务没有候选时为 null。 */
export interface VideoRemoteRecoveryView {
  candidateId: string;
  trackId: string;
  recoveryState: string;
  state: string;
  /** 诊断码（`errorReason` 是稳定码时返回，否则 null）。 */
  errorCode: string | null;
}

const STABLE_RECOVERY_CODES = new Set([
  "remote_result_link_expired",
  "remote_result_unavailable",
  "remote_result_too_large",
  "remote_recovery_interrupted",
  "remote_recovery_abandoned",
]);

/** 按 `videoCandidates.taskId` 取最新候选，供 `tasks/[taskId]` 路由附 `remoteRecovery`。 */
export function readVideoRemoteRecoveryView(
  db: MuvkaDb,
  input: { projectId: string; taskId: string },
): VideoRemoteRecoveryView | null {
  const row = db
    .select()
    .from(videoCandidates)
    .where(
      and(eq(videoCandidates.projectId, input.projectId), eq(videoCandidates.taskId, input.taskId)),
    )
    .orderBy(desc(videoCandidates.createdAt))
    .get();
  if (!row) return null;
  return {
    candidateId: row.id,
    trackId: row.trackId,
    recoveryState: row.recoveryState,
    state: row.state,
    errorCode:
      row.errorReason && STABLE_RECOVERY_CODES.has(row.errorReason) ? row.errorReason : null,
  };
}

/** 动作的共同前置：`candidate_not_found`（路由 404）与 `recovery_action_not_allowed`（路由 409）。 */
function applyInterruptedAction(
  db: MuvkaDb,
  input: { projectId: string; candidateId: string; nowMs?: number },
  patch: (timestamp: number) => Partial<typeof videoCandidates.$inferInsert>,
) {
  const timestamp = input.nowMs ?? now();
  return db.transaction((tx) => {
    const where = and(
      eq(videoCandidates.projectId, input.projectId),
      eq(videoCandidates.id, input.candidateId),
    );
    const candidate = tx.select().from(videoCandidates).where(where).get();
    if (!candidate) throw new Error("candidate_not_found");
    if (candidate.recoveryState !== "interrupted") throw new Error("recovery_action_not_allowed");
    return tx.update(videoCandidates).set(patch(timestamp)).where(where).returning().get();
  });
}

/**
 * 判断恢复出来的文件是不是整条轨的成片（去音轨只作用于整轨）。
 *
 * 依据是候选的 `billingReference`（`video:<taskId>:shot:<i>`）：同任务同轨的镜头候选多于一个说明是
 * 多镜头片段。引用缺失或格式不认识时判不出，按整轨处理（`assumed`），宁可静音也不漏。
 * 局限：多镜头任务中途失败、只创建过第一个镜头候选时，第一个镜头会被当成整轨。
 */
function resolveIngestWholeTrack(
  db: MuvkaDb,
  candidate: Candidate,
): { wholeTrack: boolean; assumed: boolean } {
  const reference = candidate.billingReference;
  if (!candidate.taskId || !reference || !reference.startsWith(`video:${candidate.taskId}:shot:`)) {
    return { wholeTrack: true, assumed: true };
  }
  const shotCandidates = db
    .select({ id: videoCandidates.id })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, candidate.projectId),
        eq(videoCandidates.trackId, candidate.trackId),
        eq(videoCandidates.taskId, candidate.taskId),
        sql`${videoCandidates.billingReference} like ${`video:${candidate.taskId}:shot:%`}`,
      ),
    )
    .all();
  return { wholeTrack: shotCandidates.length <= 1, assumed: false };
}

/** 旧 worker 重跑只查询自己持久化的候选，不扫描其他任务，也不创建新的远端作业。 */
export async function recoverVideoCandidateForTask(
  db: MuvkaDb,
  input: {
    candidateId: string;
    projectId: string;
    taskId: string;
    /** 见 {@link recoverVideoRemoteResults}。 */
    shouldStripAudio?: ShouldStripAudio;
  },
): Promise<"recovered" | "pending" | "failed" | "blocked" | "ignored"> {
  const candidate = db
    .select()
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.id, input.candidateId),
        eq(videoCandidates.projectId, input.projectId),
        eq(videoCandidates.taskId, input.taskId),
      ),
    )
    .get();
  if (!candidate) throw new Error("video_recovery_checkpoint_missing");
  if (candidate.state === "succeeded") return "recovered";
  if (["failed", "expired"].includes(candidate.state)) return "failed";
  if (candidate.state === "ignored") return "ignored";
  if (!candidate.remoteJobId || HALTED_RECOVERY_STATES.includes(candidate.recoveryState)) {
    return "blocked";
  }
  return recoverOneVideoCandidate(db, candidate, now(), false, input.shouldStripAudio);
}

/**
 * 向 provider 查一次远端任务，把各家状态归一成 running/succeeded/failed/cancelled/expired 与结果地址。
 *
 * 定义与凭证按「候选所属项目的 owner」重新解析（重启后也要用自己的 base URL、密钥和协议继续查）；
 * 解析不到定义或凭证时返回 failed，绝不复用别人的端点。按 transport 分三条：
 * `generic_async_job`（MiniMax/H3 云、Seedance/BytePlus/Ark）、厂商视频 transport、comfyui（本地
 * 工作流）。generic 查询故障由本模块保留回执退避，厂商 transport 按自身契约处理。
 * `hasNativeAudio` 是「结果里应有音轨」的预期，见各分支注释。
 */
async function pollRemoteCandidate(
  db: MuvkaDb,
  providerId: string,
  ownerId: string | null,
  model: string | null,
  remoteJobId: string,
): Promise<{
  state: "running" | "succeeded" | "failed" | "cancelled" | "expired";
  resultUrl?: string;
  error?: string;
  /** 结果里是否应有音轨（H3/Seedance 这类原生音画输出）。 */
  hasNativeAudio?: boolean;
  /** 允许下载结果的私有源站：provider 自己的 base URL 源站，与 workers.ts 的提交路径同口径。 */
  allowedPrivateOrigins?: string[];
}> {
  // 恢复要在重启后重读定义（D-010）：个人连接上的远端任务还在跑时，恢复必须用它自己的 base URL、
  // 密钥和协议继续；owner 已经看不到这个定义时判失败，而不是去查别人的端点。
  const def = findVisibleProviderDefinition(db, ownerId, providerId);
  const resolved = resolveProviderConfigForOwner(db, providerId, ownerId);
  if (!def || !resolved) {
    return { state: "failed", error: "Provider is not enabled for remote recovery." };
  }

  // provider id 可能带服务后缀（`minimax.hailuo` 之类），只拿第一段匹配原生音画家族名单。
  const providerFamily = providerId.split(".")[0]?.toLowerCase() ?? "";
  const isNativeAVProvider = NATIVE_AUDIO_VIDEO_PROVIDERS.has(providerFamily);

  // 凭证在这里脱敏（hydrate），连接测试结论字段对轮询无意义，显式置空。
  const providerConfig = {
    ...hydrateProviderConfig(resolved.config),
    lastTestAt: null,
    lastTestOk: null,
  } satisfies ProviderConfig;

  // 与 workers.ts / productionWorkerServices.ts 提交路径一致：结果只允许从 provider 自己的源站下载
  // （局域网网关、本地 ComfyUI 的源站是私网地址，不带白名单会被出站策略拒绝）。
  const modelDef = def.models.find((candidate) => candidate.modelName === model);
  const allowedPrivateOrigins: string[] = [];
  try {
    allowedPrivateOrigins.push(new URL(providerBaseUrl(def, providerConfig, modelDef)).origin);
  } catch {
    // base URL 不合法时不放行任何私有源站
  }

  if (def.transport === "generic_async_job") {
    // 通用异步任务 transport：MiniMax/H3 云任务和 Seedance/BytePlus/Ark 任务都走这里。
    const result = await createAsyncJobTransport(def, providerConfig, providerPolicyFetch).poll(
      remoteJobId,
    );
    return {
      ...result,
      // 恢复只关心「还在跑 / 已结束」：provider 的 queued 仍应继续轮询，不能落到 failed 分支。
      state: result.state === "queued" ? "running" : result.state,
      hasNativeAudio: isNativeAVProvider || result.hasNativeAudio,
      allowedPrivateOrigins,
    };
  }

  if (isVendorVideoTransport(def.transport)) {
    const result = await pollVendorVideoJob(def.transport, def, providerConfig, remoteJobId, {
      fetchImpl: providerPolicyFetch,
    });
    return {
      ...result,
      hasNativeAudio: isNativeAVProvider || result.hasNativeAudio,
      allowedPrivateOrigins,
    };
  }

  if (def.transport === "comfyui") {
    // 本地 ComfyUI：按 model ref（workflow 文件名）找出当时那份 workflow，再用 prompt id 查历史。
    const workflow = resolveComfyWorkflowForRecovery(db, model);
    const result = await pollComfyJobResult(
      providerConfig.inputValues.baseUrl || def.endpoints.baseUrl,
      workflow.json,
      remoteJobId,
    );
    return {
      ...result,
      // 这里对所有 comfyui 视频 workflow 都按「应有音轨」处理：H3 的 FL2VA/Ref2VA 从同一份
      // latent 解出音频和视频（能力声明见 packages/providers 的 H3 profile 契约测试），
      // 但非 H3 的本地视频 workflow 会被一并当成应有音轨。
      hasNativeAudio: true,
      allowedPrivateOrigins,
    };
  }

  return { state: "failed", error: "Provider transport is not recoverable." };
}

/**
 * 下载远端结果存进 `videos` 分类，并在 provider 会输出原生音画时校验结果里有没有音轨。
 *
 * `audioMissing` 只是备注，不改变结果可用性：文件照样落盘返回。
 * `hasNativeAudio` 为假时不校验，`audioValidated` 与 `audioMissing` 都是 false——`audioValidated`
 * 为 false 有两种可能：没校验，或校验了没找到音轨；看 `audioMissing` 才分得清。
 */
async function storeRemoteAssetWithAudioValidation(
  db: MuvkaDb,
  resultUrl: string,
  allowedPrivateOrigins: string[],
  hasNativeAudio: boolean | undefined,
  candidateId: string,
  projectId: string,
  timestamp: number,
): Promise<{ filePath: string; audioValidated: boolean; audioMissing: boolean }> {
  const filePath = await storeRemoteAsset(
    db,
    resultUrl,
    "videos",
    undefined,
    allowedPrivateOrigins,
  );

  if (!hasNativeAudio) {
    return { filePath, audioValidated: false, audioMissing: false };
  }

  // 原生音画 provider 的结果应当带音轨；缺了就是 provider 给了纯视频，记下来。
  try {
    const { audioValidated, audioMissing } = await validateAudioTrack(
      filePath,
      candidateId,
      timestamp,
    );
    return { filePath, audioValidated, audioMissing };
  } catch {
    // 兜底：校验抛错时按「缺音轨」处理，宁可提示也不静默通过。
    return { filePath, audioValidated: false, audioMissing: true };
  }
}

/**
 * 用 ffprobe 看文件里有没有音频流：`-select_streams a:0` 只挑第一条音频流，
 * `-show_entries stream=index` 的输出非空就说明有。
 *
 * 命令 10 秒超时、Windows 下隐藏窗口。探针跑不起来（未安装、文件读不了）时返回两个 false，
 * 按「无法判定」跳过——不把它误报成缺音轨。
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
    // ffprobe 没装或文件读不了：跳过校验，不写成「缺音轨」。
    return { audioValidated: false, audioMissing: false };
  }
}

/**
 * 把候选标成 `blocked` 并推迟下一次轮询，用于「这次拿不到可用结果，但值得过会儿再试」的情况。
 *
 * 故意不改 `state`：候选仍留在可恢复状态里，下一轮扫描会重新轮询，等 provider 侧把 URL 补上或
 * 换一个可下载地址。
 */
function blockCandidate(
  db: MuvkaDb,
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

/**
 * 找出恢复轮询要用的 ComfyUI workflow JSON：优先按 model ref 里的 `comfyui-video:<id>` 定位，
 * 找不到就退回最近创建的 `kind = "video"` workflow；一条都没有时抛错。
 */
function resolveComfyWorkflowForRecovery(db: MuvkaDb, modelRef?: string | null): { json: string } {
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
