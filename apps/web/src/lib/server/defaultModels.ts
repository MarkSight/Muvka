import { type MarkArtLandDb, modelBindings } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { and, eq, isNull } from "drizzle-orm";
import { defaultTextModelName, encodeModelRef } from "./llm";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
} from "./providerConfigResolution";

export type TaskModelKind = "text" | "image" | "video" | "tts";

interface DefaultBinding {
  kind: string;
  providerId: string;
  modelName: string;
}

interface ResolveDefaultModelRefInput {
  kind: TaskModelKind;
  bindings: DefaultBinding[];
  configs: ProviderConfig[];
  defs: ProviderDef[];
}

const TASK_MODEL_KIND: Record<string, TaskModelKind | null> = {
  creative_document_generation: "text",
  story_bible_generation: "text",
  chapter_outline_generation: "text",
  chapter_writing: "text",
  chapter_event_extraction: "text",
  asset_extraction: "text",
  prompt_generation: "text",
  video_prompt_generation: "video",
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_generation: "video",
  video_lipsync: "video",
  voice_binding: "tts",
  tts_generation: "tts",
  export: null,
};

export function modelKindForTaskType(type: string): TaskModelKind | null {
  return TASK_MODEL_KIND[type] ?? null;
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
  kind: TaskModelKind,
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
    const kind = binding.kind as TaskModelKind;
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
  kind: TaskModelKind,
): string | null {
  if (kind === "text") {
    const textModel = defaultTextModelName(db, projectId);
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
  const ownerId = resolveOwnerIdForProject(db, projectId);
  const configs = enabledProviderConfigsForOwner(db, ownerId).map((entry) => ({
    ...entry.config,
    lastTestAt: null,
    lastTestOk: null,
  }));

  return resolveDefaultModelRef({
    kind,
    bindings,
    configs,
    defs: BUILTIN_PROVIDERS,
  });
}

export function defaultModelRefForTaskType(
  db: MarkArtLandDb,
  projectId: string,
  type: string,
  explicitModel?: string | null,
  fallbackModel?: string | null,
): string | null {
  if (explicitModel) return explicitModel;
  if (fallbackModel) return fallbackModel;
  const kind = modelKindForTaskType(type);
  return kind ? defaultModelRefForKind(db, projectId, kind) : null;
}
