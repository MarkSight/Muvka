/**
 * 交付门禁（delivery gate）的命令 owner：运行行、命名为检查项的证据行、人工决定与遗留证据读取。
 *
 * 数据通道：`deliveryGateEvaluator`、`workflowReviewGate`、连续性质量评估、质量证据桥 → 本模块
 * → `deliveryGateRuns` / `deliveryGateResults`；读侧供交付适配层与工作流评审门投影。
 * 边界：不做鉴权，调用方必须把已授权项目写进 `context.projectId`。本模块不推断通过：
 * 没有证据的运行只能停在 `unchecked`。
 * 不变量：
 *   1. 一次运行由「候选类型 + 候选 id + 策略版本 + 源指纹」唯一确定，并发重放收敛到同一行；
 *   2. 检查项按「运行 + 来源 + checkId」幂等，同名同内容复用，同名不同内容报 `already_exists`；
 *   3. 源指纹绑定候选字节与冻结快照：候选内容变了就是另一次运行，不复用旧证据；
 *   4. 人工决定是来源证据，自动评估只追加检查项，不覆盖既有的人工结论。
 * 副作用：只写本聚合的两张表，不创建任务、不产生 `ProjectChange`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `deliveryGateRuns` / `deliveryGateResults` 的命令与查询 owner，注释里不得出现调用形态的表写入。
 */
import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MarkArtLandDb,
  deliveryGateResults,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  videoCandidates,
} from "@markartland/db";
import type { QualityEvidence } from "@markartland/shared";
import { canonicalJsonStringify, newId, now } from "@markartland/shared";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { ContinuityQualityEvaluation } from "../continuityQualityEvaluator";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 运行状态全集：`pending` 待评估；`pass`/`manual`/`fail`/`unchecked` 为终态；`stale` 表示策略或源已变。 */
export const DELIVERY_GATE_RUN_STATUSES = [
  "pending",
  "pass",
  "manual",
  "fail",
  "stale",
  "unchecked",
] as const;

/** 检查项来源：完整性、规格、视觉、人工、质量证据。 */
export const DELIVERY_GATE_CHECK_SOURCES = [
  "completeness",
  "spec",
  "visual",
  "manual",
  "quality_evidence",
] as const;

/** 单个检查项的状态；`manual` 表示人工批准，`unchecked` 表示证据不足。 */
export const DELIVERY_GATE_CHECK_STATUSES = ["pass", "fail", "manual", "unchecked"] as const;

/** 运行状态的联合类型，取值来自 {@link DELIVERY_GATE_RUN_STATUSES}。 */
export type DeliveryGateRunStatus = (typeof DELIVERY_GATE_RUN_STATUSES)[number];
/** 检查项来源的联合类型，取值来自 {@link DELIVERY_GATE_CHECK_SOURCES}。 */
export type DeliveryGateCheckSource = (typeof DELIVERY_GATE_CHECK_SOURCES)[number];
/** 检查项状态的联合类型，取值来自 {@link DELIVERY_GATE_CHECK_STATUSES}。 */
export type DeliveryGateCheckStatus = (typeof DELIVERY_GATE_CHECK_STATUSES)[number];
/** `deliveryGateRuns` 的一行。 */
export type DeliveryGateRun = typeof deliveryGateRuns.$inferSelect;
/** `deliveryGateResults` 的一行；写入后不再改动。 */
export type DeliveryGateResult = typeof deliveryGateResults.$inferSelect;

/** 定位被门禁检查的对象。 */
export interface DeliveryGateIdentity {
  /** 候选表种类，目前是 `media_candidate` 或 `video_candidate`。 */
  candidateKind: string;
  candidateId: string;
}

/**
 * 判断一次门禁结论是否还适用于当前候选：策略版本或源指纹不同即视为过期。
 */
export interface DeliveryGateApplicability extends DeliveryGateIdentity {
  /** 评估规则版本；规则升级后旧运行自然过期。 */
  policyVersion: string;
  /** 源指纹，由 {@link continuityGateSourceFingerprint} 一类函数算出，绑定候选字节与冻结快照。 */
  sourceFingerprint: string;
}

/** 建运行的输入：只有应用性四元组，运行状态一律从 `pending` 起。 */
export interface CreateDeliveryGateRunInput extends DeliveryGateApplicability {}

