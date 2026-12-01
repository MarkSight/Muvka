/**
 * 候选媒体的登记、连续性质量门与选中决定的 owner。
 *
 * 数据通道：生成 worker / 关键帧与候选回填 / 维护流程 → 本模块 → `media_candidates` 行；
 * 选中后把结果投影回目标行的镜像字段（`assets.generatedImagePath`、`storyboards.imagePath` 等）。
 * 前端候选卡片、连续性视图与交付门读这里返回的门证据。
 * 边界：不产媒体字节、不跑质量评估（评估归 `continuityQualityEvaluator.ts`），
 * 只把评估结果绑成证据并裁决「能不能选」。
 * 不变量：
 *   1. 同一 (projectId, targetKind, targetId, mediaKind) 最多一条 `selected`；
 *      选中在一个事务里先清旧再写新，重建时按 `selectedAt` 倒序取最新一条；
 *   2. 连续性管理的候选（带 `generationSnapshotRef`）必须过门才可选，门不过只能由人显式确认覆盖；
 *   3. 证据绑定候选字节 + 冻结快照 + 策略/证据版本，任一变化都让旧证据失效而不是继续沿用。
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  dataRoot,
  derivedAssets,
  imageFlows,
  materializeForProvider,
  mediaCandidateSources,
  mediaCandidates,
  storyboards,
  videoCandidates,
  videoTrackReferences,
} from "@muvka/db";
import {
  AUTOMATION_ACTOR_ID,
  type MediaDerivationKind,
  type MediaDerivationParams,
  MediaDerivationParamsSchema,
  type MediaDerivationSourceRole,
  automationReason,
  canonicalJsonStringify,
  newId,
  now,
  policyAllowsCandidateAdoption,
} from "@muvka/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { readAutomationPolicy } from "./automationPolicyStore";
import {
  CONTINUITY_QUALITY_EVIDENCE_VERSION,
  type ContinuityQualityEvaluation,
  type ContinuityQualityEvaluatorDependencies,
  type ContinuityQualitySubject,
  evaluateContinuityQuality,
} from "./continuityQualityEvaluator.js";
import {
  type DeliveryGateRunStatus,
  continuityGateSourceFingerprint,
  createOrReuseDeliveryGateRun,
  recordContinuityQualityEvaluation,
  recordManualDeliveryGateDecision,
  resolveDeliveryGate,
} from "./dataObjects/deliveryGateCommands.js";
import { projectScopeIdForProject } from "./dataObjects/mediaVersionCommands.js";
import { TTS_LINE_FINGERPRINT_PREFIX } from "./shotDialogueTimeline.js";

/** 内部 helper 需要的最小 db 接口，主库与事务客户端都满足。 */
type MediaCandidatesDb = Pick<MuvkaDb, "select" | "insert" | "update">;

/** 候选挂靠的目标对象类别（与 `targetId` 配对，多态无外键）。 */
export type TargetKind = "asset" | "derived_asset" | "storyboard" | "image_flow" | "voice_profile";

/** 候选的媒体类别；同一目标可以同时有图片与音频候选。 */
export type MediaKind = "image" | "audio" | "video";

/**
 * 连续性选中策略的版本号，绑进每一次门指纹。改版会让旧证据失效，
 * 而不是把在旧规则下做出的判断悄悄沿用下去。
 */
export const CONTINUITY_SELECTION_POLICY_VERSION = "continuity-policy-v1";

/** 门可以裁决的两类候选表：图片/音频候选与视频候选。 */
export type ContinuitySelectionCandidateKind = "media_candidate" | "video_candidate";

/** 登记一条候选所需的最小字段集；缺省值在 `recordMediaCandidate` 里补齐。 */
interface RecordMediaCandidateInput {
  /** 归属项目；也是隔离边界。 */
  projectId: string;
  targetKind: TargetKind;
  targetId: string;
  mediaKind: MediaKind;
  /** 媒体文件 data ref；null = 还没产出（失败或未开始的候选也登记一行）。 */
  filePath: string | null;
  /** 生成状态；只有 `succeeded` 且带 `filePath` 的候选可以被选中。 */
  state: string;
  /** 失败原因；null = 没有失败信息。 */
  errorReason?: string | null;
  /** 实际使用的提示词；null = 未记录。 */
  prompt?: string | null;
  /** 实际使用的模型；null = 未记录。 */
  model?: string | null;
  /** 冻结的 GenerationSnapshot JSON；非空即视为连续性管理，选中要过门。 */
  generationSnapshotRef?: string | null;
  /** prompt/模型/参考内容的稳定指纹，用于判断结果是否过期。 */
  inputFingerprint?: string | null;
  dialogueSourceHash?: string | null;
  /** 只是「请求选中」：连续性管理的候选仍要先过门，门不过是存下来但不选中。 */
  select?: boolean;
  /** 创建时刻，epoch ms；缺省取当前时间。 */
  createdAt?: number;
}

/**
 * 视觉门的四态结果，外加两个不能当通过处理的状态：人工决定，以及从来没带过连续性证据的旧行。
 *
 * - `pass`：评估通过；
 * - `manual`：人工在交付门上做了决定，只有 `approve` 才算可选的 `manual`；
 * - `warn`：评估器给出的「有证据但没查完」；
 * - `unavailable`：没有可用证据（未跑、跑挂、快照/指纹对不上、仍在 pending）；
 * - `fail`：视觉不一致，确认也不能选；
 * - `legacy_unverifiable`：没有 `generationSnapshotRef` 的旧候选，永远不报告成 pass。
 */
export type MediaCandidateGateStatus =
  | "pass"
  | "manual"
  | "warn"
  | "unavailable"
  | "fail"
  | "legacy_unverifiable";

/**
 * 人工门决定的出处。`reviewerId` 与 `reason` 缺一不可：取不到就不算人工决定，
 * 免得把一条残缺记录当成放行依据。
 */
export interface MediaCandidateManualProvenance {
  decision: "approve" | "reject";
  reviewerId: string;
  reason: string;
}

/**
 * 选中时参考的最新一条门证据。`status` 是生效状态；`stale` 表示记录的指纹已经和候选当前的
 * 字节/快照身份对不上（此时 `expectedFingerprint` 与 `sourceFingerprint` 会不同）。
 */
export interface MediaCandidateGateEvidence {
  status: MediaCandidateGateStatus;
  /** 指纹已过期：等同不可用，任何路径都不能据此放行。 */
  stale: boolean;
  /** 对应的交付门运行 id；null = 还没跑过。 */
  runId: string | null;
  /** 交付门的运行状态；null = 还没跑过。 */
  runStatus: DeliveryGateRunStatus | null;
  /** 门运行时记录的来源指纹。 */
  sourceFingerprint: string | null;
  /** 按候选当前字节与快照算出的期望指纹。 */
  expectedFingerprint: string | null;
  /** 人工门决定的出处；null = 没有人工决定。 */
  manual: MediaCandidateManualProvenance | null;
  /** 生成该证据时使用的选中策略版本。 */
  policyVersion: string;
  /** 评估证据的版本，用于区分不同口径的评估结果。 */
  evidenceVersion: string;
}

/** 覆盖门证据时所需的人工确认；三个字段都要有值才算确认。 */
export interface MediaCandidateSelectionConfirmation {
  /** 必须是严格布尔 `true`——字符串 `"true"` 不算确认。 */
  confirmed?: unknown;
  /** 确认人标识。 */
  actor?: unknown;
  /** 确认理由，落到 provenance 里备查。 */
  reason?: unknown;
}

/** 选中一个候选的入参。 */
export interface SelectMediaCandidateInput {
  projectId: string;
  candidateId: string;
  /** 选中时刻，epoch ms；缺省取当前时间。 */
  selectedAt?: number;
  /** warn/unavailable 证据必须带显式人工确认才允许覆盖。 */
  confirmation?: MediaCandidateSelectionConfirmation | null;
  /**
   * 乐观并发守卫：只在这个值等于当前选中候选（含 null）时才替换。
   * 对应资产重生成 `replace_identity` 的显式替换语义，见
   * docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-010）。
   */
  expectedSelectedCandidateId?: string | null;
}

