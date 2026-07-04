import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TelemetryOwner, createTelemetryOwner } from "./telemetryOwner";

let dir: string;
let owner: TelemetryOwner;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "telemetry-test-"));
  owner = createTelemetryOwner({ dbPath: join(dir, "telemetry.db"), sync: true, mode: "local" });
});

afterEach(() => {
  owner.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("TelemetryOwner local storage", () => {
  it("records a redacted model-call telemetry event", () => {
    owner.recordModelCall({
      projectId: "p1",
      sessionId: "s1",
      traceId: "trace_1",
      source: "agent_chat",
      providerId: "local",
      model: "model-a",
      purpose: "agent_turn",
      status: "completed",
      durationMs: 1200,
      timeToFirstOutputMs: 300,
      outputTokensPerSecond: 25,
      promptTokens: 10,
      completionTokens: 30,
      cacheReadTokens: 2,
      finishReason: "stop",
      toolCount: 1,
      maxOutputTokens: 4096,
      timeoutMs: 60_000,
      payload: {
        sdk: "ai@7",
        prompt: "secret prompt",
        output: "secret output",
        traceKind: "chat_turn",
      },
    });

    const events = owner.listEvents({ projectId: "p1" });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      projectId: "p1",
      sessionId: "s1",
      traceId: "trace_1",
      source: "agent_chat",
      providerId: "local",
      model: "model-a",
      purpose: "agent_turn",
      status: "completed",
      durationMs: 1200,
      timeToFirstOutputMs: 300,
      outputTokensPerSecond: 25,
      promptTokens: 10,
      completionTokens: 30,
      cacheReadTokens: 2,
      finishReason: "stop",
      toolCount: 1,
    });
    expect(events[0]?.payload).toEqual({ sdk: "ai@7", traceKind: "chat_turn" });
  });

  it("filters by trace id and project id", () => {
    owner.recordModelCall(baseEvent({ projectId: "p1", traceId: "trace_1", model: "a" }));
    owner.recordModelCall(baseEvent({ projectId: "p1", traceId: "trace_2", model: "b" }));
    owner.recordModelCall(baseEvent({ projectId: "p2", traceId: "trace_1", model: "c" }));

    const events = owner.listEvents({ projectId: "p1", traceId: "trace_1" });

    expect(events.map((event) => event.model)).toEqual(["a"]);
  });

  it("does not persist when telemetry is off", () => {
    const disabled = createTelemetryOwner({
      dbPath: join(dir, "disabled.db"),
      sync: true,
      mode: "off",
    });
    try {
      disabled.recordModelCall(baseEvent({ projectId: "p1" }));
      expect(disabled.listEvents({ projectId: "p1" })).toEqual([]);
      expect(disabled.currentMode()).toBe("off");
    } finally {
      disabled.close();
    }
  });

  it("isolates persistence failures from callers", () => {
    const broken = createTelemetryOwner({ dbPath: dir, sync: true, mode: "local" });
    try {
      expect(() => broken.recordModelCall(baseEvent({ projectId: "p1" }))).not.toThrow();
      expect(broken.listEvents({ projectId: "p1" })).toEqual([]);
      expect(broken.droppedCount()).toBeGreaterThanOrEqual(1);
    } finally {
      broken.close();
    }
  });
});

function baseEvent(
  overrides: Partial<Parameters<TelemetryOwner["recordModelCall"]>[0]> = {},
): Parameters<TelemetryOwner["recordModelCall"]>[0] {
  return {
    projectId: "p1",
    source: "agent_chat",
    providerId: "local",
    model: "model-a",
    purpose: "agent_turn",
    status: "completed",
    durationMs: 1,
    ...overrides,
  };
}
