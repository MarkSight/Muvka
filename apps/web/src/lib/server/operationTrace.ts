/**
 * OT — operation trace: lightweight tracing helpers for the operation pipeline
 * (E04).
 *
 * This module provides structured tracing for operations as they flow through
 * the compilation, submission, execution, and recovery pipeline. It wraps the
 * existing `auditOwner` infrastructure with operation-specific event payloads.
 *
 * Trace events are written to the dedicated audit database (audit.db) via the
 * same background-batched, non-blocking mechanism used by all other audit
 * events. Each trace event records the operation identity, pipeline stage, and
 * relevant metadata so the full lifecycle of any operation can be reconstructed.
 *
 * Usage:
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

// ---------------------------------------------------------------------------
// Operation trace event types
// ---------------------------------------------------------------------------

/**
 * The pipeline stage at which a trace event was emitted.
 * Mirrors the topology: material_check → generate → qc_repair → compose → deliver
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
 * The status of an operation at a trace point.
 */
export type OperationTraceStatus =
  | "started"
  | "succeeded"
  | "failed"
  | "submission_unknown"
  | "blocked"
  | "skipped";

/**
 * Structured payload for an operation trace event.
 */
export interface OperationTracePayload {
  /** The operation key string identifying this operation. */
  operationKey: string;
  /** The pipeline stage where this event was emitted. */
  stage: OperationTraceStage;
  /** The status of the operation at this trace point. */
  status: OperationTraceStatus;
  /**
   * Optional additional details.
   * For compilation traces: includes fingerprint, semantic hash, compiler version.
   * For submission traces: includes provider ID, remote job ID.
   * For execution traces: includes attempt number, task ID.
   * For recovery traces: includes remote state, poll count.
   * For QC/gate traces: includes quality score, gate decision.
   */
  details?: Record<string, unknown>;
  /**
   * Optional error information when status is "failed" or "blocked".
   */
  error?: {
    code: string;
    message: string;
  } | null;
}

// ---------------------------------------------------------------------------
// Trace event helpers
// ---------------------------------------------------------------------------

/**
 * Record an operation trace event via the audit system.
 *
 * The event is attributed to the current audit trace (if one exists)
 * or recorded as a standalone "operation_trace" event.
 *
 * @param context - The operation context (actor, source, operationId)
 * @param payload - The operation trace event payload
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
 * Trace a compilation event. Called when an operation is compiled into a
 * PreparedInvocation.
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

/**
 * Trace a submission event. Called when an operation is submitted to a provider.
 */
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

/**
 * Trace an execution event. Called when an operation enters/exits execution.
 */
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

/**
 * Trace a recovery event. Called when a remote operation is recovered.
 */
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

/**
 * Trace a QC/quality gate event. Called when quality assessment runs.
 */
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
 * Trace a submission_unknown event. Called when a provider accepts a submission
 * but does not return a remote job ID.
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
