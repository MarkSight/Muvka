/**
 * Tests for the SSE generation stream client (D-011).
 *
 * Coverage:
 * - Subscribe/unsubscribe lifecycle
 * - State transitions (connecting → connected → disconnected → error)
 * - Event parsing and timeline invalidation
 * - Last-Event-ID tracking and reconnection URL
 * - Deduplication of replayed events
 * - Exponential-backoff reconnect with max-attempts cap
 * - identity_expired SSE event handling
 * - Full destroy teardown
 * - Singleton accessors
 */

import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GenerationStreamClient,
  getGenerationStreamClient,
  resetGenerationStreamClient,
  type StreamEvent,
} from "./creationGenerationStream";

// ---------------------------------------------------------------------------
// Mock EventSource (jsdom does not provide it)
// ---------------------------------------------------------------------------

interface MockEventListener {
  (event: Event | MessageEvent): void;
}

/** All active mock instances — cleared before each test. */
const mockEventSourceInstances: MockEventSource[] = [];

class MockEventSource {
  url: string;
  onopen: MockEventListener | null = null;
  onmessage: MockEventListener | null = null;
  onerror: MockEventListener | null = null;
  closed = false;

  private namedListeners = new Map<string, Set<MockEventListener>>();

  constructor(url: string) {
    this.url = url;
    mockEventSourceInstances.push(this);
  }

  addEventListener(type: string, listener: MockEventListener): void {
    let set = this.namedListeners.get(type);
    if (!set) {
      set = new Set();
      this.namedListeners.set(type, set);
    }
    set.add(listener);
  }

  close(): void {
    this.closed = true;
  }

  // -----------------------------------------------------------------------
  // Test helpers — simulate real EventSource behaviour
  // -----------------------------------------------------------------------

  /** Simulate the server opening the connection. */
  triggerOpen(): void {
    this.onopen?.(new Event("open"));
  }

  /** Simulate an unnamed SSE message (fires onmessage). */
  triggerMessage(data: string, lastEventId?: string): void {
    const event = new MessageEvent("message", {
      data,
      lastEventId: lastEventId ?? "",
    });
    this.onmessage?.(event);
  }

  /** Simulate a named SSE event (fires addEventListener callbacks). */
  triggerEvent(type: string, data = ""): void {
    const event = new MessageEvent(type, { data });
    const listeners = this.namedListeners.get(type);
    if (listeners) {
      listeners.forEach((fn) => fn(event));
    }
  }

  /** Simulate a connection error. */
  triggerError(): void {
    this.onerror?.(new Event("error"));
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createQueryClient(): QueryClient {
  return new QueryClient();
}

/** Return the most recently created MockEventSource. */
function latestMock(): MockEventSource {
  const inst = mockEventSourceInstances[mockEventSourceInstances.length - 1];
  if (!inst) throw new Error("No MockEventSource instance created");
  return inst;
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockEventSourceInstances.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(() => {
  resetGenerationStreamClient();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GenerationStreamClient", () => {
  describe("subscribe", () => {
    it("creates an EventSource with the base URL", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");

      expect(mockEventSourceInstances).toHaveLength(1);
      expect(latestMock().url).toBe("/api/generations/stream");
    });

    it("includes lastEventId in the URL when previously tracked", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      // Subscribe first to create an EventSource, receive an event to populate
      // lastEventId, then error out to trigger reconnect.
      client.subscribe("req_1");
      latestMock().triggerOpen();
      latestMock().triggerMessage(
        JSON.stringify({ type: "candidate", requestId: "req_1", timestamp: 1 }),
        "evt_1",
      );

      // Disconnect and let reconnect happen
      latestMock().triggerError();
      // Advance past the backoff timer
      vi.advanceTimersByTime(2000);

      const reconnectUrl = latestMock().url;
      expect(reconnectUrl).toContain("lastEventId=evt_1");
    });

    it("does not create a duplicate EventSource when already connected", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      client.subscribe("req_2"); // second subscribe, same connection

      // Only one EventSource should have been created
      expect(mockEventSourceInstances).toHaveLength(1);
    });

    it("is idempotent — subscribing the same requestId twice is a no-op", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      client.subscribe("req_1"); // duplicate

      expect(mockEventSourceInstances).toHaveLength(1);
    });
  });