/** 写一条命名检查项的输入。 */
export interface RecordDeliveryGateResultInput {
  checkSource: DeliveryGateCheckSource;
  /** 检查项在来源内的稳定 id；重放同一 id 视为同一项。 */
  checkId: string;
  status: DeliveryGateCheckStatus;
  /** 判定规则来源（规则集名或证据版本），参与内容比对。 */
  ruleSource: string;
  expected?: unknown;
  actual?: unknown;
  /** 展示用细节，trim 后存储；缺省按空串，也参与内容比对。 */
  detail?: string;
}

/** 人工门禁决定的输入。 */
export interface ManualDeliveryGateDecisionInput {
  decision: "approve" | "reject";
  /** 审核人 id，随决定一起存档。 */
  reviewerId: string;
  /** 驳回或批准的理由，必填。 */
  reason: string;
  /** 覆盖默认的检查项 id `manual-decision`，用于同一运行上区分多个人工项。 */
  checkId?: string;
}

/** 连续性质量证据作用的候选表。 */
export type ContinuityGateCandidateKind = "media_candidate" | "video_candidate";

/** 连续性质量评估落库的输入。 */
export interface RecordContinuityQualityEvaluationInput {
  candidateKind: ContinuityGateCandidateKind;
  /** 候选字节 hash，必须与 `evaluation.candidateHash` 一致。 */
  candidateBodyHash: string;
  /** 冻结请求快照的 canonical hash，参与源指纹。 */
  snapshotCanonicalHash: string;
  policyVersion: string;
  evaluation: ContinuityQualityEvaluation;
}

/** 从遗留 `errorReason` JSON 里读出的旧门禁结论。 */
export interface LegacyDeliveryGateEvidence {
  readonly gate: "pass" | "manual" | "fail";
  /** 原始 JSON 对象，未做字段裁剪。 */
  readonly raw: Readonly<Record<string, unknown>>;
}

/** 门禁结论的解析结果；四个分支覆盖当前行、过期行、遗留证据与完全没有记录。 */
export type DeliveryGateResolution =
  | {
      /** 策略与源都匹配当前请求。 */
      applicability: "current";
      status: DeliveryGateRunStatus;
      run: DeliveryGateRun;
      results: DeliveryGateResult[];
    }
  | {
      /** 只有策略或源不匹配的历史运行，结论不可复用。 */
      applicability: "stale";
      status: "stale";
      run: DeliveryGateRun;
      results: DeliveryGateResult[];
    }
  | {
      /** 旧数据里没有运行行，只有 `errorReason` 里的 JSON 结论。 */
      applicability: "legacy_unchecked";
      status: "unchecked";
      legacyEvidence: LegacyDeliveryGateEvidence;
    }
  | { applicability: "unchecked"; status: "unchecked" };

/** 这些状态会写入 `completedAt`；`stale` 不在内，转 `stale` 时保留原完成时间。 */
const TERMINAL_RUN_STATUSES = new Set<DeliveryGateRunStatus>([
  "pass",
  "manual",
  "fail",
  "unchecked",
]);

/** 必填文本校验：返回 trim 后的字符串，空值返回 `invalid_input` 失败。 */
function requiredText(value: string | undefined, label: string): string | DomainFailure {
  const normalized = value?.trim();
  return normalized || domainFailure("invalid_input", `${label} is required`);
}

/** 从 `context` 取项目 id；缺失返回 `invalid_input`。 */
function projectIdFrom(context: OperationContext): string | DomainFailure {
  return requiredText(context.projectId, "projectId");
}

/** 收窄 `string | DomainFailure`；true 表示拿到的是失败对象。 */
function isFailure(value: string | DomainFailure): value is DomainFailure {
  return typeof value !== "string";
}

/** 项目是否存在；写运行前用来把「项目已删除」与「参数错误」区分开。 */
function projectExists(db: MarkArtLandDb | DbTransaction, projectId: string): boolean {
  return Boolean(
    db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get(),
  );
}

/** 运行时校验运行状态字面量：挡住绕过 TS 类型、来自 JSON 的字符串。 */
function isRunStatus(value: unknown): value is DeliveryGateRunStatus {
  return DELIVERY_GATE_RUN_STATUSES.includes(value as DeliveryGateRunStatus);
}

