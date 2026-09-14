import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import {
  type GenerationProfileResolution,
  type GenerationProviderAvailabilityInput,
  resolveGenerationProfile,
} from "@markartland/providers";
import type { GenerationCapabilityProfile, GenerationRecipe } from "@markartland/shared";
import { canonicalGenerationRecipe, newId, normalizeGenerationRecipe } from "@markartland/shared";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { type CreationThreadDto, touchThreadOnSubmission } from "./creationThreadCommands.js";

/**
 * Generation request transaction commands (首页会话式生成与项目选择
 * D-006/D-016/D-024/D-025, T021).
 *
 * One submission is ONE SQLite transaction that freezes: the normalized
 * recipe, every input media version (hash + source scope), the capability
 * snapshot, the resolver trace, the first attempt and the `accepted` event.
 * The message stream is a projection of the event table — never a recovery
 * truth. Retries append attempt rows; nothing is ever overwritten.
 *
 * The route maps failure kinds to HTTP: thread/scope problems → 404/403,
 * `idempotency_conflict` → 409, `capability_conflict` / input problems → 422.
 * A distinct union is used because DomainErrorCode cannot express the
 * 409-vs-422 boundary the API contract (C-005) requires.
 */

export type GenerationRequestFailure =
  | { ok: false; kind: "thread_not_found" }
  | { ok: false; kind: "thread_deleted" }
  | { ok: false; kind: "scope_forbidden" }
  | { ok: false; kind: "invalid_recipe"; message: string }
  | { ok: false; kind: "idempotency_conflict" }
  | {
      ok: false;
      kind: "capability_conflict";
      conflicts: GenerationProfileResolution & { ok: false };
    }
  | { ok: false; kind: "input_version_missing"; mediaVersionId: string }
  | { ok: false; kind: "input_version_forbidden"; mediaVersionId: string };

export interface FrozenRequestInput {
  mediaVersionId: string;
  role: string;
  ordinal: number;
  label?: string;
  frozenHash: string;
  sourceScopeId: string;
}

export interface GenerationRequestOutcome {
  ok: true;
  requestId: string;
  threadId: string;
  scopeId: string;
  thread: CreationThreadDto;
  normalizedRecipe: GenerationRecipe;
  recipeHash: string;
  chosenProfile: { providerId: string; modelName: string; profileVersion: string } | null;
  resolverTrace: unknown;
  reused: boolean;
  attemptId: string;
}

export interface CreateGenerationRequestInput {
  userId: string;
  threadId: string;
  clientRequestId: string;
  recipe: unknown;
  capabilityProfiles: readonly GenerationCapabilityProfile[];
  availability: readonly GenerationProviderAvailabilityInput[];
  lineage?: {
    parentRequestId: string;
    sourceCandidateId: string;
    operation: "variant" | "extend" | "regenerate";
  };
}

/** Minimal writer surface shared by the outer db and transaction clients. */
type EventWriter = Pick<MarkArtLandDb, "select" | "insert">;

/**
 * Append one event with a per-request monotonic sequence (D-025). Accepts a
 * transaction client so callers keep the write atomic with their own updates.
 */
export function appendGenerationEvent(
  db: EventWriter,
  requestId: string,
  type: string,
  payload: Record<string, unknown>,
  atMs?: number,
): { id: string; seq: number } {
  const last = db
    .select({ maxSeq: sql<number>`coalesce(max(${generationEvents.seq}), 0)` })
    .from(generationEvents)
    .where(eq(generationEvents.requestId, requestId))
    .get();
  const seq = (last?.maxSeq ?? 0) + 1;
  const id = newId("gev");
  db.insert(generationEvents)
    .values({ id, requestId, seq, type, payload, createdAt: atMs ?? Date.now() })
    .run();
  return { id, seq };
}

function loadInputFacts(
  db: MarkArtLandDb,
  recipe: GenerationRecipe,
): Map<string, number | undefined> {
  const facts = new Map<string, number | undefined>();
  for (const input of recipe.inputs) {
    if (facts.has(input.mediaVersionId)) continue;
    const version = db
      .select({ durationMs: mediaAssetVersions.durationMs })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.id, input.mediaVersionId))
      .get();
    facts.set(
      input.mediaVersionId,
      version?.durationMs === null || version?.durationMs === undefined
        ? undefined
        : version.durationMs / 1000,
    );
  }
  return facts;
}

