import { type MarkArtLandDb, settings } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { type ModelKind, ProviderConfigSchema } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { encodeModelRef, parseModelRef } from "./modelRef";
import { type ProviderConfigTier, configRowForScope } from "./providerConfigResolution";

/**
 * Owner of a user's explicit per-kind default model selection (D-004):
 * which model, from which provider, resolved against which scope (the user's
 * personal connection or the shared official system connection). The resolver
 * in this file is the single source every consumer shares — generation,
 * retry, background recovery and the sidebar status lights all read it, and
 * an explicit default whose connection went away must surface
 * "connection_unavailable" instead of silently falling back to a paid
 * official source.
 */

export const PersonalModelScope = z.enum(["user", "system"]);
export type PersonalModelScope = z.infer<typeof PersonalModelScope>;

const PersonalModelDefault = z
  .object({
    providerId: z.string().min(1).max(128),
    modelName: z.string().min(1).max(256),
    scope: PersonalModelScope,
  })
  .strict();
export type PersonalModelDefault = z.infer<typeof PersonalModelDefault>;

const DefaultsByKind = z
  .object({
    text: PersonalModelDefault.optional(),
    image: PersonalModelDefault.optional(),
    video: PersonalModelDefault.optional(),
    tts: PersonalModelDefault.optional(),
  })
  .strict();

const SETTINGS_PREFIX = "personal_model_defaults:";
const KINDS = ["text", "image", "video", "tts"] as const;

function settingsKey(userId: string): string {
  return `${SETTINGS_PREFIX}${userId}`;
}

function readDefaults(
  db: MarkArtLandDb,
  userId: string,
): Partial<Record<ModelKind, PersonalModelDefault>> {
  const row = db
    .select()
    .from(settings)
    .where(eq(settings.key, settingsKey(userId)))
    .get();
  if (!row) return {};
  try {
    return DefaultsByKind.parse(JSON.parse(row.value));
  } catch {
    return {};
  }
}

function writeDefaults(
  db: MarkArtLandDb,
  userId: string,
  defaults: Partial<Record<ModelKind, PersonalModelDefault>>,
): void {
  const value = JSON.stringify(defaults);
  db.insert(settings)
    .values({ key: settingsKey(userId), value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

export function personalDefaultForKind(
  db: MarkArtLandDb,
  userId: string,
  kind: ModelKind,
): PersonalModelDefault | null {
  return readDefaults(db, userId)[kind] ?? null;
}

export class OwnerModelSourceError extends Error {
  constructor(
    readonly code:
      | "unknown_provider"
      | "model_not_available"
      | "connection_not_enabled"
      | "invalid_kind",
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * Save (or replace) the user's default model for one kind. The chosen source
 * must be an enabled connection in the chosen scope, the model must be legal
 * there (declared by the provider or present in the connection's enabled
 * models), and its capability must match the kind.
 */
export function setPersonalModelDefault(
  db: MarkArtLandDb,
  userId: string,
  input: {
    kind: ModelKind;
    providerId: string;
    modelName: string;
    scope: PersonalModelScope;
  },
): void {
  const kind = KINDS.includes(input.kind as (typeof KINDS)[number])
    ? (input.kind as ModelKind)
    : null;
  if (!kind) throw new OwnerModelSourceError("invalid_kind");
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === input.providerId);
  if (!def) throw new OwnerModelSourceError("unknown_provider");

  const scopeOwner = input.scope === "user" ? userId : null;
  const row = configRowForScope(db, input.providerId, scopeOwner);
  if (!row || !row.enabled) throw new OwnerModelSourceError("connection_not_enabled");
  const config = ProviderConfigSchema.parse(row);
  const modelLegal =
    def.models.some((model) => model.kind === kind && model.modelName === input.modelName) ||
    config.enabledModels.includes(input.modelName);
  if (!modelLegal) throw new OwnerModelSourceError("model_not_available");

  const defaults = readDefaults(db, userId);
  defaults[kind] = PersonalModelDefault.parse({
    providerId: input.providerId,
    modelName: input.modelName,
    scope: input.scope,
  });
  writeDefaults(db, userId, defaults);
}

export function clearPersonalModelDefault(
  db: MarkArtLandDb,
  userId: string,
  kind: ModelKind,
): void {
  const defaults = readDefaults(db, userId);
  delete defaults[kind];
  writeDefaults(db, userId, defaults);
}

export interface OwnerModelSource {
  ref: string;
  default: PersonalModelDefault;
  tier: ProviderConfigTier;
  /** The chosen connection is currently disabled or deleted — callers must fail. */
  unavailable: boolean;
}

/**
 * The user's explicit default for a kind, with live availability of its
 * source. Returns null when no explicit default is saved (callers keep the
 * existing global resolution chain).
 */
export function ownerDefaultModelSource(
  db: MarkArtLandDb,
  ownerId: string | null,
  kind: ModelKind,
): OwnerModelSource | null {
  if (!ownerId) return null;
  const chosen = readDefaults(db, ownerId)[kind];
  if (!chosen) return null;
  const tier: ProviderConfigTier = chosen.scope === "user" ? "user" : "system";
  const row = configRowForScope(db, chosen.providerId, chosen.scope === "user" ? ownerId : null);
  const available = !!row && row.enabled;
  return {
    ref: encodeModelRef(chosen.providerId, chosen.modelName),
    default: chosen,
    tier,
    unavailable: !available,
  };
}

/**
 * True when `modelRef` is exactly the owner's explicit default for `kind` and
 * its source connection is currently unavailable. Call-time consumers use this
 * to fail with a stable error rather than silently running on the official
 * connection.
 */
export function ownerDefaultUnavailable(
  db: MarkArtLandDb,
  ownerId: string | null,
  kind: ModelKind,
  modelRef: string | null | undefined,
): boolean {
  const source = ownerDefaultModelSource(db, ownerId, kind);
  if (!source || !source.unavailable || !modelRef) return false;
  const requested = parseModelRef(modelRef);
  return requested.providerId === source.default.providerId;
}
