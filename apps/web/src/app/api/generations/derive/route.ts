/**
 * Generation derive API (D-011, T-E04-F05-019; D-002 closure 2026-09-21).
 *
 * Creates a new generation request derived from a source candidate output.
 * Supports variant, extend, and regenerate operations. Reuses the source
 * request's scope, capability resolver, and thread — the new request is
 * linked via parentRequestId and sourceCandidateId for lineage tracking.
 *
 * This route does NOT replace old results; it always creates a fresh
 * request/attempt pair so the original candidate is preserved (D-011).
 *
 * D-002 (2026-09-21): a derivation is a REAL submission. The derived recipe
 * is built by the shared owner from the source request's frozen recipe, and
 * exactly one `creation_generation` task is enqueued through the same durable
 * handoff owner ordinary submissions use — a successful response means the
 * work is queued, not just recorded. `clientRequestId` (optional body field)
 * is the idempotency key: the same key with the same content replays the same
 * request and task; a lost task (request frozen, enqueue interrupted) heals
 * on replay; the same key with different content is a 409.
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { scheduleThreadTitleGeneration } from "@/lib/server/creationThreadTitle";
import {
  DeriveRecipeError,
  type GenerationRequestFailure,
  buildDerivedRecipe,
  createGenerationRequest,
  ensureCreationGenerationTask,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { creationGenerationTaskInput } from "@/lib/server/taskSubmission";
import {
  type MarkArtLandDb,
  generationRequestOutputs,
  generationRequests,
  mediaAssetVersions,
} from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
} from "@markartland/providers";
import type { GenerationCapabilityProfile, GenerationRecipe } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

// 2026-09-13: the composer connects ONLY to this deployment's local ComfyUI
// (MiniMax H3 Config A, load-balanced across 3 GPUs) — the cloud vendor
// profiles (hailuo-minimax/vidu/seedance) have no configured connection here
// and are intentionally not offered; see COMFYUI_LOCAL_GENERATION_PROFILES.
const GENERATION_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] =
  COMFYUI_LOCAL_GENERATION_PROFILES;

const DeriveBodySchema = z
  .object({
    sourceCandidateId: z.string().min(1).max(128),
    operation: z.enum(["variant", "extend", "regenerate"]),
    recipeOverrides: z.record(z.unknown()).optional().default({}),
    // Optional idempotency key: the same key replays the same request/task
    // (network retry, or a replay after a crash between freeze and enqueue).
    // Absent → every call is a fresh submission (legacy client behavior).
    clientRequestId: z.string().min(1).max(128).optional(),
  })
  .strict();

/**
 * Real availability, scoped to the signed-in user's own tier (personal →
 * system fallback — same precedence as every other job dispatch).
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

function failureResponse(failure: GenerationRequestFailure): NextResponse {
  switch (failure.kind) {
    case "thread_not_found":
    case "thread_deleted":
    case "scope_forbidden":
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    case "invalid_recipe":
      return NextResponse.json({ error: "invalid_recipe" }, { status: 422 });
    case "capability_conflict":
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
    case "workflow_missing":
      // D-004: the profile's pinned workflow row is gone — re-register or
      // re-select instead of silently dispatching another workflow.
      return NextResponse.json(
        { error: "workflow_missing", modelName: failure.modelName },
        { status: 422 },
      );
    case "idempotency_conflict":
      return NextResponse.json({ error: "idempotency_conflict" }, { status: 409 });
  }
}

interface SourceCandidateData {
  outputId: string;
  requestId: string;
  threadId: string;
  recipe: Record<string, unknown>;
  /** The stored version backing this candidate, when it has been materialized. */
  sourceVersion: { id: string; sha256: string; mediaKind: string } | null;
}

