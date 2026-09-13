import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GenerationStreamClient,
  getGenerationStreamClient,
  resetGenerationStreamClient,
} from "./creationGenerationStream";

const instances: MockEventSource[] = [];

class MockEventSource {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();

  constructor(readonly url: string) {
    instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const callback = listener as (event: MessageEvent) => void;
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(callback);
    this.listeners.set(type, listeners);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  emit(type: string, id: string, data = "{}"): void {
    const event = new MessageEvent(type, { data, lastEventId: id });
    const listeners = this.listeners.get(type);
    if (listeners) {
      for (const listener of listeners) listener(event);
    }
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }
}

beforeEach(() => {
  instances.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", MockEventSource);
});

afterEach(() => {
  resetGenerationStreamClient();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("GenerationStreamClient", () => {
  it("subscribes to the existing per-request stream route", () => {
    const client = new GenerationStreamClient(new QueryClient());
    client.subscribe("req/a");
    expect(instances[0]?.url).toBe("/api/generations/req%2Fa/stream");
  });

  it("opens one stream per active request and deduplicates subscriptions", () => {
    const client = new GenerationStreamClient(new QueryClient());
    client.subscribe("req_1");
    client.subscribe("req_1");
    client.subscribe("req_2");
    expect(instances.map((source) => source.url)).toEqual([
      "/api/generations/req_1/stream",
      "/api/generations/req_2/stream",
    ]);
    instances[0]!.open();
    expect(client.state).toBe("connecting");
    instances[1]!.open();
    expect(client.state).toBe("connected");
  });

  it("consumes named generation events and deduplicates replayed IDs", () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const client = new GenerationStreamClient(queryClient);
    client.subscribe("req_1");
    instances[0]!.emit("candidate", "7", JSON.stringify({ outputId: "out_1" }));
    instances[0]!.emit("candidate", "7", JSON.stringify({ outputId: "out_1" }));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["creationTimeline"],
      refetchType: "active",
    });
  });

  it("closes a request stream after a terminal event", () => {
    const client = new GenerationStreamClient(new QueryClient());
    client.subscribe("req_1");
    const source = instances[0]!;
    source.emit("completed", "8");
    expect(source.closed).toBe(true);
    expect(client.state).toBe("disconnected");
  });

  it("reconnects with the last acknowledged cursor", () => {
    const client = new GenerationStreamClient(new QueryClient());
    client.subscribe("req_1");
    instances[0]!.open();
    instances[0]!.emit("running", "12");
    instances[0]!.error();
    vi.advanceTimersByTime(2_000);
    expect(instances[1]?.url).toBe("/api/generations/req_1/stream?lastEventId=12");
  });

  it("unsubscribe and destroy close live sources and cancel reconnects", () => {
    const client = new GenerationStreamClient(new QueryClient());
    client.subscribe("req_1");
    client.subscribe("req_2");
    client.unsubscribe("req_1");
    expect(instances[0]?.closed).toBe(true);
    client.destroy();
    expect(instances[1]?.closed).toBe(true);
    expect(client.state).toBe("disconnected");
  });

  it("notifies identity expiry from a named event", () => {
    const listener = vi.fn();
    const client = new GenerationStreamClient(new QueryClient());
    client.onIdentityExpired(listener);
    client.subscribe("req_1");
    instances[0]!.emit("identity_expired", "");
    expect(listener).toHaveBeenCalledOnce();
    expect(client.state).toBe("error");
  });

  it("provides one resettable singleton", () => {
    const queryClient = new QueryClient();
    const first = getGenerationStreamClient(queryClient);
    expect(first).toBe(getGenerationStreamClient(queryClient));
    resetGenerationStreamClient();
    expect(getGenerationStreamClient(queryClient)).not.toBe(first);
  });
});
