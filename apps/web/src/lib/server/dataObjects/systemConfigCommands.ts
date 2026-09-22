import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  comfyApiFiles,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
} from "@markartland/db";
import {
  type ExistingPersonalModelRef,
  PERSONAL_PROVIDER_ID_PREFIX,
  type ProviderDef,
  ProviderDefSchema,
  conflictingPersonalModelRefs,
  isPersonalProviderId,
  newId,
  now,
} from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { repairInvalidDefaultModelBindings } from "../defaultModels";
import {
  hydrateProviderConfig,
  providerInputValuesFingerprint,
  sealProviderInputValues,
} from "../secrets";

/**
 * Content-addressed identity for a ComfyUI workflow row: the same
 * (kind, name, json) re-imported into a clean database deterministically
 * lands on the same id, so re-registration never orphans frozen workflow
 * references (D-004). Rows created before this scheme keep their ids.
 */
export function comfyWorkflowStableId(kind: string, name: string, json: string): string {
  return `cwf_${createHash("sha256")
    .update(`${kind}\u0000${name}\u0000${json}`)
    .digest("hex")
    .slice(0, 16)}`;
}

/** Saving connection inputs whose merged values still miss a required input. */
export class MissingRequiredProviderInputs extends Error {
  constructor(readonly keys: string[]) {
    super("missing_required_inputs");
  }
}

/**
 * `ownerId=null` writes the system-tier row (admin's shared connection,
 * unchanged behavior). A non-null `ownerId` writes that user's personal
 * override row — `/api/me/providers/*` is the only caller that passes one.
 * Both `/api/providers/*` (admin) and `/api/me/providers/*` call this same
 * function so there is exactly one write owner for provider_configs.
 *
 * `def` is typed as the generic `ProviderDef` (not the built-in literal union)
 * because a personal definition built from a user's own submission is a
 * first-class provider here — it flows through the same sealing, masking and
 * required-input checks as a built-in one.
 */
export function upsertProviderConfig(
  db: MarkArtLandDb,
  def: ProviderDef,
  patch: {
    enabled?: boolean;
    inputValues?: Record<string, string>;
    /** Explicit clear of declared input keys (e.g. a saved password). */
    clearKeys?: readonly string[];
    enabledModels?: string[];
    concurrency?: number | null;
    rateLimitPerMin?: number | null;
  },
  ownerId: string | null = null,
  /** Pre-generated config id, so the caller can seal secrets inside its own transaction. */
  configId?: string,
) {
  const ownerClause = ownerId
    ? eq(providerConfigs.userId, ownerId)
    : isNull(providerConfigs.userId);
  const existing = db
    .select()
    .from(providerConfigs)
    .where(and(eq(providerConfigs.providerId, def.id), ownerClause))
    .get();
  const savingValues = patch.inputValues !== undefined || patch.clearKeys !== undefined;
  if (existing) {
    // Stored rows keep secrets as refs, so credential changes are only visible
    // on hydrated values. Snapshot BEFORE the new secret is written under the
    // same ref, then compare after.
    const beforeFingerprint = providerInputValuesFingerprint(
      hydrateProviderConfig({ inputValues: existing.inputValues }).inputValues,
    );
    const inputValues = savingValues
      ? sealProviderInputValues({
          configId: existing.id,
          def,
          existing: existing.inputValues,
          submitted: patch.inputValues ?? {},
          clearKeys: patch.clearKeys,
        })
      : undefined;
    if (inputValues !== undefined) assertRequiredInputs(def, inputValues, patch.clearKeys);
    // A credential change voids the stored connection-test verdict — the old
    // result must not keep validating the new values. An enable toggle does
    // the same: the verdict predates a state change the user just made.
    const credentialsChanged =
      (inputValues !== undefined &&
        providerInputValuesFingerprint(hydrateProviderConfig({ inputValues }).inputValues) !==
          beforeFingerprint) ||
      patch.enabled !== undefined;
    db.update(providerConfigs)
      .set({
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(inputValues ? { inputValues } : {}),
        ...(credentialsChanged ? { lastTestAt: null, lastTestOk: null } : {}),
        ...(patch.enabledModels ? { enabledModels: patch.enabledModels } : {}),
        ...(patch.concurrency !== undefined ? { concurrency: patch.concurrency } : {}),
        ...(patch.rateLimitPerMin !== undefined ? { rateLimitPerMin: patch.rateLimitPerMin } : {}),
      })
      .where(eq(providerConfigs.id, existing.id))
      .run();
  } else {
    const id = configId ?? newId("pcf");
    const inputValues = savingValues
      ? sealProviderInputValues({
          configId: id,
          def,
          submitted: patch.inputValues ?? {},
          clearKeys: patch.clearKeys,
        })
      : {};
    if (savingValues) assertRequiredInputs(def, inputValues, patch.clearKeys);
    db.insert(providerConfigs)
      .values({
        id,
        providerId: def.id,
        userId: ownerId,
        enabled: patch.enabled ?? false,
        inputValues,
        enabledModels: patch.enabledModels ?? [],
        concurrency: patch.concurrency ?? null,
        rateLimitPerMin: patch.rateLimitPerMin ?? null,
      })
      .run();
  }
  // The global default binding only needs to stay valid against the system
  // tier (every user's fallback) — a personal-tier write must not perturb it.
  if (!ownerId) repairInvalidDefaultModelBindings(db);
}

