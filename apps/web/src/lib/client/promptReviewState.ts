/**
 * Prompt review (candidate) state for the enhance-on flow.
 *
 * D-004: enhance mode is auto/on/off. `on` produces candidates before commit;
 * `off` keeps the existing direct-write path; `auto` defers to a named threshold.
 * D-006: success -> ready, validation/audit failure -> error, failure path
 * performs zero DB writes.
 * D-007: prefer the G1 three-state confirm primitive; if G1 is not ready, use
 * an equivalent inline three-button fallback. This module owns the state shape
 * so both carriers render the same transitions.
 */

import type { EnhanceMode } from "./generationBarState";

export type ReviewStatus = "idle" | "generating" | "ready" | "error";

export interface ReviewCandidate {
  before: string;
  after: string;
  startedAt: number;
}

export interface PromptReviewState {
  status: ReviewStatus;
  candidate: ReviewCandidate | null;
  error: string | null;
  enhanceMode: EnhanceMode;
}

export function initialReviewState(mode: EnhanceMode): PromptReviewState {
  return {
    status: "idle",
    candidate: null,
    error: null,
    enhanceMode: mode,
  };
}

/** D-004: should a generation request produce candidates before commit? */
export function shouldProduceCandidate(
  mode: EnhanceMode,
  textLength: number,
  autoThreshold: number,
): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return textLength >= autoThreshold;
}

export function beginCandidate(before: string, mode: EnhanceMode): PromptReviewState {
  return {
    status: "generating",
    candidate: { before, after: "", startedAt: Date.now() },
    error: null,
    enhanceMode: mode,
  };
}

export function settleCandidate(
  after: string,
  before: string,
  mode: EnhanceMode,
): PromptReviewState {
  return {
    status: "ready",
    candidate: { before, after, startedAt: Date.now() },
    error: null,
    enhanceMode: mode,
  };
}

export function failCandidate(reason: string, mode: EnhanceMode): PromptReviewState {
  return {
    status: "error",
    candidate: null,
    error: reason,
    enhanceMode: mode,
  };
}

export function clearCandidate(mode: EnhanceMode): PromptReviewState {
  return initialReviewState(mode);
}

/**
 * D-007: the G1 carrier contract. If G1 is available the consuming component
 * passes it in; otherwise the component renders the inline three-button fallback
 * with the same shape so the state machine is identical either way.
 */
export interface ReviewCarrierProps {
  status: ReviewStatus;
  before: string;
  after: string;
  onAccept: (finalText: string) => void;
  onDiscard: () => void;
}
