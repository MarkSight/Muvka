"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Client side of the unified long-text streaming layer. One EventSource per
 * project (opened by {@link GenerationStreamProvider}, which lives in the
 * project layout so it survives page navigation) feeds a small external store;
 * any surface calls {@link useGenerationStream}`(key)` to subscribe to just the
 * slice it renders, without re-rendering on unrelated streams. Keys are the
 * same `${kind}:${id}` the server emits (see `generationStreamKey`).
 */

export type GenerationStreamStatus = "generating" | "done" | "error";

export interface GenerationStreamSlice {
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
}

type ServerSnapshot = {
  key: string;
  text: string;
  items: unknown[];
  status: GenerationStreamStatus;
  error?: string;
};

export type ServerEvent =
  | { type: "started"; key: string }
  | { type: "delta"; key: string; delta: string }
  | { type: "item"; key: string; item: unknown }
  | { type: "done"; key: string }
  | { type: "error"; key: string; error: string };

export interface KeyedGenerationStreamSlice extends GenerationStreamSlice {
  key: string;
}

const EMPTY_MATCHES: KeyedGenerationStreamSlice[] = [];

export class GenerationStreamStore {
  private slices = new Map<string, GenerationStreamSlice>();
  private listeners = new Map<string, Set<() => void>>();
  private globalListeners = new Set<() => void>();
  /** bumped on every change so prefix snapshots can be memoized referentially */
  private version = 0;
  private prefixCache = new Map<string, { version: number; value: KeyedGenerationStreamSlice[] }>();

  get(key: string): GenerationStreamSlice | null {
    return this.slices.get(key) ?? null;
  }

  /** Active/recent streams whose key starts with `prefix` (memoized per version). */
  getMatching(prefix: string): KeyedGenerationStreamSlice[] {
    const cached = this.prefixCache.get(prefix);
    if (cached && cached.version === this.version) return cached.value;
    const value: KeyedGenerationStreamSlice[] = [];
    for (const [key, slice] of this.slices) {
      if (key.startsWith(prefix)) value.push({ key, ...slice });
    }
    const result = value.length === 0 ? EMPTY_MATCHES : value;
    this.prefixCache.set(prefix, { version: this.version, value: result });
    return result;
  }

  subscribe(key: string, cb: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }

  subscribeAll(cb: () => void): () => void {
    this.globalListeners.add(cb);
    return () => {
      this.globalListeners.delete(cb);
    };
  }

  private emit(key: string): void {
    this.version += 1;
    for (const cb of this.listeners.get(key) ?? []) cb();
    for (const cb of this.globalListeners) cb();
  }

  applySnapshot(streams: ServerSnapshot[]): void {
    const incoming = new Set(streams.map((stream) => stream.key));
    for (const key of this.slices.keys()) {
      if (!incoming.has(key)) {
        this.slices.delete(key);
        this.emit(key);
      }
    }
    for (const s of streams) {
      this.slices.set(s.key, {
        text: s.text,
        items: [...s.items],
        status: s.status,
        ...(s.error ? { error: s.error } : {}),
      });
      this.emit(s.key);
    }
  }

  applyEvent(event: ServerEvent): void {
    const prev = this.slices.get(event.key) ?? { text: "", items: [], status: "generating" };
    switch (event.type) {
      case "started":
        this.slices.set(event.key, { text: "", items: [], status: "generating" });
        break;
      case "delta":
        // A delta arriving after settle (rare reconnect race) reopens the view.
        this.slices.set(event.key, {
          ...prev,
          text: prev.text + event.delta,
          status: "generating",
        });
        break;
      case "item":
        this.slices.set(event.key, {
          ...prev,
          items: [...prev.items, event.item],
          status: "generating",
        });
        break;
      case "done":
        this.slices.set(event.key, { ...prev, status: "done" });
        break;
      case "error":
        this.slices.set(event.key, { ...prev, status: "error", error: event.error });
        break;
    }
    this.emit(event.key);
  }
}

const StoreContext = createContext<GenerationStreamStore | null>(null);

export function GenerationStreamProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: React.ReactNode;
}) {
  const [store] = useState(() => new GenerationStreamStore());

  useEffect(() => {
    const source = new EventSource(`/api/projects/${projectId}/generation/stream`);
    source.addEventListener("snapshot", (event) => {
      const data = parse<{ streams?: ServerSnapshot[] }>(event);
      if (data?.streams) store.applySnapshot(data.streams);
    });
    source.addEventListener("generation", (event) => {
      const data = parse<ServerEvent>(event);
      if (data && "type" in data) store.applyEvent(data);
    });
    source.onerror = (event) => {
      console.error("Generation stream EventSource error:", event);
      // EventSource reconnects automatically; the server replays a fresh
      // snapshot on reconnect so the store stays in sync.
    };
    // EventSource reconnects on its own; the server replays a fresh snapshot.
    return () => source.close();
  }, [projectId, store]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

/** Live slice for one stream key, or null when nothing is (or was recently) streaming. */
export function useGenerationStream(key: string | null | undefined): GenerationStreamSlice | null {
  const store = useContext(StoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store && key ? store.subscribe(key, cb) : () => {}),
    [store, key],
  );
  const getSnapshot = useCallback(() => (store && key ? store.get(key) : null), [store, key]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/**
 * All streams whose key starts with `prefix` (e.g. `episode_script:`). Lets a
 * panel surface a generation whose target row does not exist yet — like a new
 * episode the agent is still writing.
 */
export function useGenerationStreamsByPrefix(prefix: string): KeyedGenerationStreamSlice[] {
  const store = useContext(StoreContext);
  const subscribe = useCallback(
    (cb: () => void) => (store ? store.subscribeAll(cb) : () => {}),
    [store],
  );
  const getSnapshot = useCallback(
    () => (store ? store.getMatching(prefix) : EMPTY_MATCHES),
    [store, prefix],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_MATCHES);
}

/** True while a slice is actively producing output (output area should be read-only). */
export function isStreaming(slice: GenerationStreamSlice | null | undefined): boolean {
  return slice?.status === "generating";
}

function parse<T>(event: Event): T | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;
  try {
    return JSON.parse(event.data) as T;
  } catch {
    return null;
  }
}