  describe("state transitions", () => {
    it("starts in disconnected state", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      expect(client.state).toBe("disconnected");
    });

    it("transitions connecting -> connected on open", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      const states: string[] = [];
      client.onStateChange((s) => states.push(s));

      client.subscribe("req_1");
      expect(client.state).toBe("connecting");
      expect(states).toContain("connecting");

      latestMock().triggerOpen();
      expect(client.state).toBe("connected");
      expect(states).toContain("connected");
    });

    it("transitions to disconnected on error", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      client.subscribe("req_1");
      latestMock().triggerOpen();

      latestMock().triggerError();

      expect(client.state).toBe("disconnected");
    });

    it("transitions to error after max reconnect attempts", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      client.subscribe("req_1");
      latestMock().triggerOpen();

      // First 5 errors → reconnectAttempts goes 0→1→2→3→4→5, each passes
      // the < MAX_RECONNECT_ATTEMPTS (5) check and schedules a reconnect.
      for (let i = 0; i < 5; i++) {
        latestMock().triggerError();
        // Advance past the exponential backoff so the reconnect creates a
        // fresh EventSource for the next triggerError.
        vi.advanceTimersByTime(35_000);
      }

      // 6th error — reconnectAttempts=5, 5 < 5 is false → error state
      latestMock().triggerError();
      expect(client.state).toBe("error");
    });
  });

  describe("event handling", () => {
    it("parses message events and invalidates the timeline query", () => {
      const qc = createQueryClient();
      const spy = vi.spyOn(qc, "invalidateQueries");
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      const eventData: StreamEvent = {
        type: "candidate",
        requestId: "req_1",
        attemptId: "att_1",
        timestamp: Date.now(),
      };
      latestMock().triggerMessage(JSON.stringify(eventData), "evt_1");

      expect(spy).toHaveBeenCalledWith({
        queryKey: ["creationTimeline"],
        refetchType: "active",
      });
    });

    it("deduplicates events with the same lastEventId", () => {
      const qc = createQueryClient();
      const spy = vi.spyOn(qc, "invalidateQueries");
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      const eventData: StreamEvent = {
        type: "progress",
        requestId: "req_1",
        timestamp: 100,
      };
      const payload = JSON.stringify(eventData);

      // First delivery
      latestMock().triggerMessage(payload, "evt_dupe");
      expect(spy).toHaveBeenCalledTimes(1);

      // Duplicate replay (same lastEventId)
      latestMock().triggerMessage(payload, "evt_dupe");
      expect(spy).toHaveBeenCalledTimes(1); // still 1
    });

    it("ignores malformed JSON payloads without throwing", () => {
      const qc = createQueryClient();
      const spy = vi.spyOn(qc, "invalidateQueries");
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      // Bad JSON
      expect(() => {
        latestMock().triggerMessage("not valid json{{{", "evt_bad");
      }).not.toThrow();

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("Last-Event-ID tracking", () => {
    it("stores the last event ID per request on message", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();
      latestMock().triggerMessage(
        JSON.stringify({ type: "completed", requestId: "req_1", timestamp: 1 }),
        "evt_42",
      );

      // Force a reconnect by triggering error + advancing timers
      latestMock().triggerError();
      vi.advanceTimersByTime(2000);

      // The reconnect URL should include the lastEventId
      expect(latestMock().url).toContain("lastEventId=evt_42");
    });

    it("tracks different event IDs for different requests", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_a");
      latestMock().triggerOpen();
      latestMock().triggerMessage(
        JSON.stringify({ type: "progress", requestId: "req_a", timestamp: 1 }),
        "evt_a_1",
      );
      latestMock().triggerMessage(
        JSON.stringify({ type: "progress", requestId: "req_b", timestamp: 2 }),
        "evt_b_1",
      );

      // On reconnect, the URL should contain the most recent lastEventId
      latestMock().triggerError();
      vi.advanceTimersByTime(2000);

      expect(latestMock().url).toContain("lastEventId=");
    });
  });

  describe("reconnect", () => {
    it("reconnects with exponential backoff on disconnect", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      // First disconnect → reconnect after ~2s (1000 * 2^1)
      latestMock().triggerError();
      expect(client.state).toBe("disconnected");
      expect(mockEventSourceInstances).toHaveLength(1); // not yet reconnected

      vi.advanceTimersByTime(1500);
      // Should not have reconnected yet (backoff is 2s)
      expect(mockEventSourceInstances).toHaveLength(1);

      vi.advanceTimersByTime(1000);
      // Now the reconnect should have fired
      expect(mockEventSourceInstances).toHaveLength(2);
      expect(client.state).toBe("connecting");
    });

    it("resets backoff on successful connection", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      // First disconnect + reconnect
      latestMock().triggerError();
      vi.advanceTimersByTime(2000);
      latestMock().triggerOpen(); // successful reconnect

      // Second disconnect should start backoff from 1 again (2s)
      latestMock().triggerError();
      vi.advanceTimersByTime(2000);
      expect(mockEventSourceInstances).toHaveLength(3); // initial + reconnect1 + reconnect2
    });
  });

  describe("unsubscribe", () => {
    it("removes the request ID from the active set", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      expect(client["activeRequestIds"].has("req_1")).toBe(true);

      client.unsubscribe("req_1");
      expect(client["activeRequestIds"].has("req_1")).toBe(false);
    });

    it("disconnects the EventSource when no active requests remain", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_a");
      client.subscribe("req_b");
      const es = latestMock();

      client.unsubscribe("req_a");
      expect(es.closed).toBe(false); // still have req_b

      client.unsubscribe("req_b");
      expect(es.closed).toBe(true);
      expect(client.state).toBe("disconnected");
    });

    it("does not disconnect when other requests are still active", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      client.subscribe("req_2");
      const es = latestMock();

      client.unsubscribe("req_1");
      expect(es.closed).toBe(false);
    });
  });

  describe("identity_expired", () => {
    it("fires identityExpired callbacks and transitions to error", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      const onExpired = vi.fn();
      client.onIdentityExpired(onExpired);

      client.subscribe("req_1");
      latestMock().triggerOpen();

      latestMock().triggerEvent("identity_expired");

      expect(onExpired).toHaveBeenCalledTimes(1);
      expect(client.state).toBe("error");
    });

    it("unsubscribe returned by onIdentityExpired prevents callback", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      const onExpired = vi.fn();
      const unsub = client.onIdentityExpired(onExpired);
      unsub();

      client.subscribe("req_1");
      latestMock().triggerOpen();
      latestMock().triggerEvent("identity_expired");

      expect(onExpired).not.toHaveBeenCalled();
    });
  });

  describe("destroy", () => {
    it("clears all state and disconnects", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();
      const es = latestMock();

      client.destroy();

      expect(es.closed).toBe(true);
      expect(client.state).toBe("disconnected");
      // Internally all sets/maps should be cleared
      expect(client["activeRequestIds"].size).toBe(0);
      expect(client["lastEventIds"].size).toBe(0);
      expect(client["processedEventIds"].size).toBe(0);
      expect(client["stateListeners"].size).toBe(0);
      expect(client["identityExpiredListeners"].size).toBe(0);
    });

    it("cancels pending reconnect timer", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);

      client.subscribe("req_1");
      latestMock().triggerOpen();
      latestMock().triggerError(); // starts reconnect timer

      client.destroy();

      // Advance time — no reconnect should happen
      vi.advanceTimersByTime(60_000);
      expect(mockEventSourceInstances).toHaveLength(1); // no new EventSource
    });
  });

  describe("state change listener", () => {
    it("calls listeners on state transitions", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      const listener = vi.fn();
      client.onStateChange(listener);

      client.subscribe("req_1");
      expect(listener).toHaveBeenCalledWith("connecting");

      latestMock().triggerOpen();
      expect(listener).toHaveBeenCalledWith("connected");

      listener.mockClear();
      latestMock().triggerError();
      expect(listener).toHaveBeenCalledWith("disconnected");
    });

    it("returns an unsubscribe function", () => {
      const qc = createQueryClient();
      const client = new GenerationStreamClient(qc);
      const listener = vi.fn();
      const unsub = client.onStateChange(listener);
      unsub();

      client.subscribe("req_1");
      latestMock().triggerOpen();

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("singleton (getGenerationStreamClient / resetGenerationStreamClient)", () => {
    it("returns the same instance on repeated calls", () => {
      const qc = createQueryClient();
      const a = getGenerationStreamClient(qc);
      const b = getGenerationStreamClient(qc);
      expect(a).toBe(b);
    });

    it("destroy and nullify on reset", () => {
      const qc = createQueryClient();
      const client = getGenerationStreamClient(qc);
      const spy = vi.spyOn(client, "destroy");

      resetGenerationStreamClient();

      expect(spy).toHaveBeenCalled();
      // Next get should create a new instance
      const fresh = getGenerationStreamClient(qc);
      expect(fresh).not.toBe(client);
    });
  });
});