/** 运行时校验检查项来源字面量。 */
function isCheckSource(value: unknown): value is DeliveryGateCheckSource {
  return DELIVERY_GATE_CHECK_SOURCES.includes(value as DeliveryGateCheckSource);
}

/** 运行时校验检查项状态字面量。 */
function isCheckStatus(value: unknown): value is DeliveryGateCheckStatus {
  return DELIVERY_GATE_CHECK_STATUSES.includes(value as DeliveryGateCheckStatus);
}

/** 值能否 JSON 序列化；`undefined` 允许（落库时转 null），函数、循环引用等返回 false。 */
function isJsonCompatible(value: unknown): boolean {
  if (value === undefined) return true;
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

/** 按项目 + id 读门禁运行；查不到返回 `undefined`。 */
function ownedRun(db: MarkArtLandDb | DbTransaction, projectId: string, gateRunId: string) {
  return db
    .select()
    .from(deliveryGateRuns)
    .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, gateRunId)))
    .get();
}

/** 校验应用性四元组的非空，返回 trim 后的值；任一为空即 `invalid_input`。 */
function validateApplicability(
  input: DeliveryGateApplicability,
): DomainResult<DeliveryGateApplicability> {
  const candidateKind = requiredText(input.candidateKind, "candidateKind");
  if (isFailure(candidateKind)) return candidateKind;
  const candidateId = requiredText(input.candidateId, "candidateId");
  if (isFailure(candidateId)) return candidateId;
  const policyVersion = requiredText(input.policyVersion, "policyVersion");
  if (isFailure(policyVersion)) return policyVersion;
  const sourceFingerprint = requiredText(input.sourceFingerprint, "sourceFingerprint");
  if (isFailure(sourceFingerprint)) return sourceFingerprint;
  return domainSuccess({ candidateKind, candidateId, policyVersion, sourceFingerprint });
}

/** 深比较 JSON 值：对象不看键序，数组按顺序；用于判断重放的检查项内容是否一致。 */
function sameJson(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => sameJson(value, right[index]))
    );
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) => key === rightKeys[index] && sameJson(leftRecord[key], rightRecord[key]),
    )
  );
}

/** 已存检查项与本次输入是否同内容；`expected`/`actual` 的缺省与 null 视为等价。 */
function resultMatches(
  existing: DeliveryGateResult,
  input: RecordDeliveryGateResultInput,
): boolean {
  return (
    existing.status === input.status &&
    existing.ruleSource === input.ruleSource.trim() &&
    existing.detail === (input.detail?.trim() ?? "") &&
    sameJson(existing.expected, input.expected ?? null) &&
    sameJson(existing.actual, input.actual ?? null)
  );
}

/**
 * 每个「候选 + 策略 + 源指纹」组合建一行运行，并发重复调用收敛到同一行。
 *
 * 运行状态一律从 `pending` 起；应用性查询（{@link resolveDeliveryGate}）按调用方当前的策略与源
 * 推导是否过期，过期只体现在查询结果上，不覆盖历史结论。
 */
export function createOrReuseDeliveryGateRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CreateDeliveryGateRunInput,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const parsed = validateApplicability(input);
  if (!parsed.ok) return parsed;

  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    const timestamp = now();
    const row: typeof deliveryGateRuns.$inferInsert = {
      id: newId("dgr"),
      projectId,
      ...parsed.value,
      status: "pending",
      manualDecision: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    };
    transactionalDb.insert(deliveryGateRuns).values(row).onConflictDoNothing().run();
    const stored = transactionalDb
      .select()
      .from(deliveryGateRuns)
      .where(
        and(
          eq(deliveryGateRuns.projectId, projectId),
          eq(deliveryGateRuns.candidateKind, parsed.value.candidateKind),
          eq(deliveryGateRuns.candidateId, parsed.value.candidateId),
          eq(deliveryGateRuns.policyVersion, parsed.value.policyVersion),
          eq(deliveryGateRuns.sourceFingerprint, parsed.value.sourceFingerprint),
        ),
      )
      .get();
    if (!stored) return domainFailure("operation_failed", "Delivery gate run was not persisted");
    return domainSuccess(stored, [], { reused: stored.id !== row.id });
  });
}

