/**
 * 审计 owner 的契约回归：trace 生命周期、脱敏与保留策略、诊断通道适配与 observer 隔离。
 *
 * 跨层：`auditOwner`（含 `auditTurn` 的 listener 与 `auditedStateAccess` 观察器）→ 真实
 * better-sqlite3 文件库。
 * 真实依赖：每个用例一个临时目录下的 sqlite 文件，`sync: true` 同步写；异步落盘那条用例需要
 * 第二条独立连接来观察「还没写盘」，内存库或 mock 都测不出这一点。
 * 替身：只在诊断通道的降级分支里临时把 `process.release` 置空模拟非 Node 运行时，其余不 mock。
 * 时间控制：保留期用例把 `retentionMs` 设成 1ms、清理基准传当前时间 +1000，不靠 sleep。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ProjectStateAccess, SessionEvent } from "@muvka/agent";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AuditOwner,
  auditOwner,
  createAuditOwner,
  sanitizeProviderExchange,
} from "./auditOwner";
import { auditedStateAccess, createAuditTurnListener } from "./auditTurn";

/** 临时目录只放 R: 或 CALLIOPE_TEMP_ROOT，不落系统临时目录。 */
const TEMP_BASE = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-audit";

let dir: string;
let owner: AuditOwner;

// 每个用例一个临时目录里的库；`sync: true` 让每次写入立即落盘，保持断言可预测。
beforeEach(() => {
  mkdirSync(TEMP_BASE, { recursive: true });
  dir = mkdtempSync(join(TEMP_BASE, "audit-test-"));
  owner = createAuditOwner({ dbPath: join(dir, "audit.db"), sync: true });
});

afterEach(() => {
  owner.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("AuditOwner trace lifecycle", () => {
  it("records a completed trace with ordered events", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1", sessionId: "s1" });
    owner.event("user_message", { text: "hi" }, { trace });
    owner.event("assistant_text", { text: "hello" }, { trace });
    owner.closeTrace(trace, { status: "completed" });

    const rollup = owner.getTrace(trace.id);
    expect(rollup?.status).toBe("completed");
    expect(rollup?.project_id).toBe("p1");

    const events = owner.getEvents(trace.id);
    // seq 严格递增且从 1 开始（1 是 trace_open）
    expect(events.map((e) => e.seq)).toEqual([...events.keys()].map((i) => i + 1));
    expect(events[0]?.category).toBe("trace_open");
    expect(events.at(-1)?.category).toBe("trace_close");
    expect(events.map((e) => e.category)).toContain("user_message");
  });

  it("keeps a trace open as 'running' until closed", () => {
    const trace = owner.openTrace({ kind: "task", projectId: "p1", taskId: "t1" });
    expect(owner.getTrace(trace.id)?.status).toBe("running");
    owner.closeTrace(trace, { status: "completed" });
    expect(owner.getTrace(trace.id)?.status).toBe("completed");
  });
});

describe("truncation & failure never lose data", () => {
  it("flags truncation and stores only a verifiable output summary", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    owner.event(
      "model_call",
      { finishReason: "length", truncated: true, outputText: "partial answer before cutoff" },
      { trace },
    );
    owner.closeTrace(trace, { status: "failed", error: "output_limit" });

    expect(owner.getTrace(trace.id)?.truncated).toBe(true);
    expect(owner.getTrace(trace.id)?.status).toBe("failed");
    // 大字段或敏感字段不落原文，只留可校验的摘要（redacted + 字节数 + sha256）。
    const modelCall = owner.getEvents(trace.id).find((e) => e.category === "model_call");
    expect((modelCall?.payload as Record<string, any>)?.outputText).toMatchObject({
      redacted: true,
      bytes: expect.any(Number),
      sha256: expect.any(String),
    });
  });

  it("captures a streamed-text digest even when the turn fails mid-stream", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const { listener, finalizeStreamedText } = createAuditTurnListener(owner, trace);
    listener({ type: "assistant_delta", text: "Once " });
    listener({ type: "assistant_delta", text: "upon " });
    listener({ type: "assistant_delta", text: "a time" });
    // 模拟中途失败：错误路径在 close 之前先调 finalize
    finalizeStreamedText();
    owner.closeTrace(trace, { status: "interrupted" });

    const finalText = owner.getEvents(trace.id).find((e) => e.category === "assistant_text") as
      | Record<string, unknown>
      | undefined;
    expect((finalText?.payload as Record<string, any>)?.text).toMatchObject({
      redacted: true,
      sha256: expect.any(String),
    });
    expect((finalText?.payload as Record<string, unknown>)?.streamed).toBe(true);
  });
});