/** 选中失败的稳定错误 code；`selected_candidate_conflict` 来自 `expectedSelectedCandidateId` 不匹配。 */
export type MediaCandidateSelectionErrorCode =
  | "candidate_not_found"
  | "candidate_not_selectable"
  | "visual_gate_confirmation_required"
  | "candidate_visual_mismatch"
  | "selected_candidate_conflict";

/**
 * 这次选中凭什么成立：门通过、人工门决定、人工确认覆盖、旧候选无证据，
 * 或本来就是当前选中项（重复点选返回 `already_selected`，不改任何状态）。
 */
export type MediaCandidateSelectionProvenance =
  | { kind: "gate_pass"; runId: string | null }
  | { kind: "manual_gate_decision"; runId: string | null; reviewerId: string; reason: string }
  | {
      kind: "confirmed_override";
      actor: string;
      reason: string;
      gateStatus: "warn" | "unavailable";
    }
  | { kind: "legacy_unverifiable" }
  | { kind: "already_selected"; gateStatus: MediaCandidateGateStatus };

/**
 * 选中结果：成功时带候选行、门证据与选中依据；失败时带稳定错误 code，
 * `gate` 为 null 只出现在候选根本不存在或不可选的情况。
 */
export type MediaCandidateSelectionResult =
  | {
      candidate: typeof mediaCandidates.$inferSelect;
      gate: MediaCandidateGateEvidence;
      provenance: MediaCandidateSelectionProvenance;
    }
  | { error: MediaCandidateSelectionErrorCode; gate: MediaCandidateGateEvidence | null };

/**
 * 产出媒体的稳定身份（D-013）：对 Data Root 内的本地文件做 sha256，返回十六进制摘要。
 *
 * 远端 URL、非绝对路径、Data Root 之外的文件、目录与读不到的文件一律返回 `null`（fail closed），
 * 调用方据此把候选判成不可用而不是当通过。同步读、64 KiB 缓冲区流式哈希，不会整段载入大视频；
 * 读完再核对大小/inode/mtime/ctime，期间文件被改写同样返回 `null`。
 */
export function mediaCandidateBodyHash(input: { filePath: string | null }): string | null {
  const reference = input.filePath?.trim();
  if (!reference) return null;
  if (/^(https?:|data:|blob:)/i.test(reference)) return null;
  let descriptor: number | null = null;
  try {
    const candidatePath = materializeForProvider(reference);
    if (/^(https?:|data:|blob:)/i.test(candidatePath) || !isAbsolute(candidatePath)) return null;
    const root = realpathSync(dataRoot());
    const actualPath = realpathSync(candidatePath);
    const rel = relative(root, actualPath);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    descriptor = openSync(actualPath, "r");
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0n;
    while (true) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      total += BigInt(bytesRead);
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (
      total !== before.size ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      return null;
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

/**
 * 计算一个候选的冻结请求身份（D-013）：`snapshotHash` 由快照的规范哈希与输入指纹一起决定。
 *
 * `managed` 为真表示这条候选属于连续性管理（带 `generationSnapshotRef`）；只要重新冻结其中任何一项，
 * 早先的证据就失效，而不是被悄悄复用。`generationSnapshotRef` 是快照 JSON，取其中的 `canonicalHash`；
 * 解析不出对象就整串当规范值。图片候选把规范哈希记在 `inputFingerprint`，视频候选记完整请求指纹，
 * 两类绑定口径一致。没有快照的旧行返回 `managed: false`，`snapshotHash` 退化为输入指纹。
 */
export function readMediaCandidateSnapshotHash(input: {
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
}): { snapshotHash: string | null; managed: boolean } {
  const ref = input.generationSnapshotRef?.trim() ?? "";
  const recorded = input.inputFingerprint?.trim() || null;
  if (!ref) return { snapshotHash: recorded, managed: false };
  let canonical = ref;
  try {
    const parsed: unknown = JSON.parse(ref);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).canonicalHash;
      if (typeof value === "string" && value.trim()) canonical = value.trim();
    }
  } catch {
    canonical = ref;
  }
  return {
    snapshotHash: createHash("sha256")
      .update(`${canonical}\u0000${recorded ?? ""}`, "utf8")
      .digest("hex"),
    managed: true,
  };
}

/** 一次门运行的证据身份：候选字节哈希 + 快照哈希 + 策略/证据版本；默认取当前版本常量。 */
export function mediaCandidateEvidenceFingerprint(input: {
  bodyHash: string;
  snapshotHash: string;
  policyVersion?: string;
  evidenceVersion?: string;
}): string {
  return continuityGateSourceFingerprint({
    candidateBodyHash: input.bodyHash,
    snapshotCanonicalHash: input.snapshotHash,
    policyVersion: input.policyVersion ?? CONTINUITY_SELECTION_POLICY_VERSION,
    evidenceVersion: input.evidenceVersion ?? CONTINUITY_QUALITY_EVIDENCE_VERSION,
  });
}

/** 查门证据的入参：候选身份 + 决定门指纹的两个存储值。 */
export interface ResolveMediaCandidateGateInput {
  projectId: string;
  /** 候选属于哪张表（图片/音频候选，或视频候选）。 */
  candidateKind: ContinuitySelectionCandidateKind;
  candidateId: string;
  /** 媒体文件 data ref；null 时算不出字节哈希，门按不可用处理。 */
  filePath: string | null;
  /** 冻结快照 JSON；空表示这条候选不接受门管理（旧行为）。 */
  generationSnapshotRef: string | null;
  /** 冻结时记录的输入指纹。 */
  inputFingerprint: string | null;
  /** 旧候选的历史失败原因，交给门判断可用性。 */
  legacyErrorReason?: string | null;
  /**
   * 衍生方式；非空表示候选由别的候选加工而来（D-702）。不传时对图片 / 音频候选自行按候选 id 查，
   * 传 `null` 明确表示不是衍生候选。
   */
  derivationKind?: string | null;
}

/** 没有证据时的门基线：状态 `unavailable`，版本取当前策略/证据版本。 */
const EMPTY_GATE: MediaCandidateGateEvidence = {
  status: "unavailable",
  stale: false,
  runId: null,
  runStatus: null,
  sourceFingerprint: null,
  expectedFingerprint: null,
  manual: null,
  policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
  evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
};

/** 在空证据基线上拼一个指定状态的门证据；`extra` 只用来补已确知的指纹或运行 id。 */
function unresolvedGate(
  status: MediaCandidateGateStatus,
  extra: Partial<MediaCandidateGateEvidence> = {},
): MediaCandidateGateEvidence {
  return { ...EMPTY_GATE, status, ...extra };
}

/**
 * 从门运行行里读人工决定；缺 `reviewerId`/`reason` 或决定值不在枚举里都返回 null。
 * 这里只认完整的记录，避免半条数据被当成放行依据。
 */
function readManualProvenance(
  run: { manualDecision: Record<string, unknown> | null } | null,
): MediaCandidateManualProvenance | null {
  const decision = run?.manualDecision;
  if (!decision) return null;
  const reviewerId = typeof decision.reviewerId === "string" ? decision.reviewerId : "";
  const reason = typeof decision.reason === "string" ? decision.reason : "";
  if (!reviewerId || !reason) return null;
  if (decision.decision !== "approve" && decision.decision !== "reject") return null;
  return { decision: decision.decision, reviewerId, reason };
}

/**
 * 读一个候选在冻结的字节/快照身份下最新的一条门运行，折算成门证据。
 *
 * 没跑过、指纹已变、运行仍在 pending 都不算通过，统一报 `unavailable`；`warn` 是评估器自己给出的
 * 「有证据但没查完」。没有快照的旧候选报 `legacy_unverifiable`，永远不报 pass。
 * 查不到门运行（`resolveDeliveryGate` 失败）同样按 `unavailable` 返回，绝不因为查不动而放行。
 */
export function resolveMediaCandidateGateEvidence(
  db: MuvkaDb,
  input: ResolveMediaCandidateGateInput,
): MediaCandidateGateEvidence {
  const { snapshotHash, managed } = readMediaCandidateSnapshotHash(input);
  const policyVersion = CONTINUITY_SELECTION_POLICY_VERSION;
  const evidenceVersion = CONTINUITY_QUALITY_EVIDENCE_VERSION;
  if (!managed) {
    // 血缘不降级：衍生候选自己没有快照，但来源受管（或来源已删、无从判断）时，
    // 不能靠本地加工把未经校验的字节「洗」成可直接选中的旧候选。
    if (derivedFromManagedOrUnknown(db, input)) {
      return unresolvedGate("unavailable", { policyVersion, evidenceVersion });
    }
    return unresolvedGate("legacy_unverifiable", { policyVersion, evidenceVersion });
  }
  const bodyHash = mediaCandidateBodyHash(input);
  if (!bodyHash || !snapshotHash) {
    return unresolvedGate("unavailable", {
      policyVersion,
      evidenceVersion,
    });
  }
  const expectedFingerprint = mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash });
  const resolved = resolveDeliveryGate(
    db,
    {
      projectId: input.projectId,
      actor: "system",
      source: "task",
      operationId: `gate-consult:${input.candidateKind}:${input.candidateId}`,
    },
    {
      candidateKind: input.candidateKind,
      candidateId: input.candidateId,
      policyVersion,
      sourceFingerprint: expectedFingerprint,
      legacyErrorReason: input.legacyErrorReason ?? null,
    },
  );
  if (!resolved.ok) {
    // 查不到的门运行永远不算通过。
    return unresolvedGate("unavailable", { expectedFingerprint, policyVersion, evidenceVersion });
  }
  const resolution = resolved.value;
  if (resolution.applicability === "stale") {
    return unresolvedGate("unavailable", {
      stale: true,
      runId: resolution.run.id,
      runStatus: "stale",
      sourceFingerprint: resolution.run.sourceFingerprint,
      expectedFingerprint,
      policyVersion,
      evidenceVersion,
    });
  }
  if (resolution.applicability !== "current") {
    return unresolvedGate("unavailable", { expectedFingerprint, policyVersion, evidenceVersion });
  }
  const base: MediaCandidateGateEvidence = {
    status: "unavailable",
    stale: false,
    runId: resolution.run.id,
    runStatus: resolution.status,
    sourceFingerprint: resolution.run.sourceFingerprint,
    expectedFingerprint,
    manual: null,
    policyVersion,
    evidenceVersion,
  };
  const manual = readManualProvenance(resolution.run);
  if (resolution.status === "pass") return { ...base, status: "pass" };
  if (resolution.status === "manual") {
    if (manual?.decision === "approve") return { ...base, status: "manual", manual };
    return { ...base, status: "unavailable", manual };
  }
  if (resolution.status === "fail") {
    return { ...base, status: "fail", manual };
  }
  if (resolution.status === "pending") return { ...base, status: "unavailable" };
  // `unchecked` 同时承载评估器的 warn 与不可用两种情形；区分靠 `deliveryGateCommands.ts` 写入的
  // `continuity:availability` 占位项——带它说明当时没有检查项，属于不可用而不是有证据的 warn。
  const unavailable = resolution.results.some(
    (result) => result.checkId === "continuity:availability",
  );
  return { ...base, status: unavailable ? "unavailable" : "warn" };
}