/**
 * 写一条命名检查项，按「运行 + 来源 + checkId」幂等：同名同内容复用，同名不同内容报 `already_exists`。
 *
 * `stale` 运行拒绝新检查项（`invalid_transition`）；`expected`/`actual` 必须能 JSON 序列化。
 * 写入用「冲突即忽略 + 重读 + 再比内容」兜住并发同键：重读到的行与本次不同就报冲突，不静默覆盖。
 */
export function recordDeliveryGateResult(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
  input: RecordDeliveryGateResultInput,
): DomainResult<DeliveryGateResult> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const checkId = requiredText(input.checkId, "checkId");
  if (isFailure(checkId)) return checkId;
  const ruleSource = requiredText(input.ruleSource, "ruleSource");
  if (isFailure(ruleSource)) return ruleSource;
  if (!isCheckSource(input.checkSource)) {
    return domainFailure("invalid_input", "checkSource is not a supported delivery gate source");
  }
  if (!isCheckStatus(input.status)) {
    return domainFailure("invalid_input", "status is not a supported delivery gate check status");
  }
  if (!isJsonCompatible(input.expected) || !isJsonCompatible(input.actual)) {
    return domainFailure("invalid_input", "expected and actual must be JSON-compatible");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot accept new checks",
    );
  }

  const normalized = { ...input, checkId, ruleSource, detail: input.detail?.trim() ?? "" };
  const existing = db
    .select()
    .from(deliveryGateResults)
    .where(
      and(
        eq(deliveryGateResults.gateRunId, runId),
        eq(deliveryGateResults.checkSource, input.checkSource),
        eq(deliveryGateResults.checkId, checkId),
      ),
    )
    .get();
  if (existing) {
    return resultMatches(existing, normalized)
      ? domainSuccess(existing, [], { reused: true })
      : domainFailure("already_exists", "Named delivery gate check already has different evidence");
  }

  const row: typeof deliveryGateResults.$inferInsert = {
    id: newId("dgc"),
    projectId,
    gateRunId: runId,
    checkSource: input.checkSource,
    checkId,
    status: input.status,
    ruleSource,
    expected: input.expected ?? null,
    actual: input.actual ?? null,
    detail: normalized.detail,
    createdAt: now(),
  };
  db.insert(deliveryGateResults).values(row).onConflictDoNothing().run();
  const stored = db
    .select()
    .from(deliveryGateResults)
    .where(
      and(
        eq(deliveryGateResults.gateRunId, runId),
        eq(deliveryGateResults.checkSource, input.checkSource),
        eq(deliveryGateResults.checkId, checkId),
      ),
    )
    .get();
  if (!stored) return domainFailure("operation_failed", "Delivery gate result was not persisted");
  if (!resultMatches(stored, normalized)) {
    return domainFailure(
      "already_exists",
      "Named delivery gate check was concurrently recorded differently",
    );
  }
  return domainSuccess(stored, [], { reused: stored.id !== row.id });
}

/**
 * 推进门禁运行状态；人工决定走 {@link recordManualDeliveryGateDecision}，这里不接受 `manual`。
 *
 * 合法迁移与前置证据：
 *   - 同状态重复调用按幂等返回（`reused: true`）；`stale` 是终态，再改一律 `invalid_transition`；
 *   - 回 `pending` 只允许从 `unchecked` 重试；
 *   - `pass` 要求至少一条检查项且全部为 `pass`（缺项或非 pass 都不算通过）；
 *   - `fail` 要求存在 `fail` 检查项，`unchecked` 要求存在 `unchecked` 或 `manual` 检查项。
 * `completedAt`：终态写当前时间，`stale` 保留原值（过期不改历史完成时间），`pending` 清空。
 */
