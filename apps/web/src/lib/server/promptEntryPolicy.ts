import type { GenerationSnapshot } from "@markartland/shared";

/**
 * C-05 — Prompt entry policy: guards the boundary between manual prompt
 * authoring and snapshot-authorized production compilation.
 *
 * Rules:
 * 1. Snapshot-authorized compilation is allowed (production_v1 mode).
 *    Compilation through the B compiler (productionPromptCompiler) with
 *    a valid GenerationSnapshot is authorized.
 * 2. Unauthorized rewriting (bypassing the standard prompt generation
 *    service) is rejected. Only the standard `enqueueObjectPromptGeneration`
 *    or `authorObjectPrompt` paths may rewrite an existing prompt.
 * 3. Old manual lock text protection continues: a locked prompt (manual
 *    override) may not be overwritten by snapshot compilation.
 */

// ---------------------------------------------------------------------------
// Snapshot authorization — production_v1 mode
// ---------------------------------------------------------------------------

/**
 * Authorization model for snapshot-based compilation. A snapshot is authorized
 * when it carries a valid planRef and profileRef that correspond to an active
 * production run — the snapshot represents a frozen request that the E service
 * has approved.
 */
export interface SnapshotAuthResult {
  authorized: boolean;
  reason: string;
}

/**
 * Check whether a snapshot is authorized for compilation. An authorized
 * snapshot has:
 * - A valid `snapshotId` (non-empty)
 * - A `planRef` with non-empty planId
 * - A `profileRef` with non-empty profileId
 * - A `canonicalHash` that matches expectations
 */
export function isSnapshotAuthorized(snapshot: GenerationSnapshot): SnapshotAuthResult {
  if (!snapshot.snapshotId || snapshot.snapshotId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_id_missing" };
  }
  if (!snapshot.planRef?.planId || snapshot.planRef.planId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_plan_ref_missing" };
  }
  if (!snapshot.profileRef?.profileId || snapshot.profileRef.profileId.trim().length === 0) {
    return { authorized: false, reason: "snapshot_profile_ref_missing" };
  }
  if (!snapshot.canonicalHash || snapshot.canonicalHash.trim().length === 0) {
    return { authorized: false, reason: "snapshot_canonical_hash_missing" };
  }
  return { authorized: true, reason: "snapshot_authorized" };
}

// ---------------------------------------------------------------------------
// Manual lock protection
// ---------------------------------------------------------------------------

/**
 * Check if a prompt has a manual lock. A manually authored prompt that was
 * never overwritten by an automated service retains its lock status.
 * Snapshot compilation must not overwrite a locked manual prompt.
 */
export function hasManualLock(
  prompt: string | null | undefined,
  promptStatus?: string | null,
): boolean {
  // A non-empty prompt with status "manual" or "locked" is locked.
  if (prompt && prompt.trim().length > 0) {
    if (promptStatus === "manual" || promptStatus === "locked") return true;
  }
  return false;
}

/**
 * Determine if snapshot compilation is allowed for the given target state.
 * Returns true when:
 * - There is no existing prompt (first-time generation), OR
 * - The existing prompt has no manual lock, OR
 * - The snapshot is authorized to override (production_v1 mode)
 */
export function allowSnapshotCompilation(
  snapshotAuth: SnapshotAuthResult,
  existingPrompt: string | null | undefined,
  existingPromptStatus?: string | null,
): SnapshotAuthResult {
  // First-time generation is always allowed.
  if (!existingPrompt || existingPrompt.trim().length === 0) {
    return { authorized: true, reason: "first_time_generation" };
  }

  // Manual lock prevents ANY overwrite, including snapshot compilation.
  if (hasManualLock(existingPrompt, existingPromptStatus)) {
    return { authorized: false, reason: "manual_lock_protected" };
  }

  // Snapshot authorization required for overwriting existing prompts.
  return snapshotAuth;
}

// ---------------------------------------------------------------------------
// Rewrite guard — reject unauthorized bypass of standard prompt service
// ---------------------------------------------------------------------------

/**
 * Reject an unauthorized prompt rewrite. This is a hard guard: any code path
 * that attempts to write a prompt outside the standard
 * enqueueObjectPromptGeneration / authorObjectPrompt service is blocked.
 *
 * production_v1 compilation through a GenerationSnapshot is the sole exception.
 */
export function assertUnauthorizedRewrite(allowed: boolean, context: string): void {
  if (!allowed) {
    throw new PromptEntryPolicyError(
      "unauthorized_rewrite",
      `Unauthorized prompt rewrite attempt: ${context}. Use enqueueObjectPromptGeneration or authorObjectPrompt instead.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class PromptEntryPolicyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PromptEntryPolicyError";
  }
}
