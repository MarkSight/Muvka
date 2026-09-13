/**
 * Generation derive API (D-011, T-E04-F05-019).
 *
 * Creates a new generation request derived from a source candidate output.
 * Supports variant, extend, and regenerate operations. Reuses the source
 * request's scope, capability resolver, and thread — the new request is
 * linked via parentRequestId and sourceCandidateId for lineage tracking.
 *
 * This route does NOT replace old results; it always creates a fresh
 * request/attempt pair so the original candidate is preserved (D-011).
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  type GenerationRequestFailure,
  createGenerationRequest,
} from "@/lib/server/dataObjects/generationRequestCommands";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { type MarkArtLandDb, generationRequestOutputs, generationRequests } from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
} from "@markartland/providers";
import type { GenerationCapabilityProfile } from "@markartland/shared";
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
    case "idempotency_conflict":
      return NextResponse.json({ error: "idempotency_conflict" }, { status: 409 });
  }
}

interface SourceCandidateData {
  outputId: string;
  requestId: string;
  threadId: string;
  recipe: Record<string, unknown>;
}

function lookupSourceCandidate(db: MarkArtLandDb, candidateId: string): SourceCandidateData | null {
  // The candidate could be a generation_request_outputs.id or a media version id.
  // First, try as a generation request output.
  const output = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.id, candidateId))
    .get();
  if (output) {
    const request = db
      .select({
        id: generationRequests.id,
        threadId: generationRequests.threadId,
        recipe: generationRequests.recipe,
      })
      .from(generationRequests)
      .where(eq(generationRequests.id, output.requestId))
      .get();
    if (!request) return null;
    return {
      outputId: output.id,
      requestId: request.id,
      threadId: request.threadId,
      recipe: request.recipe as Record<string, unknown>,
    };
  }

  // Fallback: try as a generation_request_outputs.mediaVersionId
  const outputByVersion = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
    })
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.mediaVersionId, candidateId))
    .get();
  if (outputByVersion) {
    const request = db
      .select({
        id: generationRequests.id,
        threadId: generationRequests.threadId,
        recipe: generationRequests.recipe,
      })
      .from(generationRequests)
      .where(eq(generationRequests.id, outputByVersion.requestId))
      .get();
    if (!request) return null;
    return {
      outputId: outputByVersion.id,
      requestId: request.id,
      threadId: request.threadId,
      recipe: request.recipe as Record<string, unknown>,
    };
  }

  return null;
}

export async function POST(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = DeriveBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { sourceCandidateId, operation, recipeOverrides } = parsed.data;
  const { db, taskCenter } = serverContext();

  // Look up the source candidate to find the thread and recipe.
  const source = lookupSourceCandidate(db, sourceCandidateId);
  if (!source) {
    return NextResponse.json({ error: "source_not_found" }, { status: 404 });
  }

  // Build the derived recipe: start from the source's recipe and apply
  // overrides. The operation is a lineage metadata tag on the request,
  // not a recipe mode change — the recipe keeps its original mode so that
  // capability resolution passes with the available profiles.
  const derivedRecipe: Record<string, unknown> = {
    ...source.recipe,
    ...recipeOverrides,
  };
  // Do NOT change recipe.mode here — the local ComfyUI profiles only
  // support "text", "first", and "reference" modes. The operation field
  // on the request row carries the derivation kind (variant/extend/regenerate)
  // as lineage metadata (D-011).

  // Create the new generation request using the same thread, scoped to
  // the current user.
  const outcome = createGenerationRequest(db, {
    userId,
    threadId: source.threadId,
    // Use a unique clientRequestId based on source + operation + timestamp
    // so repeated clicks always create new requests (never idempotency replays).
    clientRequestId: `derive:${source.outputId}:${operation}:${Date.now()}`,
    recipe: derivedRecipe,
    capabilityProfiles: GENERATION_PROFILE_REGISTRY,
    availability: resolveAvailability(db, userId),
  });
  if (!outcome.ok) return failureResponse(outcome);

  // Link the derivation lineage: update the new request's parentRequestId
  // and sourceCandidateId.
  db.update(generationRequests)
    .set({
      parentRequestId: source.requestId,
      sourceCandidateId: source.outputId,
      operation,
    })
    .where(eq(generationRequests.id, outcome.requestId))
    .run();

  return NextResponse.json({
    requestId: outcome.requestId,
    attemptId: outcome.attemptId,
    threadId: outcome.threadId,
    operation,
  });
}
