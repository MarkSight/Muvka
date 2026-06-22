import { type MarkArtLandDb, chapters, modelBindings, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { PoolPolicy, TaskRow } from "@markartland/tasks";
import { and, eq, isNull } from "drizzle-orm";
import { cachedCheckConnection } from "./healthCache";

/**
 * Builds the scheduler's PoolPolicy from the live provider registry + configs,
 * so each model connection is a managed execution pool. Limits/health are read
 * fresh on every call → config changes apply to the next dispatch with no
 * restart and without touching running jobs. A separate health loop pings
 * pingable providers so a down/disabled provider holds (not drops) its queue.
 */

/** Which capability a task type consumes (null → no provider pool). */
const TYPE_KIND: Record<string, "image" | "video" | "tts" | "text" | null> = {
  story_bible_generation: "text",
  chapter_outline_generation: "text",
  chapter_writing: "text",
  chapter_event_extraction: "text",
  asset_extraction: "text",
  prompt_generation: "text",
  video_prompt_generation: null,
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_generation: "video",
  voice_binding: "tts",
  tts_generation: "tts",
  export: null,
};

/** Lower dispatches sooner: unblock cheap text first, then images, then long video. */
const TYPE_PRIORITY: Record<string, number> = {
  story_bible_generation: 0,
  chapter_outline_generation: 0,
  chapter_writing: 0,
  chapter_event_extraction: 0,
  asset_extraction: 0,
  prompt_generation: 0,
  video_prompt_generation: 0,
  voice_binding: 1,
  tts_generation: 1,
  asset_image_generation: 2,
  derived_asset_generation: 2,
  storyboard_image_generation: 2,
  image_flow_generation: 2,
  video_generation: 3,
  export: 5,
};

const MEDIA_SERIAL_KIND: Record<string, "image" | "video" | "audio" | undefined> = {
  asset_image_generation: "image",
  derived_asset_generation: "image",
  storyboard_image_generation: "image",
  image_flow_generation: "image",
  video_prompt_generation: "video",
  video_generation: "video",
  voice_binding: "audio",
  tts_generation: "audio",
};

function parseProviderRef(raw?: string | null): { providerId?: string; modelName?: string } {
  if (!raw) return {};
  let providerId: string | undefined;
  let rest = raw;
  const sep = raw.indexOf("::");
  if (sep !== -1) {
    providerId = raw.slice(0, sep) || undefined;
    rest = raw.slice(sep + 2);
  }
  if (/^comfyui-(image|video):/.test(rest)) return { providerId: "comfyui", modelName: rest };
  return { providerId, modelName: rest };
}

/** Resolve the enabled provider a task will use — mirrors resolveJobProvider's order. */
function resolveProviderId(
  db: MarkArtLandDb,
  kind: "image" | "video" | "tts" | "text",
  modelRef?: string | null,
): string | null {
  const enabled = new Set(
    db
      .select({ id: providerConfigs.providerId })
      .from(providerConfigs)
      .where(eq(providerConfigs.enabled, true))
      .all()
      .map((c) => c.id),
  );
  const offers = (id: string) =>
    BUILTIN_PROVIDERS.find((p) => p.id === id)?.models.some((m) => m.kind === kind) ?? false;

  const sel = parseProviderRef(modelRef);
  if (sel.providerId && enabled.has(sel.providerId) && offers(sel.providerId))
    return sel.providerId;
  if (sel.modelName) {
    for (const def of BUILTIN_PROVIDERS) {
      if (
        enabled.has(def.id) &&
        def.models.some((m) => m.kind === kind && m.modelName === sel.modelName)
      ) {
        return def.id;
      }
    }
  }
  const binding = db
    .select()
    .from(modelBindings)
    .where(
      and(
        eq(modelBindings.kind, kind),
        eq(modelBindings.slot, "default"),
        isNull(modelBindings.projectId),
      ),
    )
    .get();
  if (binding && enabled.has(binding.providerId)) return binding.providerId;
  for (const def of BUILTIN_PROVIDERS) {
    if (enabled.has(def.id) && offers(def.id)) return def.id;
  }
  return null;
}

function configFor(db: MarkArtLandDb, providerId: string) {
  return db.select().from(providerConfigs).where(eq(providerConfigs.providerId, providerId)).get();
}

/** Effective concurrency: per-connection override → provider default → 1. */
export function effectiveConcurrency(db: MarkArtLandDb, providerId: string): number {
  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  const cfg = configFor(db, providerId);
  return cfg?.concurrency ?? def?.defaultConcurrency ?? 1;
}

/** Effective requests/min (0 = unlimited). */
export function effectiveRateLimit(db: MarkArtLandDb, providerId: string): number {
  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  const cfg = configFor(db, providerId);
  return cfg?.rateLimitPerMin ?? def?.defaultRateLimitPerMin ?? 0;
}

/** providerId → healthy. Absent = healthy (don't block before the first probe). */
const healthCache = new Map<string, boolean>();

/** Periodically probe enabled providers so the scheduler can gate unhealthy pools. */
export function startHealthLoop(db: MarkArtLandDb, intervalMs = 15_000): () => void {
  let stopped = false;
  const tick = async () => {
    const configs = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.enabled, true))
      .all();
    await Promise.all(
      configs.map(async (cfg) => {
        const def = BUILTIN_PROVIDERS.find((p) => p.id === cfg.providerId);
        if (!def) return;
        const status = await cachedCheckConnection(def, {
          ...cfg,
          lastTestAt: null,
          lastTestOk: null,
        });
        // "disconnected" → hold the pool; "connected"/"unknown" → eligible.
        healthCache.set(cfg.providerId, status.state !== "disconnected");
      }),
    ).catch(() => undefined);
    if (!stopped) setTimeout(tick, intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
  };
}

export function buildPoolPolicy(db: MarkArtLandDb): Partial<PoolPolicy> {
  const poolKey = (task: TaskRow): string | null => {
    if (task.type === "prompt_generation" && task.relatedObject?.kind === "video_track") {
      return null;
    }
    const kind = TYPE_KIND[task.type];
    if (!kind) return null;
    return resolveProviderId(db, kind, task.model);
  };
  const serialKey = (task: TaskRow): string | null => {
    if (task.type === "prompt_generation" && task.relatedObject) {
      return `prompt:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
    const mediaKind = MEDIA_SERIAL_KIND[task.type];
    if (mediaKind && task.relatedObject) {
      return `media:${mediaKind}:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
    if (task.type !== "chapter_writing" || task.relatedObject?.kind !== "chapter") return null;
    const payloadNovelId =
      task.payload && typeof task.payload === "object" && "novelId" in task.payload
        ? String(task.payload.novelId)
        : "";
    const novelId =
      payloadNovelId ||
      db
        .select({ novelId: chapters.novelId })
        .from(chapters)
        .where(eq(chapters.id, task.relatedObject.id))
        .get()?.novelId;
    return novelId ? `chapter_writing:${novelId}` : `chapter_writing:${task.projectId}`;
  };
  return {
    poolKey,
    concurrency: (providerId) => effectiveConcurrency(db, providerId),
    rateLimitPerMin: (providerId) => effectiveRateLimit(db, providerId),
    healthy: (providerId) => healthCache.get(providerId) ?? true,
    priority: (task) => TYPE_PRIORITY[task.type] ?? 2,
    serialKey,
  };
}