/**
 * 衍生候选的 `base` / `segment` 来源里，是否有受管候选，或有无法判断的来源（缺来源行、候选 id 为空、
 * 来源候选已删）。非衍生候选恒为 false。
 */
function derivedFromManagedOrUnknown(db: MuvkaDb, input: ResolveMediaCandidateGateInput): boolean {
  let derivationKind = input.derivationKind;
  if (derivationKind === undefined) {
    derivationKind =
      input.candidateKind === "media_candidate"
        ? (db
            .select({ kind: mediaCandidates.derivationKind })
            .from(mediaCandidates)
            .where(
              and(
                eq(mediaCandidates.projectId, input.projectId),
                eq(mediaCandidates.id, input.candidateId),
              ),
            )
            .get()?.kind ?? null)
        : null;
  }
  if (!derivationKind) return false;
  const sources = db
    .select()
    .from(mediaCandidateSources)
    .where(
      and(
        eq(mediaCandidateSources.projectId, input.projectId),
        eq(mediaCandidateSources.candidateId, input.candidateId),
        inArray(mediaCandidateSources.role, ["base", "segment"]),
      ),
    )
    .all();
  if (sources.length === 0) return true;
  return sources.some((source) => {
    if (!source.sourceCandidateId) return true;
    const parent = db
      .select({
        generationSnapshotRef: mediaCandidates.generationSnapshotRef,
        inputFingerprint: mediaCandidates.inputFingerprint,
      })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.id, source.sourceCandidateId),
        ),
      )
      .get();
    return !parent || readMediaCandidateSnapshotHash(parent).managed;
  });
}

/**
 * 给候选列表逐行附 `gateStatus`（与选择路径的 `resolveMediaCandidateGateEvidence` 同一口径），
 * 让页面卡片直接显示门禁 chip 与「人工批准」入口，不必逐个候选再问一次。
 *
 * 只对 `succeeded` 且有文件的行取证据；其余行原样返回（不带 `gateStatus`）。取证只读，不写任何表。
 * 门运行与字节哈希仍是逐候选读取，只是集中在一次列表请求里完成而不是由前端 N 次往返。
 */
export function withMediaCandidateGateStatus<
  Row extends {
    id: string;
    state: string;
    filePath: string | null;
    generationSnapshotRef: string | null;
    inputFingerprint: string | null;
    errorReason: string | null;
    derivationKind?: string | null;
  },
>(
  db: MuvkaDb,
  projectId: string,
  rows: readonly Row[],
): Array<Row & { gateStatus?: MediaCandidateGateStatus }> {
  return rows.map((row) => {
    if (row.state !== "succeeded" || !row.filePath) return row;
    const gate = resolveMediaCandidateGateEvidence(db, {
      projectId,
      candidateKind: "media_candidate",
      candidateId: row.id,
      filePath: row.filePath,
      generationSnapshotRef: row.generationSnapshotRef,
      inputFingerprint: row.inputFingerprint,
      legacyErrorReason: row.errorReason,
      derivationKind: row.derivationKind ?? null,
    });
    return { ...row, gateStatus: gate.status };
  });
}

/** 人工门禁决定的入参；`reviewerId` 由路由从会话取，不信任请求体。 */
export interface RecordMediaCandidateGateDecisionInput {
  projectId: string;
  candidateId: string;
  decision: "approve" | "reject";
  reviewerId: string;
  reason: string;
}

/** 人工门禁决定的失败码：不存在/不属于本项目、不受门管理或算不出字节身份、已有不同的人工决定、其余写入失败。 */
export type MediaCandidateGateDecisionErrorCode =
  | "candidate_not_found"
  | "candidate_not_decidable"
  | "gate_decision_conflict"
  | "gate_decision_failed";

export type MediaCandidateGateDecisionResult =
  | { candidate: typeof mediaCandidates.$inferSelect; gate: MediaCandidateGateEvidence }
  | { error: MediaCandidateGateDecisionErrorCode; gate: MediaCandidateGateEvidence | null };

/**
 * 给一条受连续性门管理的候选记人工批准或驳回，并返回决定后的门证据。
 *
 * 决定写在「当前字节 + 冻结快照」对应的门运行上：已有当前运行就复用；从未评估（如缺视觉模型）
 * 或旧运行指纹已过期时，先建一条绑定当前指纹的运行再记决定，所以批准永远只对用户眼前这份字节生效。
 * 批准 → 证据 `manual`（可当关键帧、可选中）；驳回 → 运行记 `fail`，不放行。
 * 不选中候选——选中仍走 {@link selectMediaCandidate}。
 * 前置：候选属于 `projectId`（否则 `candidate_not_found`，不泄露他项目候选）、已 `succeeded` 且带
 * 冻结快照（旧候选没有门可批准）、能算出字节哈希。同一运行已有不同的人工决定报 `gate_decision_conflict`。
 */