function lookupSourceCandidate(db: MarkArtLandDb, candidateId: string): SourceCandidateData | null {
  // The candidate could be a generation_request_outputs.id or a media version id.
  // First, try as a generation request output.
  const output = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.id, candidateId))
    .get();
  const outputRow =
    output ??
    db
      .select({
        id: generationRequestOutputs.id,
        requestId: generationRequestOutputs.requestId,
        mediaVersionId: generationRequestOutputs.mediaVersionId,
      })
      .from(generationRequestOutputs)
      .where(eq(generationRequestOutputs.mediaVersionId, candidateId))
      .get();
  if (!outputRow) return null;

  const request = db
    .select({
      id: generationRequests.id,
      threadId: generationRequests.threadId,
      recipe: generationRequests.recipe,
    })
    .from(generationRequests)
    .where(eq(generationRequests.id, outputRow.requestId))
    .get();
  if (!request) return null;

  let sourceVersion: SourceCandidateData["sourceVersion"] = null;
  if (outputRow.mediaVersionId) {
    const version = db
      .select({
        id: mediaAssetVersions.id,
        sha256: mediaAssetVersions.sha256,
        mediaKind: mediaAssetVersions.mediaKind,
      })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, outputRow.mediaVersionId))
      .get();
    if (version) sourceVersion = version;
  }

  return {
    outputId: outputRow.id,
    requestId: request.id,
    threadId: request.threadId,
    recipe: request.recipe as Record<string, unknown>,
    sourceVersion,
  };
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = DeriveBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { sourceCandidateId, operation, recipeOverrides, clientRequestId } = parsed.data;
  const { db, taskCenter } = serverContext();

  // Look up the source candidate to find the thread, recipe and stored media.
  const source = lookupSourceCandidate(db, sourceCandidateId);
  if (!source) {
    return NextResponse.json({ error: "source_not_found" }, { status: 404 });
  }

  // Build the derived recipe with real operation semantics (D-002): variant /
  // regenerate re-sample the frozen recipe with a fresh seed, extend wires the
  // source candidate as the edit target. Capability resolution below is the
  // single gate — an operation the deployed profiles cannot execute comes back
  // as an explanatory 422 with no rows, never as a disguised plain generation.
  let derivedRecipe: Record<string, unknown>;
  try {
    derivedRecipe = buildDerivedRecipe({
      sourceRecipe: source.recipe as GenerationRecipe,
      operation,
      sourceVersion: source.sourceVersion,
      overrides: recipeOverrides,
    });
  } catch (error) {
    if (error instanceof DeriveRecipeError) {
      return NextResponse.json({ error: error.kind }, { status: 422 });
    }
    throw error;
  }

  // Create the new generation request using the same thread, scoped to
  // the current user. The idempotency key is (threadId, clientRequestId):
  // caller-supplied when the client wants replay protection, otherwise a
  // unique value per call so repeated clicks stay fresh submissions.
  const outcome = createGenerationRequest(db, {
    userId,
    threadId: source.threadId,
    clientRequestId: clientRequestId ?? `derive:${source.outputId}:${operation}:${Date.now()}`,
    recipe: derivedRecipe,
    capabilityProfiles: GENERATION_PROFILE_REGISTRY,
    availability: resolveAvailability(db, userId),
    lineage: {
      parentRequestId: source.requestId,
      sourceCandidateId: source.outputId,
      operation,
    },
  });
  if (!outcome.ok) return failureResponse(outcome);

  // Same auto-title fill as the submit route: harmless no-op once the thread
  // carries a heuristic or user title. Fire-and-forget — see creationThreadTitle.ts.
  scheduleThreadTitleGeneration(db, outcome.threadId, {
    promptText: outcome.normalizedRecipe.prompt.text,
  });

  // D-002: the durable handoff — exactly one creation_generation task per
  // frozen request, through the shared submission owner. A replay after a
  // crash between freeze and enqueue heals here instead of re-executing.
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
    threadId: outcome.threadId,
    operation,
    taskId: task.id,
    reused: outcome.reused,
  });
}