export function createGenerationRequest(
  db: MarkArtLandDb,
  input: CreateGenerationRequestInput,
): GenerationRequestOutcome | GenerationRequestFailure {
  const thread = db
    .select()
    .from(creationThreads)
    .where(eq(creationThreads.id, input.threadId))
    .get();
  if (!thread) return { ok: false, kind: "thread_not_found" };
  if (thread.deletedAt !== 0) return { ok: false, kind: "thread_deleted" };
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== input.userId) return { ok: false, kind: "thread_not_found" };
  } else {
    if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
    if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
    if (project.user_id !== input.userId) return { ok: false, kind: "thread_not_found" };
  }

  // --- normalize (pure, no side effects) ---
  let normalized: GenerationRecipe;
  try {
    normalized = normalizeGenerationRecipe(input.recipe);
  } catch (error) {
    return {
      ok: false,
      kind: "invalid_recipe",
      message: error instanceof Error ? error.message : "recipe invalid",
    };
  }
  const recipeHash = canonicalGenerationRecipe(normalized);

  // --- capability resolution (pure, no side effects) ---
  const inputFacts = [...loadInputFacts(db, normalized).entries()].map(
    ([mediaVersionId, durationSec]) => ({ mediaVersionId, durationSec }),
  );
  const resolution = resolveGenerationProfile({
    recipe: normalized,
    profiles: input.capabilityProfiles,
    availability: input.availability,
    inputFacts,
  });
  if (!resolution.ok) {
    return { ok: false, kind: "capability_conflict", conflicts: resolution };
  }

  // --- freeze everything in one transaction ---
  const timestamp = Date.now();
  const requestId = newId("greq");
  const attemptId = newId("gat");
  try {
    db.transaction((tx) => {
      // --- idempotency inside the transaction to prevent TOCTOU (C-011) ---
      const existing = tx
        .select()
        .from(generationRequests)
        .where(
          and(
            eq(generationRequests.threadId, input.threadId),
            eq(generationRequests.clientRequestId, input.clientRequestId),
          ),
        )
        .get();
      if (existing) {
        if (existing.recipeHash === recipeHash) {
          const attempt = tx
            .select()
            .from(generationAttempts)
            .where(eq(generationAttempts.requestId, existing.id))
            .orderBy(sql`ordinal ASC`)
            .get();
          throw new IdempotencySignal({
            ok: true,
            requestId: existing.id,
            threadId: existing.threadId,
            scopeId: existing.scopeId,
            thread: {
              id: thread.id,
              scopeId: thread.scopeId,
              scopeKind: scope.kind === "project" ? "project" : "private",
              projectId: scope.projectId,
              title: thread.title,
              titleSource: thread.titleSource === "user" ? "user" : "auto",
              forkedFromThreadId: thread.forkedFromThreadId,
              favorite: thread.favorite,
              deletedAt: thread.deletedAt,
              lastSubmittedAt: thread.lastSubmittedAt,
              createdAt: thread.createdAt,
              updatedAt: thread.updatedAt,
            },
            normalizedRecipe: existing.recipe as GenerationRecipe,
            recipeHash: existing.recipeHash,
            chosenProfile: null,
            resolverTrace: existing.resolverTrace,
            reused: true,
            attemptId: attempt?.id ?? "",
          });
        }
        throw new IdempotencySignal({ ok: false, kind: "idempotency_conflict" });
      }

      tx.insert(generationRequests)
        .values({
          id: requestId,
          scopeId: scope.id,
          threadId: thread.id,
          clientRequestId: input.clientRequestId,
          modality: normalized.modality,
          operation: input.lineage?.operation ?? operationForRecipe(normalized),
          parentRequestId: input.lineage?.parentRequestId ?? null,
          sourceCandidateId: input.lineage?.sourceCandidateId ?? null,
          state: "accepted",
          promptText: normalized.prompt.text,
          promptNegative: normalized.prompt.negative ?? null,
          recipe: normalized as unknown as Record<string, unknown>,
          recipeHash,
          capabilitySnapshot: {
            profileVersion: resolution.chosen.profile.profileVersion,
            profileId: resolution.chosen.profile.profileVersion,
            profilesOffered: input.capabilityProfiles.map((profile) => ({
              providerId: profile.providerId,
              modelName: profile.modelName,
              profileVersion: profile.profileVersion,
            })),
          },
          resolverTrace: resolution.trace as unknown as Record<string, unknown>,
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      for (const recipeInput of normalized.inputs) {
        const version = tx
          .select()
          .from(mediaAssetVersions)
          .where(eq(mediaAssetVersions.id, recipeInput.mediaVersionId))
          .get();
        if (!version) {
          throw new InputVersionError("input_version_missing", recipeInput.mediaVersionId);
        }
        // Version reuse is allowed within the user's own ownership or through
        // an active membership in the current scope (cross-scope reference).
        const owned = version.ownerUserId === input.userId;
        const member = tx
          .select({ id: mediaAssetMemberships.id })
          .from(mediaAssetMemberships)
          .where(
            and(
              eq(mediaAssetMemberships.scopeId, scope.id),
              eq(mediaAssetMemberships.mediaVersionId, version.id),
              eq(mediaAssetMemberships.state, "active"),
            ),
          )
          .get();
        if (!owned && !member) {
          throw new InputVersionError("input_version_forbidden", version.id);
        }
        tx.insert(generationRequestInputs)
          .values({
            id: newId("gri"),
            requestId,
            mediaVersionId: version.id,
            role: recipeInput.role,
            ordinal: recipeInput.ordinal,
            label: recipeInput.label ?? null,
            frozenHash: version.sha256,
            sourceScopeId: recipeInput.sourceScopeId ?? scope.id,
            createdAt: timestamp,
          })
          .run();
      }

      tx.insert(generationAttempts)
        .values({
          id: attemptId,
          requestId,
          ordinal: 0,
          state: "created",
          providerId: resolution.chosen.profile.providerId,
          profileId: resolution.chosen.profile.profileVersion,
          profileVersion: 1,
          wireSummary: {
            modelName: resolution.chosen.profile.modelName,
            channel: resolution.chosen.profile.channel,
            responseContract: resolution.chosen.profile.responseContract,
          },
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();

      // Candidate placeholders for the expected outputs of the first attempt.
      const expectedOutputs =
        normalized.modality === "image" ? (normalized.output.image?.count ?? 1) : 1;
      for (let ordinal = 0; ordinal < expectedOutputs; ordinal++) {
        tx.insert(generationRequestOutputs)
          .values({
            id: newId("gout"),
            requestId,
            attemptId,
            ordinal,
            mediaKind: normalized.modality === "image" ? "image" : "video",
            createdAt: timestamp,
            updatedAt: timestamp,
          })
          .run();
      }

      appendGenerationEvent(
        db,
        requestId,
        "accepted",
        {
          clientRequestId: input.clientRequestId,
          providerId: resolution.chosen.profile.providerId,
          modelName: resolution.chosen.profile.modelName,
        },
        timestamp,
      );
    });
  } catch (error) {
    if (error instanceof InputVersionError) {
      return { ok: false, kind: error.kind, mediaVersionId: error.versionId };
    }
    if (error instanceof IdempotencySignal) {
      return error.result;
    }
    throw error;
  }

  touchThreadOnSubmission(db, thread.id, normalized.prompt.text, timestamp);
  return {
    ok: true,
    requestId,
    threadId: thread.id,
    scopeId: scope.id,
    thread: {
      id: thread.id,
      scopeId: thread.scopeId,
      scopeKind: scope.kind === "project" ? "project" : "private",
      projectId: scope.projectId,
      title: thread.title,
      titleSource: thread.titleSource === "user" ? "user" : "auto",
      forkedFromThreadId: thread.forkedFromThreadId,
      favorite: thread.favorite,
      deletedAt: thread.deletedAt,
      lastSubmittedAt: timestamp,
      createdAt: thread.createdAt,
      updatedAt: timestamp,
    },
    normalizedRecipe: normalized,
    recipeHash,
    chosenProfile: {
      providerId: resolution.chosen.profile.providerId,
      modelName: resolution.chosen.profile.modelName,
      profileVersion: resolution.chosen.profile.profileVersion,
    },
    resolverTrace: resolution.trace,
    reused: false,
    attemptId,
  };
}

/**
 * Thrown inside the transaction to signal an idempotency hit (reuse or
 * conflict) so the outer catch can return the appropriate result without
 * committing any new rows.
 */
class IdempotencySignal extends Error {
  constructor(
    public readonly result: GenerationRequestOutcome | GenerationRequestFailure,
  ) {
    super("idempotency");
    this.name = "IdempotencySignal";
  }
}

class InputVersionError extends Error {
  constructor(
    public readonly kind: "input_version_missing" | "input_version_forbidden",
    public readonly versionId: string,
  ) {
    super(`${kind}: ${versionId}`);
  }
}

function operationForRecipe(recipe: GenerationRecipe): string {
  if (recipe.mode === "edit") return "edit";
  if (recipe.mode === "extend") return "extend";
  if (recipe.mode === "regenerate") return "regenerate";
  return "generate";
}

// ---------------------------------------------------------------------------
// Read paths for the stream API and timeline (C-006 / D-006)
// ---------------------------------------------------------------------------

export interface GenerationRequestReadModel {
  ok: true;
  request: typeof generationRequests.$inferSelect;
  attempts: (typeof generationAttempts.$inferSelect)[];
  outputs: (typeof generationRequestOutputs.$inferSelect)[];
}

/** Owner-checked request read; foreign requests read as not found. */
export function getGenerationRequestForUser(
  db: MarkArtLandDb,
  userId: string,
  requestId: string,
): GenerationRequestReadModel | GenerationRequestFailure {
  const request = db
    .select()
    .from(generationRequests)
    .where(eq(generationRequests.id, requestId))
    .get();
  if (!request) return { ok: false, kind: "thread_not_found" };
  const scope = db
    .select()
    .from(creationScopes)
    .where(eq(creationScopes.id, request.scopeId))
    .get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, kind: "thread_not_found" };
  } else {
    if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
    if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
    if (project.user_id !== userId) return { ok: false, kind: "thread_not_found" };
  }
  const attempts = db
    .select()
    .from(generationAttempts)
    .where(eq(generationAttempts.requestId, requestId))
    .orderBy(sql`ordinal ASC`)
    .all();
  const outputs = db
    .select()
    .from(generationRequestOutputs)
    .where(eq(generationRequestOutputs.requestId, requestId))
    .orderBy(sql`ordinal ASC`)
    .all();
  return { ok: true, request, attempts, outputs };
}

export interface GenerationEventRow {
  id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

/** Event projection with Last-Event-ID resume (strictly after `afterSeq`). */
export function listGenerationEvents(
  db: MarkArtLandDb,
  userId: string,
  requestId: string,
  afterSeq = 0,
  limit = 200,
): { ok: true; events: GenerationEventRow[] } | GenerationRequestFailure {
  const access = getGenerationRequestForUser(db, userId, requestId);
  if (!access.ok) return access;
  const rows = db
    .select({
      id: generationEvents.id,
      seq: generationEvents.seq,
      type: generationEvents.type,
      payload: generationEvents.payload,
      createdAt: generationEvents.createdAt,
    })
    .from(generationEvents)
    .where(and(eq(generationEvents.requestId, requestId), gt(generationEvents.seq, afterSeq)))
    .orderBy(sql`seq ASC`)
    .limit(Math.min(Math.max(limit, 1), 500))
    .all();
  return { ok: true, events: rows };
}

// ---------------------------------------------------------------------------
// Timeline reads: requests of one thread, paginated (D-005/C-003)
// ---------------------------------------------------------------------------

export interface GenerationRequestOutputDto {
  id: string;
  requestId: string;
  ordinal: number;
  state: string;
  hasNativeAudio: boolean;
  lateResult: boolean;
  mediaVersionId: string | null;
  errorReason: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  mediaKind: string | null;
}

export interface GenerationRequestSummaryDto {
  id: string;
  state: string;
  modality: string;
  promptText: string;
  createdAt: number;
  parentRequestId: string | null;
  operation: string | null;
  outputs: GenerationRequestOutputDto[];
}

export interface GenerationRequestListPage {
  items: GenerationRequestSummaryDto[];
  nextCursor: string | null;
}

/** Every output row for a page of requests, joined with its media version's
 * technical metadata (width/height/durationMs) — the timeline card needs
 * these to render a candidate without a second round-trip per output. */
function outputsByRequestId(
  db: MarkArtLandDb,
  requestIds: readonly string[],
): Map<string, GenerationRequestOutputDto[]> {
  const byRequest = new Map<string, GenerationRequestOutputDto[]>();
  if (requestIds.length === 0) return byRequest;
  const rows = db
    .select({
      id: generationRequestOutputs.id,
      requestId: generationRequestOutputs.requestId,
      ordinal: generationRequestOutputs.ordinal,
      state: generationRequestOutputs.state,
      hasNativeAudio: generationRequestOutputs.hasNativeAudio,
      lateResult: generationRequestOutputs.lateResult,
      mediaVersionId: generationRequestOutputs.mediaVersionId,
      errorReason: generationRequestOutputs.errorReason,
      mediaKind: generationRequestOutputs.mediaKind,
      width: mediaAssetVersions.width,
      height: mediaAssetVersions.height,
      durationMs: mediaAssetVersions.durationMs,
    })
    .from(generationRequestOutputs)
    .leftJoin(
      mediaAssetVersions,
      eq(mediaAssetVersions.id, generationRequestOutputs.mediaVersionId),
    )
    .where(inArray(generationRequestOutputs.requestId, [...requestIds]))
    .orderBy(generationRequestOutputs.ordinal)
    .all();
  for (const row of rows) {
    const list = byRequest.get(row.requestId) ?? [];
    list.push(row);
    byRequest.set(row.requestId, list);
  }
  return byRequest;
}

function decodeRequestCursor(cursor: string): { createdAt: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0) return null;
  const createdAt = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id) return null;
  return { createdAt, id };
}

