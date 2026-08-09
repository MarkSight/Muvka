import { type MarkArtLandDb, chapters, modelBindings, providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { PoolPolicy, TaskRow } from "@markartland/tasks";
import { and, eq, isNull } from "drizzle-orm";

/**
 * Builds the scheduler's PoolPolicy from the live provider registry + configs,
 * so each model connection is a managed execution pool. Limits/health are read
 * fresh on every call → config changes apply to the next dispatch with no
 * restart and without touching running jobs. A separate health loop pings
 * pingable providers so a down/disabled provider holds (not drops) its queue.
 */

/** Which capability a task type consumes (null → no provider pool). */
const TYPE_KIND: Record<string, "image" | "video" | "tts" | "text" | null> = {
  creative_document_generation: "text",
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
  creative_document_generation: 0,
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

export type LocalEndpointKind = "lmstudio" | "comfyui";

export type LocalEndpointLeaseOptions = {
  switchWaitMs?: number;
  timeoutMs?: number;
};

const LOCAL_ENDPOINT_LEASE_GLOBAL_KEY = "__markartland_local_endpoint_lease__";

class LocalEndpointLease {
  private activeKind: LocalEndpointKind | null = null;
  private activeCount = 0;
  private lastKind: LocalEndpointKind | null = null;
  private switchReadyAt = 0;
  private readonly waiters = new Set<() => void>();

  private notify(): void {
    for (const wake of this.waiters) wake();
  }

  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      this.waiters.add(wake);
    });
  }

  private canAcquire(kind: LocalEndpointKind, now: number): boolean {
    if (this.activeKind !== null && this.activeKind !== kind) return false;
    if (this.activeKind === kind) return true;
    if (this.lastKind === null || this.lastKind === kind) return true;
    return now >= this.switchReadyAt;
  }

  async acquire(
    kind: LocalEndpointKind,
    options: LocalEndpointLeaseOptions = {},
  ): Promise<() => void> {
    const switchWaitMs = Math.max(0, options.switchWaitMs ?? 60_000);
    const timeoutMs = Math.max(0, options.timeoutMs ?? 60_000);
    const deadline = Date.now() + timeoutMs;
    while (!this.canAcquire(kind, Date.now())) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("local_endpoint_lease_timeout");
      const switchRemaining =
        this.activeKind === null && this.lastKind !== kind
          ? Math.max(0, this.switchReadyAt - Date.now())
          : remaining;
      if (switchRemaining === 0) continue;
      await this.waitForChange(Math.min(remaining, switchRemaining || remaining));
    }

    if (this.activeKind === null && this.lastKind !== kind && this.lastKind !== null) {
      this.switchReadyAt = Math.max(this.switchReadyAt, Date.now() + switchWaitMs);
      // A notification can come from an unrelated waiter. Re-check the
      // deadline/lease state after every wake instead of treating that wake
      // as proof that the switch delay has elapsed.
      while (!this.canAcquire(kind, Date.now())) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("local_endpoint_lease_timeout");
        const switchRemaining =
          this.activeKind === null && this.lastKind !== kind
            ? Math.max(1, this.switchReadyAt - Date.now())
            : remaining;
        await this.waitForChange(Math.min(remaining, switchRemaining));
      }
    }

    this.activeKind = kind;
    this.activeCount += 1;
    this.lastKind = kind;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      if (this.activeCount === 0) {
        this.activeKind = null;
        this.switchReadyAt = Date.now();
      }
      this.notify();
    };
  }

  async run<T>(
    kind: LocalEndpointKind,
    operation: () => Promise<T> | T,
    options: LocalEndpointLeaseOptions = {},
  ): Promise<T> {
    const release = await this.acquire(kind, options);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

const processGlobal = globalThis as typeof globalThis &
  Record<string, LocalEndpointLease | undefined>;
export function getLocalEndpointLease(): LocalEndpointLease {
  const existing = processGlobal[LOCAL_ENDPOINT_LEASE_GLOBAL_KEY];
  if (existing) return existing;
  const created = new LocalEndpointLease();
  processGlobal[LOCAL_ENDPOINT_LEASE_GLOBAL_KEY] = created;
  return created;
}
export const localEndpointLease = getLocalEndpointLease();

export function localEndpointKindForProvider(providerId: string): LocalEndpointKind | null {
  if (providerId === "lmstudio") return "lmstudio";
  if (providerId === "comfyui") return "comfyui";
  return null;
}

export async function runWithLocalEndpointLease<T>(
  providerId: string,
  operation: () => Promise<T> | T,
  options: LocalEndpointLeaseOptions = {},
): Promise<T> {
  const kind = localEndpointKindForProvider(providerId);
  if (!kind) return operation();
  return localEndpointLease.run(kind, operation, options);
}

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

/**
 * Health probing no longer gates dispatch (see `healthy` in buildPoolPolicy):
 * a flaky probe must never hold the pool and make submitted jobs spin. Kept as
 * an exported no-op so the startup wiring (context.ts) is unchanged; the sidebar
 * connection indicators have their own live probe via /api/status/connections.
 *
 * @param _db unused — retained for call-site compatibility
 * @param _intervalMs unused
 */
export function startHealthLoop(_db: MarkArtLandDb, _intervalMs = 15_000): () => void {
  return () => {};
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
    if (task.type === "creative_document_generation" && task.relatedObject) {
      return `creative_document:${task.projectId}:${task.relatedObject.kind}:${task.relatedObject.id}`;
    }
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
        .where(and(eq(chapters.projectId, task.projectId), eq(chapters.id, task.relatedObject.id)))
        .get()?.novelId;
    return novelId ? `chapter_writing:${novelId}` : `chapter_writing:${task.projectId}`;
  };
  return {
    poolKey,
    concurrency: (providerId) => effectiveConcurrency(db, providerId),
    rateLimitPerMin: (providerId) => effectiveRateLimit(db, providerId),
    // Dispatch is NEVER gated on a health probe. A periodic /system_stats ping
    // can transiently time out (e.g. ComfyUI busy on the GPU, or a slow
    // Tailscale hop) and would otherwise HOLD the whole pool — the job sits in
    // queue "spinning" although the server is fine. Per product requirement, a
    // submitted generation is dispatched immediately; a genuinely unreachable
    // backend now fails fast with a clear ComfyConnectionError (comfyClient),
    // which is the honest signal — not a silent hold. Concurrency + rate limit
    // remain the only real dispatch constraints.
    healthy: () => true,
    priority: (task) => TYPE_PRIORITY[task.type] ?? 2,
    serialKey,
  };
}