export function setDeliveryGateRunStatus(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
  status: DeliveryGateRunStatus,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  if (!isRunStatus(status) || status === "manual") {
    return domainFailure("invalid_input", "status must be a non-manual delivery gate run status");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === status) return domainSuccess(run, [], { reused: true });
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "Delivery gate run status transition is not allowed",
    );
  }
  if (status === "pending" && run.status !== "unchecked") {
    return domainFailure("invalid_transition", "Only an unchecked run can be retried as pending");
  }
  if (status === "pass") {
    const checks = listDeliveryGateResults(db, context, runId);
    if (!checks.ok) return checks;
    if (checks.value.length === 0 || checks.value.some((check) => check.status !== "pass")) {
      return domainFailure(
        "invalid_transition",
        "A delivery gate run cannot pass with missing or non-passing named checks",
      );
    }
  } else if (status === "fail" || status === "unchecked") {
    const checks = listDeliveryGateResults(db, context, runId);
    if (!checks.ok) return checks;
    const hasEvidence = checks.value.some((check) =>
      status === "fail"
        ? check.status === "fail"
        : check.status === "unchecked" || check.status === "manual",
    );
    if (!hasEvidence) {
      return domainFailure(
        "invalid_transition",
        `A delivery gate run cannot become ${status} without a matching named check`,
      );
    }
  }
  const timestamp = now();
  db.update(deliveryGateRuns)
    .set({
      status,
      updatedAt: timestamp,
      completedAt:
        status === "stale" ? run.completedAt : TERMINAL_RUN_STATUSES.has(status) ? timestamp : null,
    })
    .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, runId)))
    .run();
  const updated = ownedRun(db, projectId, runId);
  return updated
    ? domainSuccess(updated)
    : domainFailure("operation_failed", "Delivery gate run status was not persisted");
}

/**
 * 记录人工批准或驳回，并写一条 `manual` 来源的检查项。
 *
 * 人工结论是显式证据，与自动通过区分：批准把检查项写成 `manual`、运行写成 `manual`，
 * 驳回则都写成 `fail`。只有 `context.actor === "user"` 能调用；运行已有不同的人工决定时报
 * `already_exists`，完全相同则按幂等返回。检查项与运行状态在同一事务内写。
 */
export function recordManualDeliveryGateDecision(
  db: MarkArtLandDb,
  context: OperationContext,
  gateRunId: string,
  input: ManualDeliveryGateDecisionInput,
): DomainResult<DeliveryGateRun> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (context.actor !== "user") {
    return domainFailure("invalid_input", "A manual delivery gate decision requires a user actor");
  }
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const reviewerId = requiredText(input.reviewerId, "reviewerId");
  if (isFailure(reviewerId)) return reviewerId;
  const reason = requiredText(input.reason, "reason");
  if (isFailure(reason)) return reason;
  if (input.decision !== "approve" && input.decision !== "reject") {
    return domainFailure("invalid_input", "decision must be approve or reject");
  }
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot be manually decided",
    );
  }
  if (run.manualDecision) {
    const same =
      run.manualDecision.decision === input.decision &&
      run.manualDecision.reviewerId === reviewerId &&
      run.manualDecision.reason === reason;
    return same
      ? domainSuccess(run, [], { reused: true })
      : domainFailure(
          "already_exists",
          "Delivery gate run already has a different manual decision",
        );
  }
  return db.transaction((tx) => {
    const transactionalDb = tx as unknown as MarkArtLandDb;
    const timestamp = now();
    const manualDecision = { decision: input.decision, reviewerId, reason, decidedAt: timestamp };
    const result = recordDeliveryGateResult(transactionalDb, context, runId, {
      checkSource: "manual",
      checkId: input.checkId?.trim() || "manual-decision",
      status: input.decision === "approve" ? "manual" : "fail",
      ruleSource: "manual-review",
      actual: manualDecision,
      detail: reason,
    });
    if (!result.ok) return result;
    transactionalDb
      .update(deliveryGateRuns)
      .set({
        status: input.decision === "approve" ? "manual" : "fail",
        manualDecision,
        updatedAt: timestamp,
        completedAt: timestamp,
      })
      .where(and(eq(deliveryGateRuns.projectId, projectId), eq(deliveryGateRuns.id, runId)))
      .run();
    const updated = ownedRun(transactionalDb, projectId, runId);
    return updated
      ? domainSuccess(updated)
      : domainFailure("operation_failed", "Manual delivery gate decision was not persisted");
  });
}

/** 按运行列出检查项（按项目 + 运行过滤）；运行不存在或不属于本项目返回 `not_found`。 */
export function listDeliveryGateResults(
  db: MarkArtLandDb | DbTransaction,
  context: OperationContext,
  gateRunId: string,
): DomainResult<DeliveryGateResult[]> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  if (!ownedRun(db, projectId, runId))
    return domainFailure("not_found", "Delivery gate run not found");
  return domainSuccess(
    db
      .select()
      .from(deliveryGateResults)
      .where(
        and(eq(deliveryGateResults.projectId, projectId), eq(deliveryGateResults.gateRunId, runId)),
      )
      // 同一毫秒内写入的行用 rowid 保持插入顺序：`id` 是随机值，
      // 用它当次序键会把同一次评估写下的检查项打乱。
      .orderBy(asc(deliveryGateResults.createdAt), asc(sql`rowid`))
      .all(),
  );
}

