import { type MarkArtLandDb, comfyApiFiles, modelBindings, providerConfigs } from "@markartland/db";
import type { BUILTIN_PROVIDERS } from "@markartland/providers";
import { newId, now } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { repairInvalidDefaultModelBindings } from "../defaultModels";
import {
  hydrateProviderConfig,
  providerInputValuesFingerprint,
  sealProviderInputValues,
} from "../secrets";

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
 */
export function upsertProviderConfig(
  db: MarkArtLandDb,
  def: (typeof BUILTIN_PROVIDERS)[number],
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
    const id = newId("pcf");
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
  def: (typeof BUILTIN_PROVIDERS)[number],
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
  const row = { id: newId("cwf"), ...input, status: "adapting", createdAt: now() };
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