describe("model lifecycle audit events", () => {
  it("records model_lifecycle events in order", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1", sessionId: "s1" });
    owner.event(
      "model_lifecycle",
      {
        lifecycleSummary: {
          kind: "call_start",
          status: "started",
          callId: "call_1",
          idSource: "generated",
          timestampMs: 1,
          inputToolNames: ["read_project_state"],
        },
      },
      { trace },
    );
    owner.event(
      "model_lifecycle",
      {
        lifecycleSummary: {
          kind: "call_end",
          status: "completed",
          callId: "call_1",
          idSource: "generated",
          timestampMs: 2,
          usage: { promptTokens: 1, completionTokens: 2 },
        },
      },
      { trace },
    );
    owner.closeTrace(trace, { status: "completed" });

    const events = owner
      .getEvents(trace.id)
      .filter((event) => event.category === "model_lifecycle");
    expect(events.map((event) => event.seq)).toEqual([2, 3]);
    expect(
      events.map((event) => (event.payload as Record<string, any>).lifecycleSummary.kind),
    ).toEqual(["call_start", "call_end"]);
    // 模型输入消息体量大且含用户内容，任何形式都不进审计。
    expect(JSON.stringify(events)).not.toContain("inputMessages");
  });
});

describe("tool result audit policy", () => {
  it("stores a bounded digest instead of a large tool result", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const { listener } = createAuditTurnListener(owner, trace);
    const big = "x".repeat(5000);
    listener({ type: "tool_result", callId: "c1", result: big });
    owner.closeTrace(trace, { status: "completed" });

    const toolResult = owner.getEvents(trace.id).find((e) => e.category === "tool_result");
    // 5002 = 5000 个字符 + JSON 字符串的两个引号（ASCII 一字符一字节）。
    expect((toolResult?.payload as Record<string, any>)?.result).toMatchObject({
      redacted: true,
      bytes: 5002,
      sha256: expect.any(String),
    });
  });
});

describe("redaction and retention", () => {
  it("removes credentials, cookies, prompts and reasoning from persisted payloads", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    owner.event(
      "model_call",
      {
        apiKey: "secret-value",
        cookie: "session=value",
        prompt: "private prompt",
        reasoning: "private chain",
        status: "completed",
      },
      { trace },
    );
    owner.closeTrace(trace, { status: "completed" });

    const serialized = JSON.stringify(owner.getEvents(trace.id));
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("session=value");
    expect(serialized).not.toContain("private prompt");
    expect(serialized).not.toContain("private chain");
    // 脱敏会留版本标记，便于判断落盘内容是摘要而不是原文。
    expect(serialized).toContain("audit-redaction-v1");
  });

  it("deletes expired rows in bounded idempotent batches", () => {
    const expiring = createAuditOwner({
      dbPath: join(dir, "expiring.db"),
      sync: true,
      retentionMs: 1,
      cleanupBatch: 100,
    });
    const trace = expiring.openTrace({ kind: "chat_turn", projectId: "p1" });
    expiring.closeTrace(trace, { status: "completed" });
    // 清理基准取当前时间 +1000，保证刚写下的行已过期；第二次返回 0 说明清理可重入。
    expect(expiring.cleanupExpired(Date.now() + 1000)).toMatchObject({
      events: 2,
      traces: 1,
    });
    expect(expiring.cleanupExpired(Date.now() + 1000)).toEqual({ events: 0, traces: 0 });
    expiring.close();
  });

  it("keeps an expired trace until every bounded event batch is removed", () => {
    const expiring = createAuditOwner({
      dbPath: join(dir, "expiring-small-batch.db"),
      sync: true,
      retentionMs: 1,
      cleanupBatch: 1,
    });
    const trace = expiring.openTrace({ kind: "chat_turn", projectId: "p1" });
    expiring.closeTrace(trace, { status: "completed" });

    // 每批只删 1 行：事件没清完之前，trace 行不能先消失。
    expect(expiring.cleanupExpired(Date.now() + 1000)).toEqual({ events: 1, traces: 0 });
    expect(expiring.cleanupExpired(Date.now() + 1000)).toEqual({ events: 1, traces: 1 });
    expiring.close();
  });
});