/** Owner-checked, cursor-stable request listing for the timeline (40/page). */
export function listGenerationRequestsForThread(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
  input: { cursor?: string; limit?: number } = {},
): { ok: true; page: GenerationRequestListPage } | GenerationRequestFailure {
  const access = getGenerationThreadAccess(db, userId, threadId);
  if (!access.ok) return access;
  const limit = Math.min(Math.max(input.limit ?? 40, 1), 50);
  const conditions = [eq(generationRequests.threadId, threadId)];
  if (input.cursor) {
    const decoded = decodeRequestCursor(input.cursor);
    if (!decoded) {
      return { ok: false, kind: "invalid_recipe", message: "非法请求游标" };
    }
    conditions.push(
      sql`(${generationRequests.createdAt} < ${decoded.createdAt} OR (${generationRequests.createdAt} = ${decoded.createdAt} AND ${generationRequests.id} < ${decoded.id}))`,
    );
  }
  const rows = db
    .select({
      id: generationRequests.id,
      state: generationRequests.state,
      modality: generationRequests.modality,
      promptText: generationRequests.promptText,
      createdAt: generationRequests.createdAt,
      parentRequestId: generationRequests.parentRequestId,
      operation: generationRequests.operation,
    })
    .from(generationRequests)
    .where(and(...conditions))
    .orderBy(sql`${generationRequests.createdAt} DESC, ${generationRequests.id} DESC`)
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  // Candidate outputs (mediaVersionId/errorReason/state, width/height/duration
  // via the media version join) — without this the timeline can only ever
  // show the request's own state label, never the actual generated result.
  const outputs = outputsByRequestId(
    db,
    pageRows.map((row) => row.id),
  );
  const page: GenerationRequestSummaryDto[] = pageRows.map((row) => ({
    ...row,
    outputs: outputs.get(row.id) ?? [],
  }));
  const last = page[page.length - 1];
  return {
    ok: true,
    page: {
      items: page,
      nextCursor: hasMore && last ? `${last.createdAt}:${last.id}` : null,
    },
  };
}

function getGenerationThreadAccess(
  db: MarkArtLandDb,
  userId: string,
  threadId: string,
): { ok: true } | GenerationRequestFailure {
  const thread = db.select().from(creationThreads).where(eq(creationThreads.id, threadId)).get();
  if (!thread || thread.deletedAt !== 0) return { ok: false, kind: "thread_not_found" };
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, thread.scopeId)).get();
  if (!scope) return { ok: false, kind: "thread_not_found" };
  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, kind: "thread_not_found" };
    return { ok: true };
  }
  if (!scope.projectId) return { ok: false, kind: "thread_not_found" };
  const project = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(scope.projectId) as { user_id: string; deleted_at: number } | undefined;
  if (!project || project.deleted_at !== 0) return { ok: false, kind: "thread_not_found" };
  if (project.user_id !== userId) return { ok: false, kind: "thread_not_found" };
  return { ok: true };
}
