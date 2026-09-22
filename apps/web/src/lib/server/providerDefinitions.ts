import { type MarkArtLandDb, personalProviderDefinitions } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  type ConnectionKind,
  type ProviderDef,
  ProviderDefSchema,
  connectionKindsForDefinition,
  isPersonalProviderId,
  transportAllowsKind,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";

/**
 * Owner of "which provider definitions can this user actually see" (D-005).
 *
 * Before this file, every runtime consumer read `BUILTIN_PROVIDERS` directly,
 * which made a user's own registered connection invisible to the model
 * catalog, the default resolver, the scheduler and the workers. This module is
 * the single place that answers the question, so adding a provider definition
 * needs no new brand branch anywhere in the core routes or workers.
 *
 * The built-in definitions stay the source of truth for built-in ids. A
 * personal definition can never shadow one: ids carry a `personal_` prefix and
 * the lookup consults the built-in list FIRST.
 *
 * `ownerId` must be an internally trusted identity (an authenticated user, or
 * a task's project owner) — never a value taken from a request body. A `null`
 * owner gets built-ins only, which is exactly the system tier's view.
 */

/** Where a visible definition came from. */
export type ProviderDefinitionOrigin = "builtin" | "personal";

export interface VisibleProviderDefinition {
  def: ProviderDef;
  origin: ProviderDefinitionOrigin;
  /** The personal_provider_definitions row id; null for built-ins. */
  personalDefinitionId: string | null;
  /** Optimistic-lock counter for personal rows; null for built-ins. */
  revision: number | null;
  /** 1-based record id the definition was created under; null for built-ins. */
  requestId: string | null;
}

interface PersonalRow {
  id: string;
  definition: unknown;
  capabilities: unknown;
  revision: number;
  requestId: string;
  userId: string;
}

/**
 * Parses the stored JSON back into a `ProviderDef`. A row whose payload does
 * not satisfy the closed provider schema is DROPPED rather than repaired: a
 * silently half-valid definition would fail much later, inside a generation
 * call, with a misleading error.
 *
 * `ownerId` is compared defensively even though every caller already scopes
 * its SQL by user, so a future careless query cannot leak another user's
 * definition into a catalog.
 */
function parsePersonalRow(row: PersonalRow, ownerId: string): ProviderDef | null {
  if (row.userId !== ownerId) return null;
  const parsed = ProviderDefSchema.safeParse(row.definition);
  if (!parsed.success) return null;
  if (parsed.data.id !== row.id) return null;
  return parsed.data;
}

/** Personal definition rows owned by `ownerId`, oldest first. */
export function personalProviderDefinitionRows(
  db: MarkArtLandDb,
  ownerId: string,
): VisibleProviderDefinition[] {
  const rows = db
    .select({
      id: personalProviderDefinitions.id,
      userId: personalProviderDefinitions.userId,
      definition: personalProviderDefinitions.definition,
      revision: personalProviderDefinitions.revision,
      requestId: personalProviderDefinitions.requestId,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, ownerId))
    .all();
  const out: VisibleProviderDefinition[] = [];
  for (const row of rows) {
    const def = parsePersonalRow({ ...row, capabilities: [] }, ownerId);
    if (!def) continue;
    out.push({
      def,
      origin: "personal",
      personalDefinitionId: row.id,
      revision: row.revision,
      requestId: row.requestId,
    });
  }
  return out;
}

/**
 * Built-in definitions plus the owner's own, in that order. Built-ins come
 * first so an id collision can never resolve to a personal row, and the same
 * id is never returned twice.
 */
export function visibleProviderDefinitions(
  db: MarkArtLandDb,
  ownerId: string | null,
): ProviderDef[] {
  return visibleProviderDefinitionEntries(db, ownerId).map((entry) => entry.def);
}

/**
 * Same list as {@link visibleProviderDefinitions}, with the metadata the
 * settings view and the edit-conflict check need (origin / revision /
 * requestId).
 */
export function visibleProviderDefinitionEntries(
  db: MarkArtLandDb,
  ownerId: string | null,
): VisibleProviderDefinition[] {
  const entries: VisibleProviderDefinition[] = BUILTIN_PROVIDERS.map((def) => ({
    def,
    origin: "builtin" as const,
    personalDefinitionId: null,
    revision: null,
    requestId: null,
  }));
  if (!ownerId) return entries;
  const taken = new Set(entries.map((entry) => entry.def.id));
  for (const entry of personalProviderDefinitionRows(db, ownerId)) {
    if (taken.has(entry.def.id)) continue;
    taken.add(entry.def.id);
    entries.push(entry);
  }
  return entries;
}