/**
 * Required inputs are checked against the MERGED values (submitted ∪ saved),
 * so re-saving just the base URL keeps an already-stored API key valid. Keys
 * explicitly cleared in the same call are exempt — the removal is intentional
 * and must not be silently kept.
 */
function assertRequiredInputs(
  def: ProviderDef,
  mergedInputValues: Record<string, string>,
  clearedKeys?: readonly string[],
) {
  const cleared = new Set(clearedKeys);
  const missing = def.inputs
    .filter((input) => input.required && !mergedInputValues[input.key] && !cleared.has(input.key))
    .map((input) => input.key);
  if (missing.length > 0) throw new MissingRequiredProviderInputs(missing);
}

/** Idempotent: deleting a row that doesn't exist (already gone, or never existed) is a no-op. */
export function deleteProviderConfig(db: MarkArtLandDb, providerId: string, ownerId: string): void {
  db.delete(providerConfigs)
    .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, ownerId)))
    .run();
}

export function upsertGlobalModelBinding(
  db: MarkArtLandDb,
  input: {
    kind: "text" | "image" | "video" | "tts";
    slot: string;
    providerId: string;
    modelName: string;
  },
) {
  const existing = db
    .select()
    .from(modelBindings)
    .where(
      and(
        isNull(modelBindings.projectId),
        eq(modelBindings.kind, input.kind),
        eq(modelBindings.slot, input.slot),
      ),
    )
    .get();
  if (existing)
    db.update(modelBindings)
      .set({ providerId: input.providerId, modelName: input.modelName })
      .where(eq(modelBindings.id, existing.id))
      .run();
  else
    db.insert(modelBindings)
      .values({ id: newId("bnd"), projectId: null, ...input })
      .run();
}

export function createComfyWorkflowFile(
  db: MarkArtLandDb,
  input: { name: string; kind: "image" | "video" | "audio"; json: string },
) {
  // Content-addressed identity: re-importing the same workflow (same kind,
  // name and json) reuses the row instead of minting a second id that would
  // silently orphan every frozen request pinned to the original (D-004).
  const id = comfyWorkflowStableId(input.kind, input.name, input.json);
  const existing = db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, id)).get();
  if (existing) {
    db.update(comfyApiFiles)
      .set({ status: "adapting", errorReason: null })
      .where(eq(comfyApiFiles.id, id))
      .run();
    return { ...existing, status: "adapting", errorReason: null };
  }
  const row = { id, ...input, status: "adapting" as const, errorReason: null, createdAt: now() };
  db.insert(comfyApiFiles).values(row).run();
  return row;
}
export function failComfyWorkflowFile(db: MarkArtLandDb, id: string, reason: string) {
  db.update(comfyApiFiles)
    .set({ status: "failed", errorReason: reason })
    .where(eq(comfyApiFiles.id, id))
    .run();
}
export function deleteComfyWorkflowFile(db: MarkArtLandDb, id: string) {
  return db.delete(comfyApiFiles).where(eq(comfyApiFiles.id, id)).run().changes;
}

/* ── personal provider definitions (D-006) ─────────────────────────────── */

/**
 * A submitted create whose `requestId` is already stored. When the stored body
 * matches the new one this is a retry (idempotent success); when it differs it
 * is a genuine conflict — the client reused a retry key for a different form.
 */
export class PersonalProviderRequestConflict extends Error {
  constructor(readonly providerId: string) {
    super("request_conflict");
  }
}

/** A submitted update whose `expectedRevision` no longer matches the row. */
export class PersonalProviderRevisionConflict extends Error {
  constructor(
    readonly providerId: string,
    readonly currentRevision: number,
  ) {
    super("revision_conflict");
  }
}

/** A submitted create whose model id collides with another of the user's definitions. */
export class PersonalProviderModelConflict extends Error {
  constructor(
    readonly providerId: string,
    readonly kind: string,
    readonly modelName: string,
  ) {
    super("provider_in_use");
  }
}

/** A write aimed at a personal definition that this user does not own. */
export class PersonalProviderNotFound extends Error {
  constructor(readonly providerId: string) {
    super("unknown_provider");
  }
}