/** 列出一个项目的全部门禁运行，供只读交付适配层使用；只返回已持久化的事实，不推断通过。 */
export function listDeliveryGateRuns(
  db: MarkArtLandDb,
  context: OperationContext,
): DomainResult<DeliveryGateRun[]> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  return domainSuccess(
    db
      .select()
      .from(deliveryGateRuns)
      .where(eq(deliveryGateRuns.projectId, projectId))
      .orderBy(desc(deliveryGateRuns.updatedAt), desc(deliveryGateRuns.id))
      .all(),
  );
}

/**
 * 解析遗留 `errorReason` 里的旧门禁结论（JSON 对象）。
 *
 * 拿不到、不是对象、或 `gate` 不在 `pass`/`manual`/`fail` 三种取值内都返回 null；
 * 遗留结论没有策略版本与源指纹，读取方一律按 `unchecked` 处理。
 */
export function readLegacyDeliveryGateEvidence(
  errorReason: string | null | undefined,
): LegacyDeliveryGateEvidence | null {
  if (!errorReason) return null;
  try {
    const parsed: unknown = JSON.parse(errorReason);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = parsed as Record<string, unknown>;
    if (raw.gate !== "pass" && raw.gate !== "manual" && raw.gate !== "fail") return null;
    return { gate: raw.gate, raw };
  } catch {
    return null;
  }
}

/**
 * 读取候选当前适用的门禁结论：先按创建时间倒序取该候选的全部运行，策略版本与源指纹都匹配的那行才算当前。
 *
 * 当前行按原状态返回；当前行自身是 `stale`、或只有策略/源不匹配的历史行时，返回
 * `applicability: "stale"`（`status` 固定 `stale`）。一行都没有时退回 `errorReason` 里的遗留证据
 * （`legacy_unchecked`）或完全无记录的 `unchecked`——遗留证据没有策略与指纹，永远不算当前通过。
 */
export function resolveDeliveryGate(
  db: MarkArtLandDb,
  context: OperationContext,
  input: DeliveryGateApplicability & { legacyErrorReason?: string | null },
): DomainResult<DeliveryGateResolution> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  if (!projectExists(db, projectId)) return domainFailure("not_found", "Project not found");
  const parsed = validateApplicability(input);
  if (!parsed.ok) return parsed;
  const runs = db
    .select()
    .from(deliveryGateRuns)
    .where(
      and(
        eq(deliveryGateRuns.projectId, projectId),
        eq(deliveryGateRuns.candidateKind, parsed.value.candidateKind),
        eq(deliveryGateRuns.candidateId, parsed.value.candidateId),
      ),
    )
    .orderBy(desc(deliveryGateRuns.createdAt), desc(deliveryGateRuns.id))
    .all();
  const current = runs.find(
    (run) =>
      run.policyVersion === parsed.value.policyVersion &&
      run.sourceFingerprint === parsed.value.sourceFingerprint,
  );
  if (current) {
    const results = listDeliveryGateResults(db, context, current.id);
    if (!results.ok) return results;
    const currentStatus = isRunStatus(current.status) ? current.status : "unchecked";
    if (currentStatus === "stale") {
      return domainSuccess({
        applicability: "stale",
        status: "stale",
        run: current,
        results: results.value,
      });
    }
    return domainSuccess({
      applicability: "current",
      status: currentStatus,
      run: current,
      results: results.value,
    });
  }
  const latest = runs[0];
  if (latest) {
    const results = listDeliveryGateResults(db, context, latest.id);
    if (!results.ok) return results;
    return domainSuccess({
      applicability: "stale",
      status: "stale",
      run: latest,
      results: results.value,
    });
  }
  const legacyEvidence = readLegacyDeliveryGateEvidence(input.legacyErrorReason);
  return domainSuccess(
    legacyEvidence
      ? { applicability: "legacy_unchecked", status: "unchecked", legacyEvidence }
      : { applicability: "unchecked", status: "unchecked" },
  );
}

