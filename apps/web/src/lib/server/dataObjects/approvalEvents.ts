/**
 * Approval events — append-only audit trail for tool call approvals and
 * native audio+video workflow stage transitions.
 *
 * This module builds on the existing approval_events table (schema.ts) and
 * provides domain-level helpers for:
 * - Querying approval status of native audio+video operations
 * - Creating approval events for new workflow stages
 * - Audit logging for graph revisions and model operations
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md
 */

import { approvalEvents, type MarkArtLandDb } from "@markartland/db";
import { and, desc, eq, gte } from "drizzle-orm";
import type { DomainResult } from "./contracts";
import { domainFailure, domainSuccess } from "./contracts";

// ---------------------------------------------------------------------------
// Native audio+video workflow approval kinds
// ---------------------------------------------------------------------------

/**
 * Approval kind identifiers for the new native audio+video workflow stages.
 * These are stored in the toolName field of approval_events to distinguish
 * new workflow approvals from legacy tool approvals.
 */
export const NATIVE_WORKFLOW_APPROVAL_KINDS = {
  /** Approval for executing a native H3 FL2VA/Ref2VA generation operation. */
  NATIVE_GENERATION: "native_generation",
  /** Approval for running joint audio+video quality assessment. */
  NATIVE_QUALITY_ASSESSMENT: "native_quality_assessment",
  /** Approval for committing a new native audio+video operation graph revision. */
  NATIVE_GRAPH_COMMIT: "native_graph_commit",
  /** Approval for submitting a Seedance 2.5 generation request. */
  SEEDANCE_GENERATION: "seedance_generation",
  /** Approval for uploading an audio reference for native generation. */
  NATIVE_AUDIO_REFERENCE: "native_audio_reference",
  /** Approval for uploading a video reference with audio track. */
  NATIVE_VIDEO_REFERENCE: "native_video_reference",
} as const;

export type NativeWorkflowApprovalKind =
  (typeof NATIVE_WORKFLOW_APPROVAL_KINDS)[keyof typeof NATIVE_WORKFLOW_APPROVAL_KINDS];

// ---------------------------------------------------------------------------
// Approval event interface
// ---------------------------------------------------------------------------

export interface NativeApprovalEventInput {
  requestId: string;
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  /** Hash of the operation arguments (canonical JSON). */
  toolArgsHash: string;
  /** The native workflow approval kind. */
  approvalKind: NativeWorkflowApprovalKind;
  /** Workflow schema version this approval targets (2+ for native). */
  schemaVersion: number;
  actor: string;
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export interface NativeApprovalStatus {
  requestId: string;
  toolName: string;
  status: string;
  actor: string;
  reason: string | null;
  createdAt: number;
}

/**
 * Check the approval status of a native audio+video operation request.
 * Returns the latest approval event for the given request.
 */
export function getNativeOperationApproval(
  db: MarkArtLandDb,
  requestId: string,
): DomainResult<NativeApprovalStatus | null> {
  const events = db
    .select()
    .from(approvalEvents)
    .where(
      and(
        eq(approvalEvents.requestId, requestId),
        gte(approvalEvents.createdAt, Date.now() - 24 * 60 * 60 * 1000),
      ),
    )
    .orderBy(desc(approvalEvents.createdAt))
    .limit(1)
    .all();

  if (events.length === 0) return domainSuccess(null);

  const event = events[0];
  return domainSuccess({
    requestId: event.requestId,
    toolName: event.toolName,
    status: event.status,
    actor: event.actor,
    reason: event.reason,
    createdAt: event.createdAt,
  });
}

/**
 * List all pending (unresolved) approval events for native audio+video
 * operations in a project. Used by the reconciler and UI to check whether
 * operations can proceed.
 */
export function listPendingNativeApprovals(
  db: MarkArtLandDb,
  projectId: string,
  sinceMs?: number,
): NativeApprovalStatus[] {
  const conditions = [
    eq(approvalEvents.projectId, projectId),
    eq(approvalEvents.status, "requested"),
  ];
  if (sinceMs !== undefined) {
    conditions.push(gte(approvalEvents.createdAt, sinceMs));
  }
  return db
    .select()
    .from(approvalEvents)
    .where(and(...conditions))
    .orderBy(desc(approvalEvents.createdAt))
    .all()
    .map((event) => ({
      requestId: event.requestId,
      toolName: event.toolName,
      status: event.status,
      actor: event.actor,
      reason: event.reason,
      createdAt: event.createdAt,
    }));
}

/**
 * Check whether a given tool name corresponds to a native audio+video
 * workflow operation that requires new-style approval tracking.
 */
export function isNativeWorkflowApproval(toolName: string): boolean {
  const nativeKinds = new Set<string>(Object.values(NATIVE_WORKFLOW_APPROVAL_KINDS));
  return nativeKinds.has(toolName);
}