export interface PersonalProviderDefinitionInput {
  id: string;
  userId: string;
  requestId: string;
  definition: ProviderDef;
  capabilities: readonly string[];
  revision: number;
}

/**
 * True when a stored row's definition is byte-identical to the candidate, so a
 * resubmitted form is recognised as the same submission rather than a new one.
 * Comparisons use a stable key order rather than object identity.
 */
function sameDefinitionIgnoringId(stored: unknown, candidate: ProviderDef): boolean {
  const { id: _storedId, ...rest } = (stored ?? {}) as Record<string, unknown>;
  const { id: _candidateId, ...candidateRest } = candidate as unknown as Record<string, unknown>;
  return stableJson(rest) === stableJson(candidateRest);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
}

/**
 * Create a personal definition AND its disabled connection row in ONE
 * transaction (D-006). Either both land or neither does: a half-written
 * definition would advertise a provider whose credential row is missing, and
 * the user's retry could then mint a duplicate.
 *
 * The same `(userId, requestId)` with the same body returns the original row
 * (a form retry after a lost response); with a different body it throws
 * {@link PersonalProviderRequestConflict}. The requestId is NEVER the provider
 * id — the id is minted here with the `personal_` prefix so a personal
 * definition can never shadow a built-in one.
 */
export function createPersonalProviderDefinition(
  db: MarkArtLandDb,
  input: {
    userId: string;
    requestId: string;
    definition: ProviderDef;
    capabilities: readonly string[];
    /** Connection values; secrets are sealed into the existing secret store. */
    inputValues?: Record<string, string>;
    enabled?: boolean;
  },
): { providerId: string; revision: number; reused: boolean; configId: string } {
  const existing = db
    .select()
    .from(personalProviderDefinitions)
    .where(
      and(
        eq(personalProviderDefinitions.userId, input.userId),
        eq(personalProviderDefinitions.requestId, input.requestId),
      ),
    )
    .get();
  if (existing) {
    // The stored payload was re-keyed to the minted id, so the comparison
    // ignores `id` — a retry of the same form must be recognised as the same
    // submission, not a conflicting one.
    if (!sameDefinitionIgnoringId(existing.definition, input.definition)) {
      throw new PersonalProviderRequestConflict(existing.id);
    }
    const config = db
      .select({ id: providerConfigs.id })
      .from(providerConfigs)
      .where(
        and(eq(providerConfigs.providerId, existing.id), eq(providerConfigs.userId, input.userId)),
      )
      .get();
    return {
      providerId: existing.id,
      revision: existing.revision,
      reused: true,
      configId: config?.id ?? "",
    };
  }

  const providerId = newId(PERSONAL_PROVIDER_ID_PREFIX.slice(0, -1));
  const configId = newId("pcf");
  const timestamp = now();
  // The caller builds the runtime definition before the id exists, so the
  // placeholder id is replaced here with the one actually minted. Both the
  // stored payload and the credential row must carry it: the resolver rejects
  // a row whose payload id and row id disagree, and a mismatched credential row
  // would leave the connection permanently "not configured".
  const definition: ProviderDef = { ...input.definition, id: providerId };

  // D-002: a model id may not be claimed by two of this user's definitions
  // under two different categories — a bare `modelName` reference (the legacy
  // `enabledModels` semantic) would otherwise be ambiguous. Built-in
  // definitions are out of scope: they belong to no user and cannot be edited.
  const siblings: ExistingPersonalModelRef[] = [];
  for (const row of db
    .select({
      id: personalProviderDefinitions.id,
      definition: personalProviderDefinitions.definition,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, input.userId))
    .all()) {
    const parsed = ProviderDefSchema.safeParse(row.definition);
    if (!parsed.success) continue;
    for (const model of parsed.data.models) {
      siblings.push({ providerId: row.id, kind: model.kind, modelName: model.modelName });
    }
  }
  const conflicts = conflictingPersonalModelRefs(
    { providerId, models: definition.models },
    siblings,
  );
  const firstConflict = conflicts[0];
  if (firstConflict) {
    throw new PersonalProviderModelConflict(
      firstConflict.providerId,
      firstConflict.kind,
      firstConflict.modelName,
    );
  }

  db.transaction((tx) => {
    tx.insert(personalProviderDefinitions)
      .values({
        definition: definition as unknown as Record<string, unknown>,
        id: providerId,
        userId: input.userId,
        capabilities: [...input.capabilities],
        revision: 1,
        requestId: input.requestId,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    upsertProviderConfig(
      db,
      definition,
      {
        enabled: input.enabled ?? false,
        inputValues: input.inputValues ?? {},
        enabledModels: [],
      },
      input.userId,
      configId,
    );
  });
  return { providerId, revision: 1, reused: false, configId };
}

/**
 * Optimistic-lock update of a personal definition. `expectedRevision` must
 * match the stored row or nothing is written and the caller answers 409 — two
 * open editors cannot silently overwrite each other.
 *
 * Only this definition's own row changes; the credential row keeps its id, so
 * a model edit never invalidates the user's saved API key.
 */
export function updatePersonalProviderDefinition(
  db: MarkArtLandDb,
  input: {
    userId: string;
    providerId: string;
    expectedRevision: number;
    definition?: ProviderDef;
    capabilities?: readonly string[];
  },
): { providerId: string; revision: number } {
  const existing = db
    .select()
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, input.providerId))
    .get();
  if (!existing || existing.userId !== input.userId) {
    // A row owned by someone else is reported exactly like a missing one, so
    // the endpoint never confirms that another user's id exists.
    throw new PersonalProviderNotFound(input.providerId);
  }
  if (existing.revision !== input.expectedRevision) {
    throw new PersonalProviderRevisionConflict(input.providerId, existing.revision);
  }
  const nextRevision = existing.revision + 1;
  const changes = db
    .update(personalProviderDefinitions)
    .set({
      ...(input.definition
        ? { definition: input.definition as unknown as Record<string, unknown> }
        : {}),
      ...(input.capabilities ? { capabilities: [...input.capabilities] } : {}),
      revision: nextRevision,
      updatedAt: now(),
    })
    .where(
      and(
        eq(personalProviderDefinitions.id, input.providerId),
        eq(personalProviderDefinitions.userId, input.userId),
        eq(personalProviderDefinitions.revision, input.expectedRevision),
      ),
    )
    .run().changes;
  if (changes !== 1) {
    const current = db
      .select({ revision: personalProviderDefinitions.revision })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, input.providerId))
      .get();
    throw new PersonalProviderRevisionConflict(input.providerId, current?.revision ?? 0);
  }
  return { providerId: input.providerId, revision: nextRevision };
}

