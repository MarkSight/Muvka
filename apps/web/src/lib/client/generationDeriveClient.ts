/**
 * Generation derive client (T-E04-F05-019; D-002 closure 2026-09-21).
 *
 * Client-side API for creating derived generation requests from an existing
 * candidate output. Supports variant, extend, and regenerate operations
 * (D-011: sourceCandidateId + operation → creates a new generation
 * request/attempt and enqueues its execution task).
 */

import { requestJson } from "../api";

export type DeriveOperation = "variant" | "extend" | "regenerate";

export interface DeriveInput {
  sourceCandidateId: string;
  recipeOverrides?: Record<string, unknown>;
  /**
   * Idempotency key for this submission: the same key with the same content
   * replays the same request/task instead of executing twice (D-002). Callers
   * generate one fresh key per user action.
   */
  clientRequestId?: string;
}

export interface DeriveResult {
  requestId: string;
  attemptId: string;
  threadId: string;
  operation: DeriveOperation;
  taskId: string;
  reused: boolean;
}

/** Create a derived generation request from a source candidate. */
export async function createDerivation(
  input: DeriveInput & { operation: DeriveOperation },
): Promise<DeriveResult> {
  const result = await requestJson<DeriveResult>("/api/generations/derive", {
    method: "POST",
    json: {
      sourceCandidateId: input.sourceCandidateId,
      operation: input.operation,
      recipeOverrides: input.recipeOverrides ?? {},
      ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
    },
  });
  if (!result.ok) throw new Error(`derive_failed_${result.failure.status}`);
  return result.data;
}