/**
 * 把候选字节 hash、快照 canonical hash、策略版本与证据版本拼成源指纹（sha256 hex）。
 *
 * 键序用 `canonicalJsonStringify` 固定，同一组输入在不同调用点得到同一指纹；
 * 任一字段变化都会产生新指纹，从而落到另一次门禁运行上。
 */
export function continuityGateSourceFingerprint(input: {
  candidateBodyHash: string;
  snapshotCanonicalHash: string;
  policyVersion: string;
  evidenceVersion: string;
}): string {
  return createHash("sha256")
    .update(
      canonicalJsonStringify({
        candidateBodyHash: input.candidateBodyHash,
        snapshotCanonicalHash: input.snapshotCanonicalHash,
        policyVersion: input.policyVersion,
        evidenceVersion: input.evidenceVersion,
      }),
      "utf8",
    )
    .digest("hex");
}

/** 连续性候选必须属于本项目；`media_candidate` 与 `video_candidate` 分别查各自的表。 */
function candidateOwnedByProject(
  db: MarkArtLandDb,
  projectId: string,
  kind: ContinuityGateCandidateKind,
  candidateId: string,
): boolean {
  if (kind === "media_candidate") {
    return Boolean(
      db
        .select({ id: mediaCandidates.id })
        .from(mediaCandidates)
        .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
        .get(),
    );
  }
  return Boolean(
    db
      .select({ id: videoCandidates.id })
      .from(videoCandidates)
      .where(and(eq(videoCandidates.projectId, projectId), eq(videoCandidates.id, candidateId)))
      .get(),
  );
}

/** 连续性检查的 `warn` 归一到 `unchecked`：警告不足以让门禁通过，也不直接判失败。 */
function continuityCheckStatus(status: "pass" | "warn" | "fail"): DeliveryGateCheckStatus {
  return status === "warn" ? "unchecked" : status;
}

/**
 * 记录 T028 连续性质量证据，写为 `visual` 来源的命名检查项。
 *
 * 源指纹绑定候选字节、冻结的请求快照与策略版本：候选体或快照变了就是另一次运行，绝不会复用旧证据。
 * 没有检查项时写一条 `continuity:availability` 的 `unchecked` 项并带上原因码，避免「空证据 = 通过」。
 * 已有的人工决定仍然权威，自动评估只追加上去、不改写它。
 */
