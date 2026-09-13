/**
 * Generation derive client (T-E04-F05-019).
 *
 * Client-side API for creating derived generation requests from an existing
 * candidate output. Supports variant, extend, and regenerate operations
 * (D-011: sourceCandidateId + operation → creates new generation
 * request/attempt).
 */

import { requestJson } from "../api";

export type DeriveOperation = "variant" | "extend" | "regenerate";

export interface DeriveInput {
  sourceCandidateId: string;
  recipeOverrides?: Record<string, unknown>;
}

export interface DeriveResult {
  requestId: string;
  attemptId: string;
  threadId: string;
  operation: DeriveOperation;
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
    },
  });
  if (!result.ok) throw new Error(`derive_failed_${result.failure.status}`);
  return result.data;
}