/**
 * Remove a personal definition, its credential row and its discovery cache
 * entries atomically. Deleting an object that is already gone is a no-op (the
 * route answers 204); another user's id is reported as unknown.
 *
 * Reference protection (bound defaults, project bindings, live tasks, external
 * files) is checked by the route BEFORE calling this, so a definition that is
 * still in use never reaches here.
 */
export function deletePersonalProviderDefinition(
  db: MarkArtLandDb,
  input: { userId: string; providerId: string },
): { deleted: boolean } {
  const existing = db
    .select({ id: personalProviderDefinitions.id })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, input.providerId))
    .get();
  if (existing && !definitionIsOwnedBy(db, input.providerId, input.userId)) {
    throw new PersonalProviderNotFound(input.providerId);
  }
  if (!existing) return { deleted: false };
  db.transaction((tx) => {
    tx.delete(providerConfigs)
      .where(
        and(
          eq(providerConfigs.providerId, input.providerId),
          eq(providerConfigs.userId, input.userId),
        ),
      )
      .run();
    tx.delete(personalProviderDefinitions)
      .where(
        and(
          eq(personalProviderDefinitions.id, input.providerId),
          eq(personalProviderDefinitions.userId, input.userId),
        ),
      )
      .run();
    // Discovery listings are keyed by providerId: a deleted definition must not
    // leave a cached listing behind for a future row that reuses the name.
    db.$client
      .prepare("DELETE FROM settings WHERE key LIKE ?")
      .run(`model_discovery:${input.providerId}:%`);
    // Tombstone owned by this user. It is what makes a REPEAT delete of your
    // own already-removed connection an idempotent 204 while another user's id
    // still answers 404 — the two cases are otherwise indistinguishable once
    // the row is gone. It carries no definition and no credential.
    db.$client
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(deletedDefinitionSettingsKey(input.userId, input.providerId), String(now()));
  });
  return { deleted: true };
}

/** Settings key that records "this user already deleted this definition". */
export function deletedDefinitionSettingsKey(userId: string, providerId: string): string {
  return `deleted_provider_definition:${userId}:${providerId}`;
}

/** True when this user previously deleted this definition (repeat-delete → 204). */
export function definitionWasDeletedBy(
  db: MarkArtLandDb,
  providerId: string,
  userId: string,
): boolean {
  if (!isPersonalProviderId(providerId)) return false;
  return Boolean(
    db.$client
      .prepare("SELECT 1 FROM settings WHERE key = ?")
      .get(deletedDefinitionSettingsKey(userId, providerId)),
  );
}

/** Ownership check used by the route before any cross-user decision. */
export function definitionIsOwnedBy(
  db: MarkArtLandDb,
  providerId: string,
  userId: string,
): boolean {
  if (!isPersonalProviderId(providerId)) return false;
  const row = db
    .select({ userId: personalProviderDefinitions.userId })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, providerId))
    .get();
  return row?.userId === userId;
}
