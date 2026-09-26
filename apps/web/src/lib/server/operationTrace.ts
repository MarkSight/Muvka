/**
 * 操作追踪：给操作流水线（编译、提交、执行、恢复）打轻量结构化埋点。
 *
 * 数据通道：编译/提交/执行/恢复各环节 → 本模块包装 `auditOwner.event` → 独立的 `audit.db`
 * → 审计查询。埋点只做 O(1) 内存入队，落盘由后台批量定时器完成，不占请求路径；审计本身出错
 * 会被吞掉，不会打断被观测的操作。
 * 边界：只管记录，不改操作状态、不参与重试判定；一件事发生时只发一条事件，靠 `stage` +
 * `status` 区分阶段与结果。
 * 查询路径：事件按 `aggregate: "operation_trace"` 归集，带 `projectId`（可为 `null`，例如
 * 系统级操作）、`operationKey`、`stage`、`status` 与可选 `details`/`error`；排查时按
 * `operationKey` 或 trace id 捞全生命周期。
 * 用法：
 *   import { traceOperationEvent } from "./operationTrace";
 *   traceOperationEvent(context, {
 *     operationKey: "generate_media:...",
 *     stage: "compile",
 *     status: "succeeded",
 *     details: { fingerprint: "fp_..." },
 *   });
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import { auditOwner } from "./audit/auditOwner";
import type { OperationContext } from "./dataObjects/contracts";

// ── 操作追踪事件类型 ───────────────────────────────────────────────────────────────

/**
 * 发出追踪事件时所在的流水线阶段。
 * 与拓扑顺序对应：material_check → generate → qc_repair → compose → deliver。
 */
export type OperationTraceStage =
  | "compile"
  | "submit"
  | "execute"
  | "recover"
  | "qc"
  | "compose"
  | "deliver"
  | "gate";

/**
 * 追踪点上操作的状态。
 * `submission_unknown` 单列：provider 收下了提交但没回 job id，既不等于成功也不等于失败，
 * 恢复阶段要靠远端状态回查来定论。
 */
export type OperationTraceStatus =
  | "started"
  | "succeeded"
  | "failed"
  | "submission_unknown"
  | "blocked"
  | "skipped";

/** 一条操作追踪事件的结构化载荷。 */
export interface OperationTracePayload {
  /** 标识本次操作的操作键。 */
  operationKey: string;
  /** 事件发出的阶段。 */
  stage: OperationTraceStage;
  /** 该追踪点上的操作状态。 */
  status: OperationTraceStatus;
  /**
   * 可选补充信息，按阶段不同：
   * 编译阶段放 fingerprint、语义散列、编译器版本；提交阶段放 provider id、远端 job id；
   * 执行阶段放尝试号、任务 id；恢复阶段放远端状态、轮询次数；QC/门阶段放质量分与门的结论。
   */
  details?: Record<string, unknown>;
  /** `status` 为 `failed` 或 `blocked` 时的错误信息，其他情况可为 `null`。 */
  error?: {
    code: string;
    message: string;
  } | null;
}

// ── 追踪事件辅助函数 ───────────────────────────────────────────────────────────────

/**
 * 记录一条操作追踪事件。
 *
 * 事件归到当前审计 trace（如果有），否则作为独立的 `operation_trace` 记录；不做去重，
 * 同一阶段多次调用会写多条。
 */
export function traceOperationEvent(
  context: OperationContext,
  payload: OperationTracePayload,
): void {
  auditOwner.event("state_write", {
    aggregate: "operation_trace",
    operationKey: payload.operationKey,
    stage: payload.stage,
    status: payload.status,
    details: payload.details ?? null,
    error: payload.error ?? null,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

/**
 * 追踪一次编译事件：操作被编译成 `PreparedInvocation` 时调用。
 * `compilerVersion` 缺省填 3（当前编译器版本），便于按版本筛历史记录。
 */
export function traceCompileEvent(
  context: OperationContext,
  operationKey: string,
  status: OperationTraceStatus,
  details?: { fingerprint?: string; compilerVersion?: number; semanticHash?: string },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "compile",
    status,
    details: {
      ...details,
      compilerVersion: details?.compilerVersion ?? 3,
    },
  });
}

/** 追踪一次提交事件：操作提交给 provider 时调用。 */
export function traceSubmitEvent(
  context: OperationContext,
  operationKey: string,
  status: OperationTraceStatus,
  details?: { providerId?: string; remoteJobId?: string; attempt?: number },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "submit",
    status,
    details: details ?? undefined,
  });
}

/** 追踪一次执行事件：操作进入或离开执行时调用。 */
export function traceExecuteEvent(
  context: OperationContext,
  operationKey: string,
  status: OperationTraceStatus,
  details?: { taskId?: string; attempt?: number; isNativeAV?: boolean },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "execute",
    status,
    details: details ?? undefined,
  });
}

/** 追踪一次恢复事件：回查远端操作状态时调用。 */
export function traceRecoveryEvent(
  context: OperationContext,
  operationKey: string,
  status: OperationTraceStatus,
  details?: {
    remoteState?: string;
    pollCount?: number;
    audioValidated?: boolean;
    audioMissing?: boolean;
  },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "recover",
    status,
    details: details ?? undefined,
  });
}

/** 追踪一次 QC/质量门事件：质量评估跑完时调用。 */
export function traceQCEvent(
  context: OperationContext,
  operationKey: string,
  status: OperationTraceStatus,
  details?: { qualityScore?: number; gateResult?: string; issues?: string[] },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "qc",
    status,
    details: details ?? undefined,
  });
}

/**
 * 追踪一次 `submission_unknown`：provider 收下了提交但没回远端 job id 时调用。
 * 这种状态只能靠后续恢复阶段回查定论，所以单独一条事件，不要写成 succeeded 或 failed。
 */
export function traceSubmissionUnknownEvent(
  context: OperationContext,
  operationKey: string,
  details?: { providerId?: string },
): void {
  traceOperationEvent(context, {
    operationKey,
    stage: "submit",
    status: "submission_unknown",
    details: details ?? undefined,
  });
}