export function recordMediaCandidateGateDecision(
  db: MuvkaDb,
  input: RecordMediaCandidateGateDecisionInput,
): MediaCandidateGateDecisionResult {
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, input.candidateId),
        eq(mediaCandidates.projectId, input.projectId),
      ),
    )
    .get();
  if (!candidate) return { error: "candidate_not_found", gate: null };
  const evidenceInput = {
    projectId: input.projectId,
    candidateKind: "media_candidate" as const,
    candidateId: candidate.id,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
    legacyErrorReason: candidate.errorReason,
  };
  const before = resolveMediaCandidateGateEvidence(db, evidenceInput);
  if (
    candidate.state !== "succeeded" ||
    !candidate.filePath ||
    before.status === "legacy_unverifiable" ||
    !before.expectedFingerprint
  ) {
    return { error: "candidate_not_decidable", gate: before };
  }
  const context = {
    projectId: input.projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `manual-gate:${candidate.id}`,
  };
  let runId = before.stale ? null : before.runId;
  if (!runId) {
    const run = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "media_candidate",
      candidateId: candidate.id,
      policyVersion: before.policyVersion,
      sourceFingerprint: before.expectedFingerprint,
    });
    if (!run.ok) return { error: "gate_decision_failed", gate: before };
    runId = run.value.id;
  }
  const decided = recordManualDeliveryGateDecision(db, context, runId, {
    decision: input.decision,
    reviewerId: input.reviewerId,
    reason: input.reason,
  });
  if (!decided.ok) {
    return {
      error: decided.code === "already_exists" ? "gate_decision_conflict" : "gate_decision_failed",
      gate: before,
    };
  }
  return { candidate, gate: resolveMediaCandidateGateEvidence(db, evidenceInput) };
}

/**
 * 用户点击生成即批准本轨当前已采用的首尾帧；只由显式视频生成入口调用，后台重试不补批准。
 * 复用候选门决定，将操作绑定当前字节与冻结快照；已有有效批准不改写，明确驳回保留冲突语义。
 * 不采用候选、不替换图片；缺少候选仍交给原准入与 worker 判定，无法核验字节/快照则返回原错误码。
 */
export function approveTrackKeyframesForGeneration(
  db: MuvkaDb,
  input: { projectId: string; trackId: string; reviewerId: string },
): { ok: true } | { ok: false; code: MediaCandidateGateDecisionErrorCode } {
  const candidates = db
    .select({ candidate: mediaCandidates })
    .from(videoTrackReferences)
    .innerJoin(
      mediaCandidates,
      and(
        eq(mediaCandidates.projectId, videoTrackReferences.projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, videoTrackReferences.sourceId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.state, "succeeded"),
        eq(mediaCandidates.selected, true),
      ),
    )
    .where(
      and(
        eq(videoTrackReferences.projectId, input.projectId),
        eq(videoTrackReferences.videoTrackId, input.trackId),
        eq(videoTrackReferences.sourceKind, "storyboard_image"),
        inArray(videoTrackReferences.role, ["first_frame", "last_frame"]),
      ),
    )
    .all();
  for (const { candidate } of candidates) {
    const gate = resolveMediaCandidateGateEvidence(db, {
      projectId: input.projectId,
      candidateKind: "media_candidate",
      candidateId: candidate.id,
      filePath: candidate.filePath,
      generationSnapshotRef: candidate.generationSnapshotRef,
      inputFingerprint: candidate.inputFingerprint,
      legacyErrorReason: candidate.errorReason,
    });
    if (!gate.stale && gate.status === "manual") continue;
    const decision = recordMediaCandidateGateDecision(db, {
      projectId: input.projectId,
      candidateId: candidate.id,
      decision: "approve",
      reviewerId: input.reviewerId,
      reason: "Approved by the user's video generation action.",
    });
    if ("error" in decision) return { ok: false, code: decision.error };
  }
  return { ok: true };
}

/**
 * 这份门证据是否允许直接选中：指纹过期一律不放行；
 * `pass`、人工批准后的 `manual`、以及无证据可查的旧候选可以，`warn`/`unavailable` 需要人工确认。
 */
function gateAllowsSelection(gate: MediaCandidateGateEvidence): boolean {
  if (gate.stale) return false;
  return (
    gate.status === "pass" || gate.status === "manual" || gate.status === "legacy_unverifiable"
  );
}

/**
 * 读出覆盖门证据所需的人工确认；`confirmed` 不是严格 `true`、或 actor/reason 去空白后为空，
 * 都返回 null（视为没确认）。
 */
function readConfirmation(
  confirmation: MediaCandidateSelectionConfirmation | null | undefined,
): { actor: string; reason: string } | null {
  if (!confirmation) return null;
  if (confirmation.confirmed !== true) return null;
  const actor = typeof confirmation.actor === "string" ? confirmation.actor.trim() : "";
  const reason = typeof confirmation.reason === "string" ? confirmation.reason.trim() : "";
  if (!actor || !reason) return null;
  return { actor, reason };
}

/**
 * 选中一个候选并把它投影到目标行，返回选中结果。
 *
 * 前置条件：候选属于该项目、状态为 `succeeded` 且有 `filePath`。失败返回稳定 code：
 * 查不到 `candidate_not_found`、不可选 `candidate_not_selectable`、门不过且没确认
 * `visual_gate_confirmation_required`、视觉不一致 `candidate_visual_mismatch`、乐观守卫不匹配
 * `selected_candidate_conflict`。
 * 幂等：当前已选中同一候选时直接返回 `already_selected`，不重复写库也不改 `selectedAt`。
 * 副作用：在一个事务里把该目标的其他候选取消选中、写本次选中，再把文件路径投影到目标行。
 */
export function selectMediaCandidate(
  db: MuvkaDb,
  input: SelectMediaCandidateInput,
): MediaCandidateSelectionResult {
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.id, input.candidateId),
        eq(mediaCandidates.projectId, input.projectId),
      ),
    )
    .get();
  if (!candidate) return { error: "candidate_not_found", gate: null };
  if (candidate.state !== "succeeded" || !candidate.filePath) {
    return { error: "candidate_not_selectable", gate: null };
  }
  // 逐句 TTS 候选是句轴载体，不是可采用的音频结果：选中它会让分镜音频只剩一句。
  if (candidate.inputFingerprint?.startsWith(TTS_LINE_FINGERPRINT_PREFIX)) {
    return { error: "candidate_not_selectable", gate: null };
  }
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId: input.projectId,
    candidateKind: "media_candidate",
    candidateId: candidate.id,
    filePath: candidate.filePath,
    generationSnapshotRef: candidate.generationSnapshotRef,
    inputFingerprint: candidate.inputFingerprint,
    legacyErrorReason: candidate.errorReason,
    derivationKind: candidate.derivationKind,
  });

  if (input.expectedSelectedCandidateId !== undefined) {
    const current = selectedCandidateIdForTarget(db, candidate);
    if (current !== (input.expectedSelectedCandidateId ?? null)) {
      return { error: "selected_candidate_conflict", gate };
    }
  }

  if (candidate.selected) {
    // 重复选中当前候选是幂等的：不报错，也不重新做任何决定。
    return { candidate, gate, provenance: { kind: "already_selected", gateStatus: gate.status } };
  }
  if (gate.status === "fail") return { error: "candidate_visual_mismatch", gate };
  let provenance: MediaCandidateSelectionProvenance;
  if (gate.status === "pass") {
    provenance = { kind: "gate_pass", runId: gate.runId };
  } else if (gate.status === "manual" && gate.manual?.decision === "approve") {
    provenance = {
      kind: "manual_gate_decision",
      runId: gate.runId,
      reviewerId: gate.manual.reviewerId,
      reason: gate.manual.reason,
    };
  } else if (gate.status === "legacy_unverifiable" && gate.runId === null && !gate.stale) {
    provenance = { kind: "legacy_unverifiable" };
  } else {
    const confirmation = readConfirmation(input.confirmation);
    if (!confirmation) return { error: "visual_gate_confirmation_required", gate };
    provenance = {
      kind: "confirmed_override",
      actor: confirmation.actor,
      reason: confirmation.reason,
      gateStatus: gate.status === "warn" ? "warn" : "unavailable",
    };
  }

  const selectedAt = input.selectedAt ?? now();
  db.transaction((tx) => {
    deselectTargetCandidates(tx, candidate);
    tx.update(mediaCandidates)
      .set({ selected: true, selectedAt })
      .where(eq(mediaCandidates.id, candidate.id))
      .run();
    applySelectedMediaPath(tx, { ...candidate, selected: true, selectedAt });
  });
  return { candidate: { ...candidate, selected: true, selectedAt }, gate, provenance };
}