describe("skills: available vs invoked diff", () => {
  it("derives skills not invoked from the available set minus the invoked set", () => {
    const trace = owner.openTrace({
      kind: "chat_turn",
      projectId: "p1",
      skillsAvailable: ["markgate", "novel", "storyboard"],
    });
    const { listener } = createAuditTurnListener(owner, trace);
    listener({ type: "skill_started", skillName: "markgate" });
    owner.closeTrace(trace, { status: "completed" });

    const close = owner.getEvents(trace.id).find((e) => e.category === "trace_close");
    const payload = close?.payload as Record<string, unknown>;
    expect(payload.skillsInvoked).toEqual(["markgate"]);
    expect(payload.skillsNotInvoked).toEqual(["novel", "storyboard"]);
  });
});

describe("FlowGuard audit events", () => {
  it("regression: FlowGuard session 事件写入 guard 审计事件（20260623-flowguard-direct-skill-state-and-audit）", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const { listener } = createAuditTurnListener(owner, trace);
    listener({
      type: "flow_guard",
      action: "rewrite",
      matchedRules: ["agent.storyboard_table"],
      reasons: ["missing required skill: one of storyboard-table"],
    });
    owner.closeTrace(trace, { status: "completed" });

    const event = owner.getEvents(trace.id).find((item) => item.category === "guard_rewrite");
    expect(event?.payload).toMatchObject({
      matchedRules: ["agent.storyboard_table"],
      code: null,
      reasons: ["missing required skill: one of storyboard-table"],
    });
  });
});

describe("workflow route audit events", () => {
  it("records the deterministic route evidence without prompt text", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const { listener } = createAuditTurnListener(owner, trace);
    listener({
      type: "workflow_route",
      route: {
        stage: "storyboard",
        surface: "production",
        role: "executor",
        allowedTaskTypes: ["storyboard_image_generation"],
        missingPrerequisites: [],
        completionContract: "state_write",
        taskCreatableByAgent: false,
        evidence: ["intent:storyboard", "targetId:ep_1"],
      },
    });
    owner.closeTrace(trace, { status: "completed" });

    const event = owner.getEvents(trace.id).find((item) => item.category === "workflow_route");
    expect(event?.payload).toMatchObject({
      stage: "storyboard",
      surface: "production",
      role: "executor",
      completion: "state_write",
      missingPrerequisites: [],
      evidence: ["intent:storyboard", "targetId:ep_1"],
    });
  });
});

describe("non-blocking writes", () => {
  it("does not write to disk until flushed (request path stays I/O-free)", () => {
    const path = join(dir, "async.db");
    // flush 间隔设成 60s，用例里手工 flush，断言不依赖定时器。
    const asyncOwner = createAuditOwner({ dbPath: path, sync: false, flushMs: 60_000 });
    const trace = asyncOwner.openTrace({ kind: "chat_turn", projectId: "p1" });
    asyncOwner.event("assistant_text", { text: "x" }, { trace });

    // 另开一条独立连接：此刻还看不到任何事件，说明事件只在内存队列里，emit() 没有落盘 I/O。
    const probe = new Database(path);
    // 表可能还没建，先按最小列定义建一张空表，只用它来数行数。
    probe.exec(
      "CREATE TABLE IF NOT EXISTS audit_events (id TEXT, trace_id TEXT, seq INT, ts INT, project_id TEXT, session_id TEXT, task_id TEXT, category TEXT, phase TEXT, payload TEXT)",
    );
    const before = probe.prepare("SELECT COUNT(*) AS n FROM audit_events").get() as { n: number };
    expect(before.n).toBe(0);

    asyncOwner.flush();
    const after = probe.prepare("SELECT COUNT(*) AS n FROM audit_events").get() as { n: number };
    expect(after.n).toBeGreaterThan(0);
    probe.close();
    asyncOwner.close();
  });
});