/**
 * Exact-id lookup across the built-ins and the owner's own definitions.
 * Returns null — never a different provider — when nothing matches, so callers
 * fail with a stable "unavailable" error instead of silently running on
 * someone else's connection.
 */
export function findVisibleProviderDefinition(
  db: MarkArtLandDb,
  ownerId: string | null,
  providerId: string,
): ProviderDef | null {
  const builtin = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  if (builtin) return builtin;
  // A malformed id can never name a row we minted, so refuse it before it
  // reaches the database — the answer stays identical to "someone else's id".
  if (!isPersonalProviderId(providerId)) return null;
  if (!ownerId) return null;
  const entry = visibleProviderDefinitionEntries(db, ownerId).find(
    (candidate) => candidate.def.id === providerId,
  );
  return entry?.def ?? null;
}

/**
 * Stable identity of a definition's STRUCTURE for cache keys (D-007): a
 * personal definition's revision or a built-in's declared id+version. Editing
 * a definition's models must not read a stale discovery listing.
 */
export function providerDefinitionRevisionToken(
  db: MarkArtLandDb,
  providerId: string,
  ownerId: string | null,
): string {
  if (ownerId) {
    const row = db
      .select({
        revision: personalProviderDefinitions.revision,
        id: personalProviderDefinitions.id,
      })
      .from(personalProviderDefinitions)
      .where(
        and(
          eq(personalProviderDefinitions.id, providerId),
          eq(personalProviderDefinitions.userId, ownerId),
        ),
      )
      .get();
    if (row) return `${row.id}@${row.revision}`;
  }
  const builtin = BUILTIN_PROVIDERS.find((def) => def.id === providerId);
  return builtin ? `${builtin.id}@${builtin.version}` : `${providerId}@0`;
}

/**
 * The kinds a definition offers, restricted to the capabilities the connection
 * actually DECLARED. A definition may declare a capability before it has any
 * model for it (that is a legal draft), in which case it simply offers nothing
 * for that kind yet — the classified view shows "待添加模型" from the declared
 * list, not from this one.
 */
export function offeredKinds(def: ProviderDef): ConnectionKind[] {
  return connectionKindsForDefinition(def);
}

/** Whether an exact providerId/modelName pair is declared by a visible definition. */
export function visibleDefinitionDeclaresModel(
  defs: readonly ProviderDef[],
  providerId: string,
  kind: ConnectionKind,
  modelName: string,
): boolean {
  const def = defs.find((candidate) => candidate.id === providerId);
  if (!def) return false;
  return def.models.some(
    (model) =>
      model.kind === kind &&
      model.modelName === modelName &&
      transportAllowsKind(model.transport ?? def.transport, kind),
  );
}

/* ── stable, redacted diagnostics (D-005) ──────────────────────────────── */

export type ProviderResolutionFailureCode =
  | "unknown_provider"
  | "model_not_available"
  | "connection_not_enabled"
  | "kind_not_supported"
  | "invalid_internal_owner";

/**
 * A resolution failure that is safe to log and safe to show. It records the
 * user scope, provider id, model name, the layer that failed and a stable
 * code — and never a credential, a full request body or a URL with a
 * credential in it.
 */
export class ProviderResolutionError extends Error {
  constructor(
    readonly code: ProviderResolutionFailureCode,
    readonly layer: string,
    readonly detail: {
      ownerId: string | null;
      providerId: string | null;
      modelName: string | null;
      kind: ConnectionKind | null;
    },
    message?: string,
  ) {
    super(message ?? code);
  }

  /** Structured, redacted log line for the server log / stderr. */
  toLogRecord(): Record<string, string | null> {
    return {
      code: this.code,
      source: "providerDefinitions",
      layer: this.layer,
      ownerScope: this.detail.ownerId ? "user" : "system",
      providerId: this.detail.providerId,
      modelName: this.detail.modelName,
      kind: this.detail.kind,
    };
  }
}

/**
 * Guards an owner id that arrived from an internal boundary (a route's session,
 * a task's project row). A blank or non-string value is a programming error,
 * not a user error, so it throws instead of degrading to the system tier — a
 * silent degrade would run a user's generation on the official connection.
 */
export function assertInternalOwnerId(ownerId: string | null | undefined): string | null {
  if (ownerId === null || ownerId === undefined) return null;
  if (typeof ownerId !== "string" || !ownerId.trim()) {
    throw new ProviderResolutionError(
      "invalid_internal_owner",
      "assertInternalOwnerId",
      { ownerId: null, providerId: null, modelName: null, kind: null },
      "ownerId must be a non-blank internally trusted id, or null for the system tier",
    );
  }
  return ownerId;
}