/**
 * 删除项目内已完成的图片候选；已采用时同时清空目标镜像，防止启动回填把图片重新登记。
 * 不改兄弟候选、不自动改选、不回收媒体字节；重复删除返回 candidate_not_found。
 */
export function deleteMediaCandidate(
  db: MuvkaDb,
  input: { projectId: string; candidateId: string },
): { deleted: true } | { error: "candidate_not_found" | "candidate_not_deletable" } {
  return db.transaction((tx) => {
    const candidate = tx
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.id, input.candidateId),
        ),
      )
      .get();
    if (!candidate) return { error: "candidate_not_found" };
    if (
      candidate.mediaKind !== "image" ||
      candidate.state !== "succeeded" ||
      !candidate.filePath ||
      !["asset", "derived_asset", "storyboard", "image_flow"].includes(candidate.targetKind)
    )
      return { error: "candidate_not_deletable" };
    if (candidate.selected) {
      applySelectedMediaPath(tx, { ...candidate, filePath: null });
      if (candidate.targetKind === "asset") {
        const asset = tx
          .select()
          .from(assets)
          .where(and(eq(assets.projectId, input.projectId), eq(assets.id, candidate.targetId)))
          .get();
        // 空路径也可能来自旧库丢字段；保留用户决策，历史快照恢复才能区分显式删除。
        if (asset)
          tx.update(assets)
            .set({ structured: { ...asset.structured, imageCandidateDeleted: true } })
            .where(and(eq(assets.projectId, input.projectId), eq(assets.id, candidate.targetId)))
            .run();
      }
    }
    tx.delete(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.id, input.candidateId),
        ),
      )
      .run();
    return { deleted: true };
  });
}

/** 用户已显式删除过当前资产图片，历史聊天快照不得替用户重新采用。 */
export function hasExplicitAssetImageDeletion(structured: Record<string, unknown>): boolean {
  return structured.imageCandidateDeleted === true;
}

/**
 * 当前选中候选的 id（同一项目 + 目标 + 媒体类别），按 `selectedAt` 倒序取最新；
 * 没有选中项返回 null。用于乐观并发守卫的比较基准。
 */
function selectedCandidateIdForTarget(
  db: MuvkaDb,
  candidate: { projectId: string; targetKind: string; targetId: string; mediaKind: string },
): string | null {
  const row = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, candidate.projectId),
        eq(mediaCandidates.targetKind, candidate.targetKind),
        eq(mediaCandidates.targetId, candidate.targetId),
        eq(mediaCandidates.mediaKind, candidate.mediaKind),
        eq(mediaCandidates.selected, true),
      ),
    )
    .orderBy(desc(mediaCandidates.selectedAt))
    .get();
  return row?.id ?? null;
}

/** 一次登记请求的实际结果：请求是否要求选中、最终是否选中、门证据与错误 code。 */
export interface RecordedMediaCandidateSelection {
  /** 调用方传了 `select: true`。 */
  requested: boolean;
  /** 走完门之后这一行到底有没有选中。 */
  selected: boolean;
  gate: MediaCandidateGateEvidence | null;
  error: MediaCandidateSelectionErrorCode | null;
}

/**
 * 登记一条刚产出的候选，返回写入的行与选中结果。
 *
 * `select: true` 只是请求：连续性管理的候选（带 `generationSnapshotRef`）会先过门，
 * 没通过就按未选中存下来，而不是悄悄提升为当前结果。旧候选（无快照）沿用原有行为——
 * 请求选中即选中，不查门。
 * 副作用：在一个事务里写候选行，必要时先把同目标的其他候选取消选中并投影路径。
 */
export function recordMediaCandidate(db: MuvkaDb, input: RecordMediaCandidateInput) {
  const timestamp = input.createdAt ?? now();
  // D-022：新写入都从项目所属创建 scope 推导投影，旧的 projectId 列继续兼容。
  const scopeId = projectScopeIdForProject(db, input.projectId);
  const managed = Boolean(input.generationSnapshotRef?.trim());
  const requested = input.select === true;
  const row = {
    id: newId("mcd"),
    projectId: input.projectId,
    scopeId,
    targetKind: input.targetKind,
    targetId: input.targetId,
    mediaKind: input.mediaKind,
    filePath: input.filePath,
    state: input.state,
    errorReason: input.errorReason ?? null,
    prompt: input.prompt ?? null,
    model: input.model ?? null,
    generationSnapshotRef: input.generationSnapshotRef ?? null,
    inputFingerprint: input.inputFingerprint ?? null,
    dialogueSourceHash: input.dialogueSourceHash ?? null,
    selected: requested && !managed,
    createdAt: timestamp,
    selectedAt: requested && !managed ? timestamp : null,
  };
  db.transaction((tx) => {
    if (row.selected) deselectTargetCandidates(tx, row);
    tx.insert(mediaCandidates).values(row).run();
    if (row.selected && row.filePath) applySelectedMediaPath(tx, row);
  });
  const selection: RecordedMediaCandidateSelection = {
    requested,
    selected: row.selected,
    gate: null,
    error: null,
  };
  if (!requested || !managed || row.state !== "succeeded" || !row.filePath) {
    return { ...row, selection };
  }
  const selected = selectMediaCandidate(db, { projectId: input.projectId, candidateId: row.id });
  if ("candidate" in selected) {
    selection.selected = true;
    selection.gate = selected.gate;
    return { ...row, selected: true, selectedAt: selected.candidate.selectedAt, selection };
  }
  selection.selected = false;
  selection.gate = selected.gate;
  selection.error = selected.error;
  return { ...row, selection };
}

/** 衍生候选的一条来源：主来源 / 蒙版 / 标记合成图 / 拼接片段。 */
export interface DerivedCandidateSource {
  role: MediaDerivationSourceRole;
  /** 来源候选；mask / markup 必须为 null，base / segment 必须给出。 */
  sourceCandidateId: string | null;
  /** 实际使用字节的 data ref，冻结，之后父候选怎么变都以它为准。 */
  sourceRef: string;
}

export interface RecordDerivedMediaCandidateInput {
  projectId: string;
  targetKind: TargetKind;
  targetId: string;
  mediaKind: MediaKind;
  /** 产出字节的 data ref（已落盘）。 */
  filePath: string;
  derivation: { params: MediaDerivationParams; key: string };
  /** 至少一条 base 或 segment；数组顺序即来源 ordinal。 */
  sources: readonly DerivedCandidateSource[];
  prompt?: string | null;
  model?: string | null;
  /** `parent_snapshot`：从唯一的 base 来源继承快照与指纹；`none`：不继承（宫格格子）。 */
  snapshot: "parent_snapshot" | "none";
  createdAt?: number;
}

export type RecordDerivedMediaCandidateError =
  | "derivation_params_invalid"
  | "derivation_source_invalid"
  | "derivation_media_kind_mismatch";

/**
 * 登记一条由已有媒体加工出的候选（局部重绘、标记重绘、光影重生成、宫格格子、音频剪辑）。
 *
 * 一个事务内完成：先按 `(projectId, derivationKey)` 找已有行，命中直接 `reused`（任务续跑不重复登记，
 * 此时即使父候选已被删也照样成功）；否则校验参数 schema 与来源，写候选行和有序来源行。
 * 候选恒为 `succeeded` 且**从不自动选中**——选中必须走 `selectMediaCandidate` 过门。
 * 来源候选已被删除时来源行照写、候选 id 悬空，读模型报 `sourceExists: false`；
 * 来源候选属于别的项目、或还没成功，视为非法。可在外层事务内调用（保存点嵌套）。
 */
