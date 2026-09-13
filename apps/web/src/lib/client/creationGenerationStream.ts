/**
 * SSE consumer for generation request streams.
 * Subscribes to /api/generations/stream with Last-Event-ID
 * recovery. Events invalidate the creation timeline query. Poll is
 * only used as recovery fallback after SSE disconnect.
 *
 * D-011: Active request subscribes to existing SSE stream. Save
 * Last-Event-ID for reconnection. Deduplicate events. Backoff/retry.
 * 401 triggers identity expired. Events invalidate/patch timeline
 * query. Poll is only for recovery fallback.
 */

import type { QueryClient } from "@tanstack/react-query";

/** Connection states exposed to consumers for UI feedback (e.g. connection indicators). */
export type StreamState = "connecting" | "connected" | "disconnected" | "error";

/** Server-sent event shapes the stream may deliver. */
export interface StreamEvent {
  type: "candidate" | "completed" | "failed" | "progress";
  requestId: string;
  attemptId?: string;
  outputId?: string;
  timestamp: number;
}

const BASE_URL = "/api/generations/stream";
const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export class GenerationStreamClient {
  private eventSource: EventSource | null = null;
  private queryClient: QueryClient;
  private activeRequestIds: Set<string> = new Set();
  private lastEventIds: Map<string, string> = new Map();
  /** SSE event IDs already processed, used to skip duplicate events after reconnect. */
  private processedEventIds: Set<string> = new Set();
  private reconnectAttempts = 0;
  private stateListeners: Set<(state: StreamState) => void> = new Set();
  private _state: StreamState = "disconnected";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private identityExpiredListeners: Set<() => void> = new Set();

  constructor(queryClient: QueryClient) {
    this.queryClient = queryClient;
  }

  // ---------------------------------------------------------------------------
  // Public state
  // ---------------------------------------------------------------------------

  get state(): StreamState {
    return this._state;
  }

  /** Listen for connection state changes. Returns an unsubscribe function. */
  onStateChange(fn: (state: StreamState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  /**
   * Register a callback for when the server signals that the current identity
   * is expired (e.g. via a `401` response or a named `identity_expired` SSE
   * event). Returns an unsubscribe function.
   */
  onIdentityExpired(fn: () => void): () => void {
    this.identityExpiredListeners.add(fn);
    return () => this.identityExpiredListeners.delete(fn);
  }

  // ---------------------------------------------------------------------------
  // Subscription management
  // ---------------------------------------------------------------------------

  /** Subscribe to stream updates for a given request. */
  subscribe(requestId: string): void {
    if (this.activeRequestIds.has(requestId)) return;
    this.activeRequestIds.add(requestId);
    this.connect();
  }

  /** Unsubscribe from stream updates for a given request. */
  unsubscribe(requestId: string): void {
    this.activeRequestIds.delete(requestId);
    if (this.activeRequestIds.size === 0) {
      this.disconnect();
    }
  }

  // ---------------------------------------------------------------------------
  // Internal state
  // ---------------------------------------------------------------------------

  private setState(state: StreamState): void {
    this._state = state;
    this.stateListeners.forEach((fn) => fn(state));
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  private connect(): void {
    // Already connected or connecting
    if (this.eventSource) return;

    // Collect the most recent lastEventId across all active requests
    const ids = Array.from(this.lastEventIds.values()).filter(Boolean);
    const lastEventId = ids.length > 0 ? ids[ids.length - 1] : undefined;
    const url = lastEventId
      ? `${BASE_URL}?lastEventId=${encodeURIComponent(lastEventId)}`
      : BASE_URL;

    this.setState("connecting");
    this.eventSource = new EventSource(url);

    this.eventSource.onopen = () => {
      this.setState("connected");
      this.reconnectAttempts = 0;
    };

    this.eventSource.onmessage = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as StreamEvent;

        // Deduplicate: if the SSE event carries an ID we've already seen, skip
        if (event.lastEventId && this.processedEventIds.has(event.lastEventId)) {
          return;
        }
        if (event.lastEventId) {
          this.processedEventIds.add(event.lastEventId);
        }

        // Track the last event ID per request for reconnection recovery
        if (event.lastEventId) {
          this.lastEventIds.set(data.requestId, event.lastEventId);
        }

        this.handleEvent(data);
      } catch {
        // Ignore malformed payloads
      }
    };

    // Listen for a named SSE event signalling identity expiration
    this.eventSource.addEventListener("identity_expired", () => {
      this.disconnect();
      this.identityExpiredListeners.forEach((fn) => fn());
      this.setState("error");
    });

    this.eventSource.onerror = () => {
      this.disconnect();
      this.scheduleReconnect();
    };
  }

  private disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.eventSource?.close();
    this.eventSource = null;
    this.setState("disconnected");
  }

  // ---------------------------------------------------------------------------
  // Reconnect with exponential backoff
  // ---------------------------------------------------------------------------

  private scheduleReconnect(): void {
    if (this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      this.reconnectAttempts++;
      const delay = Math.min(
        BASE_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts),
        MAX_RECONNECT_DELAY_MS,
      );
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
      this.setState("disconnected");
    } else {
      this.setState("error");
    }
  }

  // ---------------------------------------------------------------------------
  // Event handling
  // ---------------------------------------------------------------------------

  private handleEvent(event: StreamEvent): void {
    // Invalidate the timeline query so any active useQuery will refetch and
    // pick up the new state. Broad invalidation because we don't know which
    // threadId(s) the current view cares about.
    this.queryClient.invalidateQueries({
      queryKey: ["creationTimeline"],
      refetchType: "active",
    });
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  /** Clean up all subscriptions, listeners, and disconnect. */
  destroy(): void {
    this.activeRequestIds.clear();
    this.lastEventIds.clear();
    this.processedEventIds.clear();
    this.stateListeners.clear();
    this.identityExpiredListeners.clear();
    this.disconnect();
  }
}

// ---------------------------------------------------------------------------
// Singleton accessors
// ---------------------------------------------------------------------------

let globalStreamClient: GenerationStreamClient | null = null;

/**
 * Get or create the singleton GenerationStreamClient.
 * Must be called after the QueryClient is available (e.g. inside a React
 * component or hook).
 */
export function getGenerationStreamClient(queryClient: QueryClient): GenerationStreamClient {
  if (!globalStreamClient) {
    globalStreamClient = new GenerationStreamClient(queryClient);
  }
  return globalStreamClient;
}

/** Destroy the singleton (e.g. on app unmount or test teardown). */
export function resetGenerationStreamClient(): void {
  globalStreamClient?.destroy();
  globalStreamClient = null;
}