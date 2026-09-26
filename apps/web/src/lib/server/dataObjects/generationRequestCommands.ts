import { createHash } from "node:crypto";
import type { MarkArtLandDb } from "@markartland/db";
import {
  comfyApiFiles,
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
  tasks,
} from "@markartland/db";
import {
  type GenerationProfileResolution,
  type GenerationProviderAvailabilityInput,
  resolveGenerationProfile,
} from "@markartland/providers";
import type { GenerationCapabilityProfile, GenerationRecipe } from "@markartland/shared";
import { canonicalGenerationRecipe, newId, normalizeGenerationRecipe } from "@markartland/shared";
import type { CreateTaskInput, TaskCenter, TaskRow } from "@markartland/tasks";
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
  | { ok: false; kind: "input_version_forbidden"; mediaVersionId: string }
  | { ok: false; kind: "workflow_missing"; modelName: string };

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
  // D-005: prompt enhancement has no execution owner in this deployment — an
  // explicit `true` is rejected before any row is created instead of being
  // stored and silently ignored ("看起来有高级参数"的无效控制不留存).
  if (normalized.controls.promptEnhancement) {
    return {
      ok: false,
      kind: "invalid_recipe",
      message:
        "prompt_enhancement_unsupported: 本部署尚未接入提示词增强 owner，请关闭增强开关后重试",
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

  // --- D-004: freeze the bound workflow identity and content summary ---
  // A comfy profile carries its workflow binding in the model name
  // (`comfyui-<model>:<workflowId>`). The referenced row must exist NOW: a
  // missing binding is a typed rejection (re-select), never a silent
  // dispatch against a different workflow, and the row's content hash is
  // frozen so a later re-registration is detected before any provider call.
  const workflowBinding = freezeWorkflowBinding(db, resolution.chosen.profile.modelName);
  if (!workflowBinding.ok) return workflowBinding;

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

      // D-005: when the user left the seed unspecified, one is generated NOW
      // and frozen into the stored recipe — every re-execution of this request
      // replays the same sampler seed. The idempotency hash above stays keyed
      // on the input as-submitted, so a network replay reuses (never 409s on).
      const storedRecipe: GenerationRecipe =
        normalized.controls.seed === undefined
          ? {
              ...normalized,
              controls: {
                ...normalized.controls,
                seed: Math.floor(Math.random() * 4_294_967_296),
              },
            }
          : normalized;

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
          recipe: storedRecipe as unknown as Record<string, unknown>,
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
            // D-004 frozen workflow binding: dispatch verifies this hash
            // before any provider call and never falls back to another row.
            ...(workflowBinding.workflowId
              ? {
                  workflowId: workflowBinding.workflowId,
                  workflowHash: workflowBinding.workflowHash,
                }
              : {}),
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
  constructor(public readonly result: GenerationRequestOutcome | GenerationRequestFailure) {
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

const COMFY_MODEL_WORKFLOW_RE = /^(comfyui-[a-z0-9-]+):(.+)$/;

/**
 * D-004: resolve the workflow a comfy profile is bound to and hash its
 * content for the frozen wire summary. Non-comfy profiles bind nothing.
 * A pinned id without a row is a typed `workflow_missing` rejection —
 * the caller re-selects, the submission never silently rebinds.
 */
function freezeWorkflowBinding(
  db: MarkArtLandDb,
  chosenModelName: string,
):
  | { ok: true; workflowId: string | null; workflowHash: string | null }
  | { ok: false; kind: "workflow_missing"; modelName: string } {
  const parsed = COMFY_MODEL_WORKFLOW_RE.exec(chosenModelName);
  if (!parsed) return { ok: true, workflowId: null, workflowHash: null };
  const workflowId = parsed[2];
  if (!workflowId) return { ok: true, workflowId: null, workflowHash: null };
  const row = db
    .select({ json: comfyApiFiles.json })
    .from(comfyApiFiles)
    .where(eq(comfyApiFiles.id, workflowId))
    .get();
  if (!row) return { ok: false, kind: "workflow_missing", modelName: chosenModelName };
  return {
    ok: true,
    workflowId,
    workflowHash: createHash("sha256").update(row.json).digest("hex"),
  };
}

// ---------------------------------------------------------------------------
// Durable submission owner: request/attempt → task handoff (D-002)
// ---------------------------------------------------------------------------

export type DeriveOperation = "variant" | "extend" | "regenerate";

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
 * creation never ran) and closes the concurrent-replay race. Ordinary
 * submissions and derivations both ride THIS owner — there is no second
 * dispatch path (D-002).
 */
export function ensureCreationGenerationTask(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  requestId: string,
  taskInput: CreateTaskInput,
): TaskRow {
  const existing = findCreationGenerationTask(db, requestId);
  if (existing) return existing;
  return taskCenter.createOrReuseActive(taskInput).task;
}

// ---------------------------------------------------------------------------
// Derived recipes: real operation semantics over the frozen source (D-002)
// ---------------------------------------------------------------------------

export interface DerivedRecipeSourceVersion {
  id: string;
  sha256: string;
  mediaKind: string;
}

export type BuildDerivedRecipeInput = {
  sourceRecipe: GenerationRecipe;
  operation: DeriveOperation;
  /** The stored version backing the source candidate, when it has one. */
  sourceVersion: DerivedRecipeSourceVersion | null;
  overrides?: Record<string, unknown>;
};

/**
 * Build the derived recipe for one lineage operation. The output is a
 * candidate recipe JSON — `createGenerationRequest` normalizes and freezes it
 * like any other submission, so capability resolution stays the single gate
 * that decides whether an operation can actually execute here.
 *
 * Semantics (D-002): variant = the source recipe re-sampled with a fresh seed
 * plus the caller's overrides; regenerate = the source recipe re-sampled
 * without overrides; extend = the source candidate wired as `edit_target`.
 * The seed is always dropped so a new one is generated and frozen at
 * execution (D-005: an unset seed is generated by the submission owner).
 * Preserved inputs (reference images, first frames) re-enter the provider
 * payload through the ordinary frozen-input pipeline. Modes the deployed
 * provider capability does not support (extend, and any source-media
 * conditioning the profiles don't accept) resolve as `capability_conflict`
 * — an explanatory rejection with no rows, never a disguised plain
 * generation.
 */
export function buildDerivedRecipe(input: BuildDerivedRecipeInput): Record<string, unknown> {
  const { sourceRecipe, operation, sourceVersion, overrides } = input;
  const reSampled = {
    ...sourceRecipe,
    controls: { ...sourceRecipe.controls, seed: undefined },
  } as Record<string, unknown>;
  if (operation === "extend") {
    if (!sourceVersion) {
      // An extend needs something to extend; without a stored version there is
      // nothing to wire as the edit target.
      throw new DeriveRecipeError("source_media_missing");
    }
    return {
      ...reSampled,
      mode: "extend",
      inputs: [
        {
          mediaVersionId: sourceVersion.id,
          role: "edit_target",
          ordinal: 0,
          frozenHash: sourceVersion.sha256,
        },
      ],
    };
  }
  if (operation === "variant" && overrides && Object.keys(overrides).length > 0) {
    return { ...reSampled, ...overrides };
  }
  return reSampled;
}

/** Raised for derive recipes that cannot be built from the given source. */
export class DeriveRecipeError extends Error {
  constructor(public readonly kind: "source_media_missing") {
    super(kind);
    this.name = "DeriveRecipeError";
  }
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
  /**
   * The recipe's frozen `output.video.aspect` / `output.image.aspect`
   * (2026-09-25) — `null` for a legacy/malformed stored recipe or a video's
   * `"adaptive"` choice (no fixed shape promised). The one aspect signal
   * available BEFORE any output has pixel dimensions, so an in-progress
   * candidate's placeholder can match the requested orientation instead of
   * defaulting to portrait regardless of what was actually asked for.
   */
  aspect: string | null;
  outputs: GenerationRequestOutputDto[];
}

/** Reads the frozen aspect off a stored recipe row; never throws on bad JSON. */
function aspectFromStoredRecipe(recipe: unknown): string | null {
  if (!recipe || typeof recipe !== "object") return null;
  const output = (recipe as { output?: unknown }).output;
  if (!output || typeof output !== "object") return null;
  const modality = (recipe as { modality?: unknown }).modality;
  const branch =
    modality === "image"
      ? (output as { image?: unknown }).image
      : modality === "video"
        ? (output as { video?: unknown }).video
        : null;
  if (!branch || typeof branch !== "object") return null;
  const aspect = (branch as { aspect?: unknown }).aspect;
  return typeof aspect === "string" && aspect !== "adaptive" ? aspect : null;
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
      recipe: generationRequests.recipe,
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
  const page: GenerationRequestSummaryDto[] = pageRows.map((row) => {
    const { recipe, ...rest } = row;
    return {
      ...rest,
      aspect: aspectFromStoredRecipe(recipe),
      outputs: outputs.get(row.id) ?? [],
    };
  });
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

/* --- Private-space records (我的空间 · 记录, 2026-09-24) ---------------------- */

export type GenerationRecordStatus = "all" | "active" | "succeeded" | "failed";

const RECORD_STATES: Record<Exclude<GenerationRecordStatus, "all">, string[]> = {
  active: ["draft", "accepted", "queued", "running"],
  succeeded: ["succeeded", "partially_succeeded"],
  failed: ["failed", "cancelled"],
};

export interface GenerationRecordDto extends GenerationRequestSummaryDto {
  threadId: string;
  threadTitle: string;
}

export interface GenerationRecordPage {
  items: GenerationRecordDto[];
  nextCursor: string | null;
}

/**
 * Every generation of the caller's PRIVATE creation space across all of its
 * live sessions, newest first — the records tab. Ownership comes from the
 * private scope row (owner = caller); soft-deleted sessions are excluded.
 * Same cursor format and output join as the per-thread timeline.
 */
export function listPrivateGenerationRecords(
  db: MarkArtLandDb,
  userId: string,
  input: { status?: GenerationRecordStatus; query?: string; cursor?: string; limit?: number } = {},
): { ok: true; page: GenerationRecordPage } | GenerationRequestFailure {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 50);
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, userId)))
    .get();
  if (!scope) return { ok: true, page: { items: [], nextCursor: null } };
  const conditions = [eq(generationRequests.scopeId, scope.id), eq(creationThreads.deletedAt, 0)];
  const status = input.status ?? "all";
  if (status !== "all") conditions.push(inArray(generationRequests.state, RECORD_STATES[status]));
  const query = input.query?.trim();
  if (query) {
    // "!" escapes LIKE wildcards typed by the user (a raw backslash would
    // reach SQLite doubled through the tagged template).
    const like = `%${query.replace(/[!%_]/g, (char) => `!${char}`)}%`;
    conditions.push(
      sql`(${generationRequests.promptText} LIKE ${like} ESCAPE '!' OR ${creationThreads.title} LIKE ${like} ESCAPE '!')`,
    );
  }
  if (input.cursor) {
    const decoded = decodeRequestCursor(input.cursor);
    if (!decoded) return { ok: false, kind: "invalid_recipe", message: "非法请求游标" };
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
      threadId: generationRequests.threadId,
      threadTitle: creationThreads.title,
      recipe: generationRequests.recipe,
    })
    .from(generationRequests)
    .innerJoin(creationThreads, eq(creationThreads.id, generationRequests.threadId))
    .where(and(...conditions))
    .orderBy(sql`${generationRequests.createdAt} DESC, ${generationRequests.id} DESC`)
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const outputs = outputsByRequestId(
    db,
    pageRows.map((row) => row.id),
  );
  const items: GenerationRecordDto[] = pageRows.map((row) => {
    const { recipe, ...rest } = row;
    return {
      ...rest,
      aspect: aspectFromStoredRecipe(recipe),
      outputs: outputs.get(row.id) ?? [],
    };
  });
  const last = items[items.length - 1];
  return {
    ok: true,
    page: { items, nextCursor: hasMore && last ? `${last.createdAt}:${last.id}` : null },
  };
}
