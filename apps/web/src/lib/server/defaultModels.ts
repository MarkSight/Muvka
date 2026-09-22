import { type MarkArtLandDb, modelBindings } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  type ModelKind,
  type ProviderConfig,
  type ProviderDef,
  modelKindForTask,
} from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { defaultTextModelName, encodeModelRef } from "./llm";
import { ownerDefaultModelSource } from "./personalModels";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";
import { visibleProviderDefinitions } from "./providerDefinitions";

interface DefaultBinding {
  kind: string;
  providerId: string;
  modelName: string;
}

interface ResolveDefaultModelRefInput {
  kind: ModelKind;
  bindings: DefaultBinding[];
  configs: ProviderConfig[];
  defs: ProviderDef[];
}

export function resolveDefaultModelRef(input: ResolveDefaultModelRefInput): string | null {
  // Single source of truth: the global default binding for this kind, then a
  // first-enabled-provider fallback. There is intentionally NO project-level
  // model tier — a per-project default used to silently override the global
  // binding (changing the global model had no effect; conversations even
  // flipped provider mid-stream). Per-conversation overrides live in the agent
  // dialog picker, not here.
  const binding = input.bindings.find((row) => row.kind === input.kind);
  if (binding) return encodeModelRef(binding.providerId, binding.modelName);

  const enabled = new Set(
    input.configs.filter((config) => config.enabled).map((config) => config.providerId),
  );
  for (const def of input.defs) {
    if (!enabled.has(def.id)) continue;
    const model = def.models.find((candidate) => candidate.kind === input.kind);
    if (model) return encodeModelRef(def.id, model.modelName);
  }
  return null;
}

function firstEnabledModelForKind(
  kind: ModelKind,
  configs: ProviderConfig[],
  defs: ProviderDef[],
): { providerId: string; modelName: string } | null {
  const enabled = new Set(
    configs.filter((config) => config.enabled).map((config) => config.providerId),
  );
  for (const def of defs) {
    if (!enabled.has(def.id)) continue;
    const model = def.models.find((candidate) => candidate.kind === kind);
    if (model) return { providerId: def.id, modelName: model.modelName };
  }
  return null;
}

export function repairInvalidDefaultModelBindings(db: MarkArtLandDb): void {
  // The global default binding must stay valid against the SYSTEM tier only:
  // it's every user's fallback, so its validity can't depend on any one
  // user's personal connections (ownerId=null forces system-tier scoping).
  // For the same reason only BUILT-IN definitions are valid targets here — a
  // global binding can never point at one user's personal definition.
  const configs = enabledProviderConfigsForOwner(db, null).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));
  const enabled = new Set(configs.map((config) => config.providerId));
  const bindings = db
    .select()
    .from(modelBindings)
    .where(and(eq(modelBindings.slot, "default"), isNull(modelBindings.projectId)))
    .all();

  for (const binding of bindings) {
    if (!["text", "image", "video", "tts"].includes(binding.kind)) continue;
    const kind = binding.kind as ModelKind;
    const provider = BUILTIN_PROVIDERS.find((def) => def.id === binding.providerId);
    const valid =
      enabled.has(binding.providerId) && !!provider?.models.some((model) => model.kind === kind);
    if (valid) continue;

    const replacement = firstEnabledModelForKind(kind, configs, BUILTIN_PROVIDERS);
    if (!replacement) continue;
    db.update(modelBindings)
      .set({ providerId: replacement.providerId, modelName: replacement.modelName })
      .where(eq(modelBindings.id, binding.id))
      .run();
  }
}

export function defaultModelRefForKind(
  db: MarkArtLandDb,
  // The model binding itself is still global-only (no project/user tier —
  // see docs/designs/2026-08-20-用户绑定LLM连接隔离.md "范围收缩"). projectId
  // is used to resolve which user's provider-config tier applies below.
  projectId: string,
  kind: ModelKind,
): string | null {
  return defaultModelRefForOwner(db, resolveOwnerIdForProject(db, projectId), kind, projectId);
}

/**
 * Same resolution as {@link defaultModelRefForKind}, for callers with no
 * project to derive the owner from (e.g. the creation-home top bar's
 * connection light, private-scope generation) — the binding itself is
 * global-only regardless, so only the provider-config tier needs an owner.
 */
export function defaultModelRefForOwner(
  db: MarkArtLandDb,
  ownerId: string | null,
  kind: ModelKind,
  // Only threaded through to `defaultTextModelName`'s own project-scoped
  // extra fallback (audit/skill wiring); omit for a project-less caller.
  projectIdForTextFallback?: string,
): string | null {
  // The owner's explicit default model (personal or official source)
  // outranks the global chain for every kind (personalModels is the owner).
  const explicit = ownerDefaultModelSource(db, ownerId, kind);
  if (explicit) return explicit.ref;

  if (kind === "text" && projectIdForTextFallback !== undefined) {
    const textModel = defaultTextModelName(db, projectIdForTextFallback);
    if (textModel) return textModel;
  }
  const bindings = db
    .select({
      kind: modelBindings.kind,
      providerId: modelBindings.providerId,
      modelName: modelBindings.modelName,
    })
    .from(modelBindings)
    .where(and(eq(modelBindings.slot, "default"), isNull(modelBindings.projectId)))
    .all();
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));

  // Definitions are resolved PER USER (D-005): the owner's own registered
  // connections are first-class targets for the "first enabled provider" step,
  // while the global binding above still has to name a built-in provider (it
  // is a shared row and may not point at one user's definition).
  return resolveDefaultModelRef({
    kind,
    bindings,
    configs,
    defs: visibleProviderDefinitions(db, ownerId),
  });
}

export function defaultModelRefForTaskType(
  db: MarkArtLandDb,
  projectId: string,
  type: string,
  explicitModel?: string | null,
  relatedObjectKind?: string | null,
): string | null {
  if (explicitModel) return explicitModel;
  const kind = modelKindForTask({ type, relatedObjectKind });
  return kind ? defaultModelRefForKind(db, projectId, kind) : null;
}