export function recordContinuityQualityEvaluation(
  db: MarkArtLandDb,
  context: OperationContext,
  input: RecordContinuityQualityEvaluationInput,
): DomainResult<{
  run: DeliveryGateRun;
  results: DeliveryGateResult[];
  sourceFingerprint: string;
}> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const candidateBodyHash = requiredText(input.candidateBodyHash, "candidateBodyHash");
  if (isFailure(candidateBodyHash)) return candidateBodyHash;
  const snapshotCanonicalHash = requiredText(input.snapshotCanonicalHash, "snapshotCanonicalHash");
  if (isFailure(snapshotCanonicalHash)) return snapshotCanonicalHash;
  const policyVersion = requiredText(input.policyVersion, "policyVersion");
  if (isFailure(policyVersion)) return policyVersion;
  if (input.evaluation.candidateHash !== candidateBodyHash) {
    return domainFailure(
      "invalid_input",
      "continuity evaluation candidate hash does not match the candidate body hash",
    );
  }
  if (!candidateOwnedByProject(db, projectId, input.candidateKind, input.evaluation.candidateId)) {
    return domainFailure("not_found", "Continuity candidate not found in project scope");
  }
  const sourceFingerprint = continuityGateSourceFingerprint({
    candidateBodyHash,
    snapshotCanonicalHash,
    policyVersion,
    evidenceVersion: input.evaluation.evidenceVersion,
  });
  const created = createOrReuseDeliveryGateRun(db, context, {
    candidateKind: input.candidateKind,
    candidateId: input.evaluation.candidateId,
    policyVersion,
    sourceFingerprint,
  });
  if (!created.ok) return created;
  const run = created.value;

  const checks =
    input.evaluation.checks.length > 0
      ? input.evaluation.checks.map((check) => ({
          checkSource: "visual" as const,
          checkId: `continuity:${check.checkId}`,
          status: continuityCheckStatus(check.status),
          ruleSource: input.evaluation.evidenceVersion,
          expected: {
            subjectId: check.subjectId,
            subjectKind: check.subjectKind,
            facet: check.facet,
          },
          actual: {
            detailCode: check.detailCode,
            frameTimestampMs: check.frameTimestampMs,
            visionModelId: input.evaluation.visionModelId,
            visionPromptVersion: input.evaluation.visionPromptVersion,
          },
          detail: check.detailCode,
        }))
      : [
          {
            checkSource: "visual" as const,
            checkId: "continuity:availability",
            status: "unchecked" as const,
            ruleSource: input.evaluation.evidenceVersion,
            expected: { status: "available" },
            actual: { reasonCode: input.evaluation.reasonCode ?? "evidence_unavailable" },
            detail: input.evaluation.reasonCode ?? "evidence_unavailable",
          },
        ];
  for (const check of checks) {
    const recorded = recordDeliveryGateResult(db, context, run.id, check);
    if (!recorded.ok) return recorded;
  }

  // 人工决定是来源证据，不是替评估器占位：新的自动证据可以幂等追加，但永远不改它。
  // 因此这里跳过状态推进，保留人工结论。
  let finalRun = run;
  if (!run.manualDecision && run.status !== "manual") {
    const targetStatus: DeliveryGateRunStatus =
      input.evaluation.status === "pass"
        ? "pass"
        : input.evaluation.status === "fail"
          ? "fail"
          : "unchecked";
    const status = setDeliveryGateRunStatus(db, context, run.id, targetStatus);
    if (!status.ok) return status;
    finalRun = status.value;
  }
  const results = listDeliveryGateResults(db, context, run.id);
  if (!results.ok) return results;
  return domainSuccess({ run: finalRun, results: results.value, sourceFingerprint }, [], {
    reused: created.reused === true,
  });
}

// ── 共享质量证据桥（contracts.md QE） ──────────────────────────────────────

/**
 * 把一份共享 `QualityEvidence` 结论落成运行上的 `quality_evidence` 检查项。
 *
 * 检查项 id 就是 evidence id：重放复用同一行，同 id 不同内容按其他命名检查项一样报 `already_exists`。
 * 判定映射是严格的：`pass` → `pass`，`fail` → `fail`，`uncertain` → `unchecked`；
 * 不确定的检查者永远不能让运行通过，失败证据则直接挡住通过。
 * 证据必须属于该运行自己的候选，候选不一致直接 `invalid_input`，不静默混入。
 */
export function recordQualityEvidence(
  db: MarkArtLandDb,
  context: OperationContext,
  gateRunId: string,
  evidence: QualityEvidence,
): DomainResult<DeliveryGateResult> {
  const projectId = projectIdFrom(context);
  if (isFailure(projectId)) return projectId;
  const runId = requiredText(gateRunId, "gateRunId");
  if (isFailure(runId)) return runId;
  const run = ownedRun(db, projectId, runId);
  if (!run) return domainFailure("not_found", "Delivery gate run not found");
  if (run.status === "stale") {
    return domainFailure(
      "invalid_transition",
      "A stale delivery gate run cannot accept new evidence",
    );
  }
  if (evidence.candidateId !== run.candidateId) {
    return domainFailure(
      "invalid_input",
      "quality evidence belongs to a different candidate than the gate run",
      {
        retryable: false,
        details: { evidenceCandidate: evidence.candidateId, runCandidate: run.candidateId },
      },
    );
  }
  const status: DeliveryGateCheckStatus =
    evidence.verdict === "pass" ? "pass" : evidence.verdict === "fail" ? "fail" : "unchecked";
  return recordDeliveryGateResult(db, context, runId, {
    checkSource: "quality_evidence",
    checkId: evidence.evidenceId,
    status,
    ruleSource: `checker:${evidence.checker.checkerId}@v${evidence.checker.checkerVersion}`,
    expected: { verdict: evidence.verdict, kind: evidence.kind },
    actual: {
      candidateHash: evidence.candidateHash,
      planVersion: evidence.planRef.planVersion,
      timeRanges: evidence.timeRanges,
      confidence: evidence.confidence,
      referenceHashes: evidence.referenceHashes,
    },
    detail: evidence.reason,
  });
}