export function recordDerivedMediaCandidate(
  db: MuvkaDb | DbTransaction,
  input: RecordDerivedMediaCandidateInput,
):
  | { candidate: typeof mediaCandidates.$inferSelect; reused: boolean }
  | { error: RecordDerivedMediaCandidateError } {
  const findByKey = (tx: MediaCandidatesDb) =>
    tx
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.derivationKey, input.derivation.key),
        ),
      )
      .get();
  return db.transaction((tx) => {
    const existing = findByKey(tx);
    if (existing) return { candidate: existing, reused: true };
    const params = MediaDerivationParamsSchema.safeParse(input.derivation.params);
    if (!params.success) return { error: "derivation_params_invalid" as const };

    const carriesBytes = (source: DerivedCandidateSource) =>
      source.role === "base" || source.role === "segment";
    if (!input.sources.some(carriesBytes)) return { error: "derivation_source_invalid" as const };
    for (const source of input.sources) {
      if (carriesBytes(source) !== (source.sourceCandidateId !== null)) {
        return { error: "derivation_source_invalid" as const };
      }
    }
    const ids = input.sources.flatMap((source) =>
      source.sourceCandidateId ? [source.sourceCandidateId] : [],
    );
    const found = new Map(
      (ids.length === 0
        ? []
        : tx.select().from(mediaCandidates).where(inArray(mediaCandidates.id, ids)).all()
      ).map((row) => [row.id, row]),
    );
    for (const id of ids) {
      const row = found.get(id);
      // 行不存在 = 父候选已被删，血缘仍由冻结的 sourceRef 描述，允许悬空
      if (row && (row.projectId !== input.projectId || row.state !== "succeeded")) {
        return { error: "derivation_source_invalid" as const };
      }
    }
    for (const id of ids) {
      const row = found.get(id);
      if (row && row.mediaKind !== input.mediaKind) {
        return { error: "derivation_media_kind_mismatch" as const };
      }
    }

    let generationSnapshotRef: string | null = null;
    let inputFingerprint: string | null = null;
    if (input.snapshot === "parent_snapshot") {
      const bases = input.sources.filter((source) => source.role === "base");
      const baseId = bases.length === 1 ? bases[0]?.sourceCandidateId : null;
      if (!baseId) return { error: "derivation_source_invalid" as const };
      const parentRow = found.get(baseId);
      // 不升不降：父候选没有快照（或父已删，无从继承）时子候选也没有
      if (parentRow?.generationSnapshotRef?.trim()) {
        generationSnapshotRef = parentRow.generationSnapshotRef;
        inputFingerprint = parentRow.inputFingerprint;
      }
    }

    const timestamp = input.createdAt ?? now();
    const row = {
      id: newId("mcd"),
      projectId: input.projectId,
      // 与 recordMediaCandidate 共用 scope 推导；事务客户端在运行期同样提供 select
      scopeId: projectScopeIdForProject(tx as unknown as MuvkaDb, input.projectId),
      targetKind: input.targetKind,
      targetId: input.targetId,
      mediaKind: input.mediaKind,
      filePath: input.filePath,
      state: "succeeded",
      errorReason: null,
      prompt: input.prompt ?? null,
      model: input.model ?? null,
      generationSnapshotRef,
      inputFingerprint,
      dialogueSourceHash:
        input.mediaKind === "audio"
          ? (found.get(
              input.sources.find((source) => source.role === "base")?.sourceCandidateId ?? "",
            )?.dialogueSourceHash ?? null)
          : null,
      // 衍生字节由本地加工产出，没有供应商原生音轨
      hasNativeAudio: false,
      selected: false,
      createdAt: timestamp,
      selectedAt: null,
      derivationKind: params.data.kind,
      derivationParams: canonicalJsonStringify(params.data),
      derivationKey: input.derivation.key,
    };
    try {
      tx.insert(mediaCandidates).values(row).run();
    } catch (error) {
      // 另一个连接抢先登记了同一幂等键：唯一索引兜底，读回它的行
      const raced = findByKey(tx);
      if (raced) return { candidate: raced, reused: true };
      throw error;
    }
    input.sources.forEach((source, ordinal) => {
      tx.insert(mediaCandidateSources)
        .values({
          candidateId: row.id,
          ordinal,
          projectId: input.projectId,
          role: source.role,
          sourceCandidateId: source.sourceCandidateId,
          sourceRef: source.sourceRef,
          sourceSha256: mediaCandidateBodyHash({ filePath: source.sourceRef }),
        })
        .run();
    });
    return { candidate: row, reused: false };
  });
}

/** 候选的血缘读模型：衍生方式与有序来源；来源候选是否仍存在。 */
export interface CandidateDerivationView {
  kind: MediaDerivationKind;
  sources: Array<{
    role: MediaDerivationSourceRole;
    sourceCandidateId: string | null;
    sourceExists: boolean;
  }>;
}

/**
 * 批量读候选血缘，供候选列表一次附带，不逐候选往返。只返回衍生候选（原生生成 / 上传的不在结果里）；
 * 全部查询带 `projectId`。
 */
export function listCandidateDerivations(
  db: MediaCandidatesDb,
  projectId: string,
  candidateIds: readonly string[],
): Map<string, CandidateDerivationView> {
  const result = new Map<string, CandidateDerivationView>();
  if (candidateIds.length === 0) return result;
  const derived = db
    .select({ id: mediaCandidates.id, kind: mediaCandidates.derivationKind })
    .from(mediaCandidates)
    .where(
      and(eq(mediaCandidates.projectId, projectId), inArray(mediaCandidates.id, [...candidateIds])),
    )
    .all()
    .filter((row) => row.kind !== null);
  if (derived.length === 0) return result;
  const sources = db
    .select()
    .from(mediaCandidateSources)
    .where(
      and(
        eq(mediaCandidateSources.projectId, projectId),
        inArray(
          mediaCandidateSources.candidateId,
          derived.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(mediaCandidateSources.candidateId), asc(mediaCandidateSources.ordinal))
    .all();
  const parentIds = [
    ...new Set(
      sources.flatMap((source) => (source.sourceCandidateId ? [source.sourceCandidateId] : [])),
    ),
  ];
  const existing = new Set(
    parentIds.length === 0
      ? []
      : db
          .select({ id: mediaCandidates.id })
          .from(mediaCandidates)
          .where(
            and(eq(mediaCandidates.projectId, projectId), inArray(mediaCandidates.id, parentIds)),
          )
          .all()
          .map((row) => row.id),
  );
  for (const row of derived) {
    result.set(row.id, {
      kind: row.kind as MediaDerivationKind,
      sources: sources
        .filter((source) => source.candidateId === row.id)
        .map((source) => ({
          role: source.role as MediaDerivationSourceRole,
          sourceCandidateId: source.sourceCandidateId,
          sourceExists: source.sourceCandidateId ? existing.has(source.sourceCandidateId) : false,
        })),
    });
  }
  return result;
}

/**
 * 为已有业务行里存在、但候选表还没有记录的媒体补一条已选候选（启动/维护回填）。
 *
 * 连续性管理的候选一律跳过：它们的选中必须过门，维护流程不能自己把没验证过的行提升为当前结果。
 * 已经有选中候选的目标整个跳过；同文件路径的旧行只做「提升为选中」，不新增重复行。
 */
export function ensureMediaCandidatesBackfilled(db: MuvkaDb): void {
  for (const row of db.select().from(assets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(derivedAssets).all()) {
    if (row.generatedImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "derived_asset",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.generatedImagePath,
        createdAt: row.createdAt,
      });
    }
  }
  for (const row of db.select().from(storyboards).all()) {
    if (row.imagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.imagePath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
    if (row.audioPath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "storyboard",
        targetId: row.id,
        mediaKind: "audio",
        filePath: row.audioPath,
        createdAt: row.updatedAt ?? row.createdAt,
      });
    }
  }
  for (const row of db.select().from(imageFlows).all()) {
    if (row.resultImagePath) {
      backfillSelectedCandidate(db, {
        projectId: row.projectId,
        targetKind: "image_flow",
        targetId: row.id,
        mediaKind: "image",
        filePath: row.resultImagePath,
        createdAt: row.createdAt,
      });
    }
  }
}

/**
 * 单条回填：已有选中候选就返回；已有同路径行且是旧行（无连续性证据）就提升为选中；
 * 都没有才登记一条新候选。`createdAt` 取业务行的更新时间，缺省用当前时间。
 */
export function backfillSelectedCandidate(
  db: MuvkaDb,
  input: {
    projectId: string;
    targetKind: TargetKind;
    targetId: string;
    mediaKind: MediaKind;
    filePath: string;
    createdAt: number;
  },
): void {
  const selected = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.selected, true),
      ),
    )
    .get();
  if (selected) return;

  const existing = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, input.mediaKind),
        eq(mediaCandidates.filePath, input.filePath),
      ),
    )
    .get();
  const timestamp = input.createdAt || now();
  if (existing) {
    // 只有无连续性证据的旧行允许被维护流程提升为选中。
    if (readMediaCandidateSnapshotHash(existing).managed) return;
    db.transaction((tx) => {
      deselectTargetCandidates(tx, input);
      tx.update(mediaCandidates)
        .set({ selected: true, selectedAt: timestamp })
        .where(eq(mediaCandidates.id, existing.id))
        .run();
    });
    return;
  }

  recordMediaCandidate(db, {
    ...input,
    state: "succeeded",
    select: true,
    createdAt: timestamp,
  });
}

