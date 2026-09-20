import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type GenerationRequestFailure,
  createGenerationRequest,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { creationGenerationTaskInput } from "@/lib/server/taskSubmission";
import { type MarkArtLandDb, tasks } from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
} from "@markartland/providers";
import type { GenerationCapabilityProfile } from "@markartland/shared";
import type { CreateTaskInput, TaskCenter, TaskRow } from "@markartland/tasks";
import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Unified generation submit API (C-005, D-002/D-024, T-E05-F03-028).
 *
 * ONE entrypoint for creation-home submissions: `createGenerationRequest`
 * freezes the normalized recipe, capability snapshot, resolver trace and first
 * attempt in a single transaction, and exactly one `creation_generation` task
 * is enqueued for it — the same task type and queue every legacy generation
 * worker already rides (there is no second dispatch path).
 *
 * Ownership and scope truth are always server-derived: the body carries only
 * `{threadId, recipe, requestId}`, and any forged `userId`/`projectId`/
 * `scopeId` is rejected by the strict schema (D-022). The idempotency key is
 * (threadId, clientRequestId): the same key with the same recipe hash replays
 * the frozen request (`reused: true`), the same key with different content
 * reads as 409 — never a silent overwrite (D-024).
 */

// 2026-09-13: the composer connects ONLY to this deployment's local ComfyUI
// (MiniMax H3 Config A, load-balanced across 3 GPUs) — the cloud vendor
// profiles (hailuo-minimax/vidu/seedance) have no configured connection here
// and are intentionally not offered; see COMFYUI_LOCAL_GENERATION_PROFILES.
const GENERATION_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] =
  COMFYUI_LOCAL_GENERATION_PROFILES;

/**
 * Real availability, scoped to the signed-in user's own tier (personal →
 * system fallback — same precedence as every other job dispatch, see
 * docs/designs/2026-08-20-用户绑定LLM连接隔离.md). A registry provider is
 * "connected" only when it actually has an enabled provider_configs row for
 * this user — replaces the old always-"connected" placeholder, which used to
 * let an unconfigured cloud profile outrank (and then fail behind) the real
 * local connection.
 */
function resolveAvailability(
  db: MarkArtLandDb,
  userId: string,
): GenerationProviderAvailabilityInput[] {
  const enabled = new Set(
    enabledProviderConfigsForOwner(db, userId).map((entry) => entry.config.providerId),
  );
  return [...new Set(GENERATION_PROFILE_REGISTRY.map((profile) => profile.providerId))].map(
    (providerId) => ({
      providerId,
      state: enabled.has(providerId) ? ("connected" as const) : ("unavailable" as const),
    }),
  );
}

const SubmitBodySchema = z
  .object({
    threadId: z.string().min(1).max(128),
    recipe: z.unknown(),
    requestId: z.string().min(1).max(128),
  })
  .strict();

function findCreationGenerationTask(db: MarkArtLandDb, requestId: string): TaskRow | undefined {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.type, "creation_generation"),
        // relatedObject is the task → object binding written from the frozen
        // request; payload.requestId mirrors it for worker consumption.
        sql`json_extract(${tasks.relatedObject}, '$.id') = ${requestId}`,
      ),
    )
    .get();
}

/**
 * At most ONE task per frozen generation request, forever (C-005 idempotency).
 *
 * `createOrReuseActive` alone is not enough: it only matches pending/running
 * rows, so a replay landing after the first task reached a terminal state
 * would enqueue a SECOND paid provider job for the same request. The lookup
 * therefore spans every task state; the transactional `createOrReuseActive`
 * behind it heals the crash window (request transaction committed, task
 * creation never ran) and closes the concurrent-replay race.
 */
function ensureCreationGenerationTask(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  requestId: string,
  taskInput: CreateTaskInput,
): TaskRow {
  const existing = findCreationGenerationTask(db, requestId);
  if (existing) return existing;
  return taskCenter.createOrReuseActive(taskInput).task;
}

function failureResponse(failure: GenerationRequestFailure): NextResponse {
  switch (failure.kind) {
    case "thread_not_found":
    case "thread_deleted":
    case "scope_forbidden":
      // Foreign, missing and soft-deleted threads are indistinguishable (统一 404).
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    case "invalid_recipe":
      return NextResponse.json({ error: "invalid_recipe" }, { status: 422 });
    case "capability_conflict":
      // Forwarded verbatim: the resolver's failure shape (per-profileRef
      // conflicts + trace + normalizedRecipe) is what the composer renders.
      return NextResponse.json(
        { error: "capability_conflict", conflicts: failure.conflicts },
        { status: 422 },
      );
    case "input_version_missing":
    case "input_version_forbidden":
      return NextResponse.json(
        { error: failure.kind, mediaVersionId: failure.mediaVersionId },
        { status: 422 },
      );
    case "idempotency_conflict":
      return NextResponse.json({ error: "idempotency_conflict" }, { status: 409 });
  }
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = SubmitBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const outcome = createGenerationRequest(db, {
    userId,
    threadId: parsed.data.threadId,
    clientRequestId: parsed.data.requestId,
    recipe: parsed.data.recipe,
    capabilityProfiles: GENERATION_PROFILE_REGISTRY,
    availability: resolveAvailability(db, userId),
  });
  if (!outcome.ok) return failureResponse(outcome);

  // Scope truth comes from the frozen request's scope — never from the client.
  // Private scopes project the "" projectId sentinel (NOT NULL column, D-022).
  const task = ensureCreationGenerationTask(
    db,
    taskCenter,
    outcome.requestId,
    creationGenerationTaskInput(
      {
        id: outcome.scopeId,
        kind: outcome.thread.scopeKind,
        projectId: outcome.thread.projectId,
      },
      { requestId: outcome.requestId, attemptId: outcome.attemptId },
    ),
  );

  return NextResponse.json({
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    taskId: task.id,
    threadId: outcome.threadId,
    // Request-level replay flag: true when the same (threadId, clientRequestId)
    // key was frozen before — the task id above is still the one and only task.
    reused: outcome.reused,
    normalizedRecipe: outcome.normalizedRecipe,
    chosenProfile: outcome.chosenProfile,
    resolverTrace: outcome.resolverTrace,
  });
}
