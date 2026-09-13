import type { QueryClient } from "@tanstack/react-query";

/** Browser projection over the existing per-request generation SSE route. */
export type StreamState = "connecting" | "connected" | "disconnected" | "error";

const EVENT_TYPES = [
  "created",
  "accepted",
  "dispatching",
  "queued",
  "running",
  "candidate",
  "late_result",
  "partial",
  "completed",
  "failed",
  "cancelled",
] as const;
const TERMINAL_TYPES = new Set<string>(["completed", "failed", "cancelled"]);
const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export class GenerationStreamClient {
  private readonly sources = new Map<string, EventSource>();
  private readonly activeRequestIds = new Set<string>();
  private readonly connectedRequestIds = new Set<string>();
  private readonly lastEventIds = new Map<string, string>();
  private readonly processedEventIds = new Set<string>();
  private readonly reconnectAttempts = new Map<string, number>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stateListeners = new Set<(state: StreamState) => void>();
  private readonly identityExpiredListeners = new Set<() => void>();
  private _state: StreamState = "disconnected";

  constructor(private readonly queryClient: QueryClient) {}

  get state(): StreamState {
    return this._state;
  }

  onStateChange(listener: (state: StreamState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onIdentityExpired(listener: () => void): () => void {
    this.identityExpiredListeners.add(listener);
    return () => this.identityExpiredListeners.delete(listener);
  }

  subscribe(requestId: string): void {
    if (!requestId || this.activeRequestIds.has(requestId)) return;
    this.activeRequestIds.add(requestId);
    this.connect(requestId);
  }

  unsubscribe(requestId: string): void {
    this.activeRequestIds.delete(requestId);
    this.closeSource(requestId);
    this.clearReconnectTimer(requestId);
    this.reconnectAttempts.delete(requestId);
    this.refreshAggregateState();
  }

  private connect(requestId: string): void {
    if (!this.activeRequestIds.has(requestId) || this.sources.has(requestId)) return;
    const cursor = this.lastEventIds.get(requestId);
    const query = cursor ? `?lastEventId=${encodeURIComponent(cursor)}` : "";
    const source = new EventSource(
      `/api/generations/${encodeURIComponent(requestId)}/stream${query}`,
    );
    this.sources.set(requestId, source);
    this.refreshAggregateState();

    source.onopen = () => {
      this.reconnectAttempts.set(requestId, 0);
      this.connectedRequestIds.add(requestId);
      this.refreshAggregateState();
    };

    for (const type of EVENT_TYPES) {
      source.addEventListener(type, (event) => {
        this.handleEvent(requestId, type, event as MessageEvent);
      });
    }
    // Compatibility with proxies that strip the event field.
    source.onmessage = (event) => this.handleEvent(requestId, "running", event);
    source.addEventListener("identity_expired", () => {
      this.activeRequestIds.delete(requestId);
      this.closeSource(requestId);
      for (const listener of this.identityExpiredListeners) listener();
      this.setState("error");
    });
    source.onerror = () => {
      this.closeSource(requestId);
      this.scheduleReconnect(requestId);
    };
  }

  private handleEvent(requestId: string, type: string, event: MessageEvent): void {
    const eventId = event.lastEventId;
    const dedupeKey = eventId ? `${requestId}:${eventId}` : "";
    if (dedupeKey && this.processedEventIds.has(dedupeKey)) return;
    if (dedupeKey) this.processedEventIds.add(dedupeKey);
    if (eventId) this.lastEventIds.set(requestId, eventId);

    this.queryClient.invalidateQueries({
      queryKey: ["creationTimeline"],
      refetchType: "active",
    });
    if (TERMINAL_TYPES.has(type)) {
      this.activeRequestIds.delete(requestId);
      this.closeSource(requestId);
      this.clearReconnectTimer(requestId);
      this.refreshAggregateState();
    }
  }

  private scheduleReconnect(requestId: string): void {
    if (!this.activeRequestIds.has(requestId)) {
      this.refreshAggregateState();
      return;
    }
    const attempts = this.reconnectAttempts.get(requestId) ?? 0;
    if (attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.setState("error");
      return;
    }
    const nextAttempt = attempts + 1;
    this.reconnectAttempts.set(requestId, nextAttempt);
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** nextAttempt, MAX_RECONNECT_DELAY_MS);
    this.clearReconnectTimer(requestId);
    this.reconnectTimers.set(
      requestId,
      setTimeout(() => {
        this.reconnectTimers.delete(requestId);
        this.connect(requestId);
      }, delay),
    );
    this.setState("disconnected");
  }

  private closeSource(requestId: string): void {
    this.sources.get(requestId)?.close();
    this.sources.delete(requestId);
    this.connectedRequestIds.delete(requestId);
  }

  private clearReconnectTimer(requestId: string): void {
    const timer = this.reconnectTimers.get(requestId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(requestId);
  }

  private refreshAggregateState(): void {
    if (this.activeRequestIds.size === 0) {
      this.setState("disconnected");
      return;
    }
    const allConnected = [...this.activeRequestIds].every((id) => this.connectedRequestIds.has(id));
    this.setState(allConnected ? "connected" : "connecting");
  }

  private setState(state: StreamState): void {
    if (state === this._state) return;
    this._state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  destroy(): void {
    for (const requestId of this.sources.keys()) this.closeSource(requestId);
    for (const requestId of this.reconnectTimers.keys()) this.clearReconnectTimer(requestId);
    this.activeRequestIds.clear();
    this.connectedRequestIds.clear();
    this.lastEventIds.clear();
    this.processedEventIds.clear();
    this.reconnectAttempts.clear();
    this.stateListeners.clear();
    this.identityExpiredListeners.clear();
    this._state = "disconnected";
  }
}

let globalStreamClient: GenerationStreamClient | null = null;

export function getGenerationStreamClient(queryClient: QueryClient): GenerationStreamClient {
  if (!globalStreamClient) globalStreamClient = new GenerationStreamClient(queryClient);
  return globalStreamClient;
}

export function resetGenerationStreamClient(): void {
  globalStreamClient?.destroy();
  globalStreamClient = null;
}
