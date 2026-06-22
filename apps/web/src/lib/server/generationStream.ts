/**
 * Unified, in-memory registry of in-flight long-text generations, so any UI
 * surface can replay what has streamed so far and tail the rest live — the same
 * shape as {@link createAgentTurnRegistry} but for background task workers and
 * agent-authored documents instead of full chat turns.
 *
 * A stream is identified by `projectId` + a **stream key** `${kind}:${id}`
 * (e.g. `chapter:chp_1`, `bible:nov_1`, `events:chp_9`, `episode_script:ep_4`).
 * Producers (task workers, the agent-stream bridge) push text deltas and/or
 * validated structured items; the project-wide SSE route and the client hook
 * consume them. The DB remains the source of truth — these buffers are
 * best-effort live feedback that evicts shortly after settling.
 */

export type GenerationStreamStatus = "generating" | "done" | "error";

export interface GenerationStreamSnapshot {
  key: string;
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
  startedAt: number;
}

export type GenerationStreamEvent =
  | { type: "started"; key: string }
  | { type: "delta"; key: string; delta: string }
  | { type: "item"; key: string; item: unknown }
  | { type: "done"; key: string }
  | { type: "error"; key: string; error: string };

type Listener = (event: GenerationStreamEvent) => void;

interface Stream {
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
  startedAt: number;
  evictTimer?: ReturnType<typeof setTimeout>;
}

interface ProjectChannel {
  streams: Map<string, Stream>;
  listeners: Set<Listener>;
}

export interface GenerationStreamRegistryOptions {
  /** how long a settled stream is retained for late joiners before eviction */
  retainMs?: number;
}

export function createGenerationStreamRegistry(options: GenerationStreamRegistryOptions = {}) {
  const retainMs = options.retainMs ?? 30_000;
  const projects = new Map<string, ProjectChannel>();

  function channel(projectId: string): ProjectChannel {
    let ch = projects.get(projectId);
    if (!ch) {
      ch = { streams: new Map(), listeners: new Set() };
      projects.set(projectId, ch);
    }
    return ch;
  }

  function emit(ch: ProjectChannel, event: GenerationStreamEvent): void {
    for (const listener of ch.listeners) {
      try {
        listener(event);
      } catch {
        // a misbehaving subscriber must never break the producer
      }
    }
  }

  function scheduleEvict(projectId: string, key: string): void {
    const ch = projects.get(projectId);
    const stream = ch?.streams.get(key);
    if (!ch || !stream) return;
    if (stream.evictTimer) clearTimeout(stream.evictTimer);
    if (retainMs <= 0) {
      ch.streams.delete(key);
      return;
    }
    stream.evictTimer = setTimeout(() => {
      // Only evict if it is still the same settled stream.
      if (ch.streams.get(key) === stream) ch.streams.delete(key);
    }, retainMs);
    // Don't keep the process alive solely to evict a buffer.
    stream.evictTimer?.unref?.();
  }

  return {
    /** Start (or restart) a stream for `key`, discarding any prior buffer. */
    begin(projectId: string, key: string): void {
      const ch = channel(projectId);
      const prev = ch.streams.get(key);
      if (prev?.evictTimer) clearTimeout(prev.evictTimer);
      ch.streams.set(key, { text: "", items: [], status: "generating", startedAt: Date.now() });
      emit(ch, { type: "started", key });
    },

    appendText(projectId: string, key: string, delta: string): void {
      if (!delta) return;
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.text += delta;
      emit(ch, { type: "delta", key, delta });
    },

    pushItem(projectId: string, key: string, item: unknown): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.items.push(item);
      emit(ch, { type: "item", key, item });
    },

    finish(projectId: string, key: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.status = "done";
      emit(ch, { type: "done", key });
      scheduleEvict(projectId, key);
    },

    fail(projectId: string, key: string, reason: string): void {
      const ch = channel(projectId);
      const stream = ch.streams.get(key);
      if (!stream || stream.status !== "generating") return;
      stream.status = "error";
      stream.error = reason;
      emit(ch, { type: "error", key, error: reason });
      scheduleEvict(projectId, key);
    },

    /** Point-in-time copies of every live/recently-settled stream in a project. */
    snapshot(projectId: string): GenerationStreamSnapshot[] {
      const ch = projects.get(projectId);
      if (!ch) return [];
      return [...ch.streams.entries()].map(([key, s]) => ({
        key,
        text: s.text,
        items: [...s.items],
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
        startedAt: s.startedAt,
      }));
    },

    /** A single stream's point-in-time copy, or null when absent. */
    get(projectId: string, key: string): GenerationStreamSnapshot | null {
      const stream = projects.get(projectId)?.streams.get(key);
      if (!stream) return null;
      return {
        key,
        text: stream.text,
        items: [...stream.items],
        status: stream.status,
        ...(stream.error ? { error: stream.error } : {}),
        startedAt: stream.startedAt,
      };
    },

    subscribe(projectId: string, listener: Listener): () => void {
      const ch = channel(projectId);
      ch.listeners.add(listener);
      return () => {
        ch.listeners.delete(listener);
      };
    },
  };
}

export type GenerationStreamRegistry = ReturnType<typeof createGenerationStreamRegistry>;

/**
 * Process-wide singleton shared by workers, the agent bridge, and the SSE route.
 * Pinned to `globalThis` because the app runtime bundles each route handler separately:
 * a plain module-level singleton would give the background worker (started from
 * `serverContext`) and the SSE route different instances, so the route would
 * never see the worker's deltas. Mirrors the `serverContext` db/taskCenter pin.
 */
const globalRef = globalThis as unknown as {
  __markartlandGenerationStream?: GenerationStreamRegistry;
};
if (!globalRef.__markartlandGenerationStream) {
  globalRef.__markartlandGenerationStream = createGenerationStreamRegistry();
}
export const generationStream: GenerationStreamRegistry = globalRef.__markartlandGenerationStream;

/** Canonical stream-key builders so producers and consumers never drift. */
export const generationStreamKey = {
  chapter: (id: string) => `chapter:${id}`,
  bible: (novelId: string) => `bible:${novelId}`,
  outline: (novelId: string) => `outline:${novelId}`,
  events: (chapterId: string) => `events:${chapterId}`,
  assets: (projectId: string) => `assets:${projectId}`,
  skeleton: (projectId: string) => `skeleton:${projectId}`,
  strategy: (projectId: string) => `strategy:${projectId}`,
  episodeScript: (ref: string) => `episode_script:${ref}`,
  shootingPlan: (ref: string) => `shooting_plan:${ref}`,
  storyboard: (ref: string) => `storyboard:${ref}`,
} as const;