describe("observer isolation", () => {
  it("auditedStateAccess returns the underlying value and never throws on read", async () => {
    const base: ProjectStateAccess = {
      read: async () => ({ rows: [1, 2, 3] }),
      write: async () => ({ ok: true }),
      searchMemory: async () => [],
      createTask: async () => ({}),
      cancelTask: async () => ({}),
      cancelAllTasks: async () => ({}),
    };
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const audited = owner.runInTrace(trace, () => auditedStateAccess(owner, base));
    const result = await owner.runInTrace(trace, () => audited.read("script_episodes"));
    expect(result).toEqual({ rows: [1, 2, 3] });
    owner.closeTrace(trace, { status: "completed" });

    const read = owner.getEvents(trace.id).find((e) => e.category === "state_read");
    expect((read?.payload as Record<string, unknown>)?.kind).toBe("script_episodes");
  });

  it("event() with no ambient trace is a no-op (does not throw)", () => {
    expect(() => owner.event("assistant_text", { text: "orphan" })).not.toThrow();
  });

  it("a malformed session event does not throw out of the listener", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    const { listener } = createAuditTurnListener(owner, trace);
    expect(() => listener({ type: "definitely_unknown" } as unknown as SessionEvent)).not.toThrow();
    owner.closeTrace(trace, { status: "completed" });
  });
});

describe("AsyncLocalStorage attribution", () => {
  it("attributes events emitted inside runInTrace to that trace without an explicit handle", () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    owner.runInTrace(trace, () => {
      expect(owner.currentTrace()?.id).toBe(trace.id);
      owner.event("model_call", { outputText: "ambient" });
    });
    owner.closeTrace(trace, { status: "completed" });
    const call = owner.getEvents(trace.id).find((e) => e.category === "model_call");
    expect((call?.payload as Record<string, any>)?.outputText).toMatchObject({
      redacted: true,
      sha256: expect.any(String),
    });
    expect(owner.getTrace(trace.id)?.rounds).toBe(1);
  });
});

describe("process-wide singleton", () => {
  it("pins the global audit owner to globalThis", () => {
    expect((globalThis as { __muvkaAuditOwner?: unknown }).__muvkaAuditOwner).toBe(auditOwner);
  });
});

describe("diagnostics channel adapter", () => {
  it("forwards diagnostics channel messages to audit when Node runtime is available", async () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1", sessionId: "s1" });
    await owner.attachDiagnosticsChannel("ai:telemetry:test-available");
    const dc = await import("node:diagnostics_channel");
    const ch = dc.tracingChannel("ai:telemetry:test-available");
    owner.runInTrace(trace, () => {
      ch.start.publish({ callId: "call_1", status: "started" });
    });
    owner.closeTrace(trace, { status: "completed" });
    const events = owner
      .getEvents(trace.id)
      .filter(
        (e) =>
          e.category === "model_lifecycle" &&
          (e.payload as Record<string, unknown>)?.source === "diagnostics_channel",
      );
    expect(events).toHaveLength(1);
    expect((events[0]?.payload as Record<string, unknown>)?.lifecycleSummary).toMatchObject({
      kind: "start",
      callId: "call_1",
      status: "started",
    });
  });

  it("degrades silently when not in Node runtime", async () => {
    // 把 `process.release` 临时置空模拟非 Node 运行时；finally 里恢复，避免污染其他用例。
    const originalRelease = process.release;
    Object.defineProperty(process, "release", { value: undefined, configurable: true });
    try {
      await owner.attachDiagnosticsChannel("ai:telemetry:test-unavailable");
      const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
      const dc = await import("node:diagnostics_channel");
      const ch = dc.tracingChannel("ai:telemetry:test-unavailable");
      ch.start.publish({ callId: "call_1" });
      owner.closeTrace(trace, { status: "completed" });
      const events = owner
        .getEvents(trace.id)
        .filter((e) => (e.payload as Record<string, unknown>)?.source === "diagnostics_channel");
      expect(events).toEqual([]);
    } finally {
      Object.defineProperty(process, "release", {
        value: originalRelease,
        configurable: true,
      });
    }
  });

  it("isolates audit sink errors from diagnostics channel subscribers", async () => {
    const trace = owner.openTrace({ kind: "chat_turn", projectId: "p1" });
    await owner.attachDiagnosticsChannel("ai:telemetry:test-sink-error");
    const eventSpy = vi.spyOn(owner, "event").mockImplementation(() => {
      throw new Error("audit sink failed");
    });
    const dc = await import("node:diagnostics_channel");
    const ch = dc.tracingChannel("ai:telemetry:test-sink-error");
    expect(() => ch.start.publish({ callId: "call_1" })).not.toThrow();
    eventSpy.mockRestore();
    owner.closeTrace(trace, { status: "completed" });
  });
});