// ── 生成后的连续性评估（评估器 + 交付门） ──────────────────────────────────────

/** 评估一条刚生成的候选用到的输入：媒体文件、冻结快照与要检查的连续性主体。 */
export interface AssessGeneratedCandidateInput {
  projectId: string;
  candidateKind: ContinuitySelectionCandidateKind;
  candidateId: string;
  mediaKind: "image" | "video";
  /** 待评估媒体文件的 data ref。 */
  mediaPath: string;
  /** 视频时长，单位秒；仅视频评估用。 */
  durationSec?: number;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  /** 需要出现在结果里的连续性主体；为空按必需主体缺失处理。 */
  subjects: readonly ContinuityQualitySubject[];
  /** 做视觉检查用的模型 id；null = 用默认解析。 */
  visionModelId?: string | null;
  /** 覆盖默认策略版本，仅测试或迁移期使用。 */
  policyVersion?: string;
}

/** 评估 + 门裁决的结果。 */
export interface AssessedGeneratedCandidate {
  evaluation: ContinuityQualityEvaluation;
  gate: MediaCandidateGateEvidence;
  /** 门本身允许直接选中（无需人工确认）。 */
  selectable: boolean;
  /** 证据没能绑定或持久化时为 false，此时门保持不可用。 */
  persisted: boolean;
}

/**
 * 读出门需要的候选行事实；候选不存在返回 null。两种候选表字段同名，分开查以保持各自的项目隔离。
 */
function readGateRowFacts(
  db: MuvkaDb,
  input: Pick<AssessGeneratedCandidateInput, "projectId" | "candidateKind" | "candidateId">,
): {
  filePath: string | null;
  generationSnapshotRef: string | null;
  inputFingerprint: string | null;
  errorReason: string | null;
} | null {
  if (input.candidateKind === "media_candidate") {
    const row = db
      .select({
        filePath: mediaCandidates.filePath,
        generationSnapshotRef: mediaCandidates.generationSnapshotRef,
        inputFingerprint: mediaCandidates.inputFingerprint,
        errorReason: mediaCandidates.errorReason,
      })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, input.projectId),
          eq(mediaCandidates.id, input.candidateId),
        ),
      )
      .get();
    return row ?? null;
  }
  const row = db
    .select({
      filePath: videoCandidates.filePath,
      generationSnapshotRef: videoCandidates.generationSnapshotRef,
      inputFingerprint: videoCandidates.inputFingerprint,
      errorReason: videoCandidates.errorReason,
    })
    .from(videoCandidates)
    .where(
      and(
        eq(videoCandidates.projectId, input.projectId),
        eq(videoCandidates.id, input.candidateId),
      ),
    )
    .get();
  return row ?? null;
}

/**
 * 评估一条刚生成的候选，并把评估结果经交付门持久化成证据。
 *
 * 生成成功不等于选中：本函数只产证据，调用方按返回的 `selectable` 决定是否选中。
 * 候选行不存在、算不出字节/快照哈希、或证据写不进去时 `persisted` 为 false、门保持不可用，
 * 绝不把「没证据」当成通过。
 */
export async function assessGeneratedCandidateContinuity(
  db: MuvkaDb,
  input: AssessGeneratedCandidateInput,
  dependencies: ContinuityQualityEvaluatorDependencies = {},
): Promise<AssessedGeneratedCandidate> {
  const facts = readGateRowFacts(db, input);
  const policyVersion = input.policyVersion ?? CONTINUITY_SELECTION_POLICY_VERSION;
  const emptyEvaluation: ContinuityQualityEvaluation = {
    status: "unavailable",
    candidateId: input.candidateId,
    candidateHash: mediaCandidateBodyHash({ filePath: input.mediaPath }) ?? "unhashed_candidate",
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: input.visionModelId ?? null,
    visionPromptVersion: "continuity-vision-v1",
    frameTimestampsMs: [],
    checks: [],
    calls: { ffmpeg: 0, vision: 0 },
    reasonCode: "required_subjects_missing",
  };
  if (!facts) {
    return {
      evaluation: emptyEvaluation,
      gate: unresolvedGate("unavailable"),
      selectable: false,
      persisted: false,
    };
  }
  const bodyHash = mediaCandidateBodyHash({ filePath: facts.filePath });
  const { snapshotHash } = readMediaCandidateSnapshotHash(facts);
  const evaluation = await evaluateContinuityQuality(
    {
      candidateId: input.candidateId,
      candidateHash: bodyHash ?? "unhashed_candidate",
      mediaKind: input.mediaKind,
      mediaPath: input.mediaPath,
      ...(input.durationSec !== undefined ? { durationSec: input.durationSec } : {}),
      subjects: input.subjects,
      ...(input.visionModelId ? { visionModelId: input.visionModelId } : {}),
    },
    dependencies,
  );
  if (!bodyHash || !snapshotHash) {
    return {
      evaluation,
      gate: unresolvedGate("unavailable", { policyVersion }),
      selectable: false,
      persisted: false,
    };
  }
  const recorded = recordContinuityQualityEvaluation(
    db,
    {
      projectId: input.projectId,
      actor: "worker",
      source: "task",
      operationId: `continuity-quality:${input.candidateId}`,
    },
    {
      candidateKind: input.candidateKind,
      candidateBodyHash: bodyHash,
      snapshotCanonicalHash: snapshotHash,
      policyVersion,
      evaluation,
    },
  );
  if (!recorded.ok) {
    return {
      evaluation,
      gate: unresolvedGate("unavailable", { policyVersion }),
      selectable: false,
      persisted: false,
    };
  }
  const gate = resolveMediaCandidateGateEvidence(db, {
    projectId: input.projectId,
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    ...facts,
  });
  return { evaluation, gate, selectable: gateAllowsSelection(gate), persisted: true };
}

// ── 策略驱动的自动采用（自动生产模式） ────────────────────────────────────────

/** 自动采用没有发生时的稳定原因；所有失败都只降级，不抛错、不改写候选现状。 */
export type AutoCandidateAdoptionSkipReason =
  | "policy_not_automated"
  | "gate_not_adoptable"
  | "decision_not_recorded"
  | "selection_refused"
  | "internal_error";

/**
 * 一次策略驱动的自动采用结果。
 *
 * 图片：`adopted` 表示门已自动批准且候选已选中；视频：`adopted` 只表示门已自动批准，
 * 把批准投影到轨的 `selectedCandidateId` 仍由调用方（worker 的 `updateTrack`）完成。
 */
export interface AutoCandidateAdoptionResult {
  /** 是否完成了自动采用（视频只到「批准」为止，选中由调用方写轨）。 */
  adopted: boolean;
  /** 没有自动采用时的稳定原因；`adopted` 为真时为 null。 */
  reason: AutoCandidateAdoptionSkipReason | null;
  /** 自动决定后的门证据；拿不到时为 null。 */
  gate: MediaCandidateGateEvidence | null;
}

/** 自动采用 helper 的入参：候选身份 + 评估返回的门证据。 */
export interface AutoAdoptCandidateInput {
  /** 归属项目；也是隔离边界。 */
  projectId: string;
  /** 刚生成、刚评估完的候选 id。 */
  candidateId: string;
  /** `assessGeneratedCandidateContinuity` 返回的门证据；null = 没评估过，不自动采用。 */
  gate: MediaCandidateGateEvidence | null;
}

/** 自动门决定写进证据的统一理由；执行者身份另由 `reviewerId` 标记。 */
const CANDIDATE_ADOPTION_AUTOMATION_REASON = automationReason("candidate_adoption");

/**
 * 自动采用一条刚生成的图片 / 音频候选（自动生产模式）。
 *
 * 只在评估结果 `selectable` 为假时由生成 worker 调用：策略允许且门没有硬失败 / 过期时，
 * 先以 {@link AUTOMATION_ACTOR_ID} 记一条人工门批准（复用当前门运行，或按当前指纹新建），
 * 再走 `selectMediaCandidate` 的常规选中路径。任一步失败都静默降级：不改变已经成功的生成，
 * 也不改变当前选中。
 * 不伪造门运行：候选没有冻结快照 / 算不出字节指纹时 `recordMediaCandidateGateDecision` 报
 * `candidate_not_decidable`，这里直接跳过（保持未选中）。
 * review 模式下策略判据先返回 false，函数不写任何表。
 */
export function autoAdoptMediaCandidate(
  db: MuvkaDb,
  input: AutoAdoptCandidateInput,
): AutoCandidateAdoptionResult {
  try {
    return adoptMediaCandidateIfAutomated(db, input);
  } catch {
    // 自动采用是生成后的增强步骤，任何意外都不能让已经成功的生成失败。
    return { adopted: false, reason: "internal_error", gate: input.gate };
  }
}

/** {@link autoAdoptMediaCandidate} 的实现体；抛错由外层折成降级结果。 */
function adoptMediaCandidateIfAutomated(
  db: MuvkaDb,
  input: AutoAdoptCandidateInput,
): AutoCandidateAdoptionResult {
  const gate = input.gate;
  if (!gate || gate.status === "fail" || gate.stale)
    return { adopted: false, reason: "gate_not_adoptable", gate };
  if (!policyAllowsCandidateAdoption(readAutomationPolicy(db), gate))
    return { adopted: false, reason: "policy_not_automated", gate };
  const decision = recordMediaCandidateGateDecision(db, {
    projectId: input.projectId,
    candidateId: input.candidateId,
    decision: "approve",
    reviewerId: AUTOMATION_ACTOR_ID,
    reason: CANDIDATE_ADOPTION_AUTOMATION_REASON,
  });
  if ("error" in decision)
    return { adopted: false, reason: "decision_not_recorded", gate: decision.gate ?? gate };
  const selected = selectMediaCandidate(db, {
    projectId: input.projectId,
    candidateId: input.candidateId,
  });
  if ("error" in selected)
    return { adopted: false, reason: "selection_refused", gate: selected.gate ?? decision.gate };
  return { adopted: true, reason: null, gate: selected.gate };
}

/**
 * 自动批准一条刚生成的视频候选的门（自动生产模式）。
 *
 * 与图片路径同一判据：策略允许且门没有硬失败 / 过期时，用 `createOrReuseDeliveryGateRun` +
 * `recordManualDeliveryGateDecision` 记一条 `reviewerId` 为 {@link AUTOMATION_ACTOR_ID} 的批准；
 * 之后调用方再用现有的 `updateTrack({ source: "task" })` 把候选设为轨的选中项——与门通过分支
 * 同一条路径，本函数不写轨。失败静默降级；候选没有冻结快照 / 算不出指纹
 * （`expectedFingerprint` 为空）时不新建门运行，保持未选中。
 * 命令 owner 只接受 `actor: "user"` 的人工决定，因此这里用该 actor 调用；自动化身份由证据里的
 * `reviewerId` 留痕，与真人审核者可区分。
 * review 模式下策略判据先返回 false，函数不写任何表。
 */
export function autoAdoptVideoCandidateGate(
  db: MuvkaDb,
  input: AutoAdoptCandidateInput,
): AutoCandidateAdoptionResult {
  try {
    return adoptVideoCandidateGateIfAutomated(db, input);
  } catch {
    // 同图片路径：自动采用失败不得影响已经完成的生成。
    return { adopted: false, reason: "internal_error", gate: input.gate };
  }
}

/** {@link autoAdoptVideoCandidateGate} 的实现体；抛错由外层折成降级结果。 */
function adoptVideoCandidateGateIfAutomated(
  db: MuvkaDb,
  input: AutoAdoptCandidateInput,
): AutoCandidateAdoptionResult {
  const gate = input.gate;
  if (!gate || gate.status === "fail" || gate.stale)
    return { adopted: false, reason: "gate_not_adoptable", gate };
  if (!policyAllowsCandidateAdoption(readAutomationPolicy(db), gate))
    return { adopted: false, reason: "policy_not_automated", gate };
  // 绑不到当前字节/快照指纹就没有可批准的门运行，宁可不采用也不伪造一条。
  if (!gate.expectedFingerprint) return { adopted: false, reason: "gate_not_adoptable", gate };
  const context = {
    projectId: input.projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: `auto-adopt:${input.candidateId}`,
  };
  let gateRunId = gate.runId;
  if (!gateRunId) {
    const created = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "video_candidate",
      candidateId: input.candidateId,
      policyVersion: gate.policyVersion,
      sourceFingerprint: gate.expectedFingerprint,
    });
    if (!created.ok) return { adopted: false, reason: "decision_not_recorded", gate };
    gateRunId = created.value.id;
  }
  const decided = recordManualDeliveryGateDecision(db, context, gateRunId, {
    decision: "approve",
    reviewerId: AUTOMATION_ACTOR_ID,
    reason: CANDIDATE_ADOPTION_AUTOMATION_REASON,
  });
  if (!decided.ok) return { adopted: false, reason: "decision_not_recorded", gate };
  const facts = readGateRowFacts(db, {
    projectId: input.projectId,
    candidateKind: "video_candidate",
    candidateId: input.candidateId,
  });
  const after = facts
    ? resolveMediaCandidateGateEvidence(db, {
        projectId: input.projectId,
        candidateKind: "video_candidate",
        candidateId: input.candidateId,
        ...facts,
      })
    : gate;
  return { adopted: true, reason: null, gate: after };
}

/**
 * 把同一目标 + 媒体类别的候选全部取消选中。这是「最多一条 selected」的执行点：
 * 选中与写入新候选都在事务里先调用它，再写自己的那一行。
 */
function deselectTargetCandidates(
  db: MediaCandidatesDb,
  target: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
  },
): void {
  db.update(mediaCandidates)
    .set({ selected: false })
    .where(
      and(
        eq(mediaCandidates.projectId, target.projectId),
        eq(mediaCandidates.targetKind, target.targetKind),
        eq(mediaCandidates.targetId, target.targetId),
        eq(mediaCandidates.mediaKind, target.mediaKind),
      ),
    )
    .run();
}

/**
 * 把选中候选的文件路径投影到目标行：资产与衍生资产写 `generatedImagePath`，分镜按媒体类别写
 * `imagePath`/`audioPath`（图片同步 `needsImageGeneration`），图片流程写 `resultImagePath`。
 * filePath 为 null 表示显式清空已采用结果；目标/类别组合不在表内时不写入。
 */
function applySelectedMediaPath(
  db: MediaCandidatesDb,
  candidate: {
    projectId: string;
    targetKind: string;
    targetId: string;
    mediaKind: string;
    filePath: string | null;
    selected?: boolean;
    selectedAt?: number | null;
  },
): void {
  const filePath = candidate.filePath;
  if (candidate.targetKind === "asset" && candidate.mediaKind === "image") {
    db.update(assets)
      .set({ generatedImagePath: filePath, updatedAt: now() })
      .where(and(eq(assets.id, candidate.targetId), eq(assets.projectId, candidate.projectId)))
      .run();
  } else if (candidate.targetKind === "derived_asset" && candidate.mediaKind === "image") {
    db.update(derivedAssets)
      .set({ generatedImagePath: filePath })
      .where(
        and(
          eq(derivedAssets.id, candidate.targetId),
          eq(derivedAssets.projectId, candidate.projectId),
        ),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "image") {
    db.update(storyboards)
      .set({ imagePath: filePath, needsImageGeneration: !filePath, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "storyboard" && candidate.mediaKind === "audio") {
    db.update(storyboards)
      .set({ audioPath: filePath, updatedAt: now() })
      .where(
        and(eq(storyboards.id, candidate.targetId), eq(storyboards.projectId, candidate.projectId)),
      )
      .run();
  } else if (candidate.targetKind === "image_flow" && candidate.mediaKind === "image") {
    db.update(imageFlows)
      .set({ resultImagePath: filePath })
      .where(
        and(eq(imageFlows.id, candidate.targetId), eq(imageFlows.projectId, candidate.projectId)),
      )
      .run();
  }
}