describe("sanitizeProviderExchange (D-1210)", () => {
  const secrets = ["sk-live-abcdef123456"];

  it("redacts by field name and by value, folds inline media, and keeps plain prompts readable", () => {
    const out = sanitizeProviderExchange(
      {
        url: "https://api.example.com/v1/jobs?api_key=zzzz&page=2",
        headers: {
          Authorization: "Bearer sk-live-abcdef123456",
          "X-Api-Key": "k",
          Accept: "application/json",
        },
        body: {
          prompt: "a calm lake at dawn",
          note: "token sk-live-abcdef123456 leaked here",
          image: `data:image/png;base64,${"QUJD".repeat(100)}`,
          raw: "A".repeat(400),
          short: "ABC=",
        },
        error: new Error("denied for sk-live-abcdef123456"),
      },
      { secrets },
    ) as Record<string, any>;

    expect(out.headers.Authorization).toBe("[redacted]");
    expect(out.headers["X-Api-Key"]).toBe("[redacted]");
    expect(out.headers.Accept).toBe("application/json");
    expect(out.url).toBe("https://api.example.com/v1/jobs?api_key=[redacted]&page=2");
    expect(out.body.prompt).toBe("a calm lake at dawn");
    expect(out.body.note).toBe("token [redacted] leaked here");
    expect(out.body.image).toEqual({ inlineMedia: true, mediaType: "image/png", bytes: 300 });
    expect(out.body.raw).toEqual({
      inlineMedia: true,
      mediaType: "application/octet-stream",
      bytes: 300,
    });
    expect(out.body.short).toBe("ABC=");
    expect(out.error).toEqual({ name: "Error", message: "denied for [redacted]" });
    expect(JSON.stringify(out)).not.toContain("sk-live-abcdef123456");
  });

  it("bounds depth, width and string length without throwing", () => {
    let deep: Record<string, unknown> = { leaf: "x" };
    for (let i = 0; i < 12; i++) deep = { child: deep };
    const wide = Array.from({ length: 150 }, (_, i) => i);
    const out = sanitizeProviderExchange(
      { deep, wide, long: "字".repeat(2000), keyed: { password: "p", ok: 1 } },
      { secrets: [] },
    ) as Record<string, any>;
    expect(JSON.stringify(out.deep)).toContain("[depth-limited]");
    expect(out.wide).toHaveLength(100);
    expect(Buffer.byteLength(out.long)).toBeLessThanOrEqual(2_048 + 64);
    expect(out.long.endsWith("[truncated]")).toBe(true);
    expect(out.keyed).toEqual({ password: "[redacted]", ok: 1 });
  });

  it("does not hash prompt-like fields the way audit events do", () => {
    const out = sanitizeProviderExchange(
      { prompt: "keep me", text: "and me", result: "and me too" },
      { secrets: [] },
    );
    expect(out).toEqual({ prompt: "keep me", text: "and me", result: "and me too" });
  });
});
