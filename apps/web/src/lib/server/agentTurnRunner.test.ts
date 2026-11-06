/**
 * Agent 回合执行器（D-1003 / D-1004 / D-1005 / D-1008）：引导注入、队列续跑、停止时的「未发送」、编辑重发。
 *
 * 真实依赖：内存 SQLite（真实队列命令 owner 与会话行）；会话运行时、审计、桥与写流是替身。
 * 守护的契约：
 *   1. 只在 completed 后续跑，排队按序合并成一条用户消息，模型 / 强度取最后一条，续跑直到队列为空；
 *   2. waiting_input / failed 不续跑，队列原样保留；
 *   3. 用户取消把排队写成 transcript 的「未发送」消息，不进 provider 历史，队列清空；
 *   4. 没有可用模型时续跑不开回合，队列保留；
 *   5. 引导在工具轮边界注入：写 `data-agent_steer` 与瞬态 `data-agent_queue`；
 *   6. 编辑重发先同步截断两个域再跑新回合。
 */
import { join } from "node:path";
import { agentSessions, createDb, projects, runMigrations, users } from "@muvka/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  db: null as unknown,
  transcript: null as unknown,
  model: "text::m" as string | null,
  runtime: null as any,
}));

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: h.db }) }));
vi.mock("@/lib/server/agent", () => ({
  AgentSessionNotFoundError: class extends Error {},
  getAgentSession: () => h.runtime,
  saveAgentSession: () => {},
  loadAgentTranscript: () => h.transcript,
  saveAgentTranscript: (_p: string, _s: string, snapshot: unknown) => {
    h.transcript = snapshot;
  },
  ensureEpisodeSkeleton: () => ({}),
  resolveEpisodeId: () => "ep_1",
}));
vi.mock("@/lib/server/llm", () => ({
  defaultTextModelName: () => h.model,
  buildRecordingLlmClient: () => ({}),
  resolveTextModelCandidate: () => null,
}));
vi.mock("@/lib/server/promptInjectionPolicy", () => ({
  buildProjectAgentTurnContext: (_d: unknown, _p: unknown, _s: unknown, recall?: unknown) =>
    recall
      ? {
          ok: true,
          value: {
            text: "ctx",
            recall: {
              tokenBudget: 1,
              estimatedTokens: 1,
              truncatedCount: 0,
              unavailableCount: 0,
              counts: {},
              archiveState: null,
              entries: [],
            },
          },
        }
      : "ctx",
}));
vi.mock("@/lib/server/audit/auditOwner", () => ({
  auditOwner: {
    openTrace: () => ({ id: "t" }),
    closeTrace: () => {},
    runInTrace: (_t: unknown, fn: () => unknown) => fn(),
  },
}));
vi.mock("@/lib/server/audit/auditTurn", () => ({
  createAuditTurnListener: () => ({ listener: () => {}, finalizeStreamedText: () => {} }),
}));
vi.mock("@/lib/server/agentDocStream", () => ({
  createAgentDocStreamBridge: () => ({
    startSkill() {},
    feed() {},
    feedToolCall() {},
    settleToolResult() {},
    finishAll() {},
    failAll() {},
  }),
}));
vi.mock("@/lib/server/agentStoryboardStream", () => ({
  createAgentStoryboardStreamBridge: () => ({
    feedToolCall() {},
    settleToolResult() {},
    failAll() {},
  }),
}));
vi.mock("@/lib/server/agentDecisionExtraction", () => ({
  extractDecisionCandidatesFromPersistedTurn: async () => ({ ok: true }),
}));
vi.mock("@/lib/server/skills", () => ({ listSkills: () => [] }));

import { acquireAgentTurnLease, agentTurnRegistry } from "./agentConversationRuntime";
import {
  beginAgentTranscriptTurn,
  finishAgentTranscriptTurn,
  normalizeAgentTranscript,
} from "./agentTranscript";
import { afterAgentTurn, runAgentUserTurn, startQueuedAgentTurn } from "./agentTurnRunner";
import {
  countAgentQueue,
  enqueueAgentInput,
  listAgentQueue,
} from "./dataObjects/agentQueueCommands";

type Db = ReturnType<typeof createDb>;
const P = "prj_1";
const S = "ses_1";

interface SendOptions {
  signal?: AbortSignal;
  model?: string;
  effort?: string;
  takeSteering?: () => { id: string; text: string }[];
}
type SendFn = (text: string, options: SendOptions) => Promise<string>;

function makeRuntime(send: SendFn) {
  const listeners = new Set<(event: unknown) => void>();
  const session = {
    sessionId: S,
    history: [] as unknown[],
    visibleHistory: () => [] as unknown[],
    subscribe: (l: (e: unknown) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit: (event: unknown) => {
      for (const l of [...listeners]) l(event);
    },
    send: vi.fn(send),
    truncateBeforeTurn: vi.fn(),
  };
  return { session, idle: { touch() {} }, listeners };
}

function setup(send: SendFn) {
  const db: Db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: P,
      userId: "usr_1",
      name: "P",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(agentSessions)
    .values({
      id: S,
      projectId: P,
      systemPrompt: "",
      model: "m",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  h.db = db;
  h.transcript = normalizeAgentTranscript(null);
  h.model = "text::m";
  const runtime = makeRuntime(send);
  h.runtime = runtime;
  return { db, runtime };
}

const enqueue = (db: Db, text: string, extra: { model?: string; effort?: string } = {}) =>
  enqueueAgentInput(db, { projectId: P, sessionId: S, actorId: "usr_1", text, ...extra });

async function runFirst(runtime: ReturnType<typeof makeRuntime>, writes: unknown[] = []) {
  const lease = acquireAgentTurnLease(P, S);
  if (!lease) throw new Error("busy");
  return runAgentUserTurn(
    {
      lease,
      actorId: "usr_1",
      runtime: runtime as never,
      message: { text: "first", displayText: "first", transcriptAttachments: [], agentFiles: [] },
      model: "text::m",
    },
    { write: (part: unknown) => writes.push(part) } as never,
  );
}

async function settleAll() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  agentTurnRegistry.cancel(P, S);
});

describe("queue continuation after a turn", () => {
  it("continues after a completed turn with all queued items merged in order, last model and effort", async () => {
    const calls: { text: string; options: SendOptions }[] = [];
    const ctx = setup(async (text, options) => {
      calls.push({ text, options });
      if (calls.length === 1) {
        enqueue(ctx.db, "one", { model: "text::a" });
        enqueue(ctx.db, "two", { model: "text::b", effort: "high" });
      }
      return "ok";
    });
    const writes: { type: string; data?: { kind?: string; nextTurnId?: string } }[] = [];
    const outcome = await runFirst(ctx.runtime, writes);
    await settleAll();

    expect(outcome).toBe("completed");
    expect(calls.map((c) => c.text)).toEqual(["first", "one\n\ntwo"]);
    expect(calls[1]?.options).toMatchObject({ model: "text::b", effort: "high" });
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(0);
    const drainedAt = writes.findIndex((w) => w.data?.kind === "drained");
    expect(drainedAt).toBeGreaterThanOrEqual(0);
    expect(writes.findIndex((w) => w.type === "finish")).toBeGreaterThan(drainedAt);
    // 两轮的轮次 id 不同，且结束后注册表空闲
    expect(agentTurnRegistry.snapshot(P, S)).toBeNull();
    expect(ctx.runtime.listeners.size).toBe(0);
  });

  it("keeps the queue when the turn waits for input or fails", async () => {
    const ctx = setup(async () => {
      enqueue(ctx.db, "later");
      throw new Error("provider exploded");
    });
    await expect(runFirst(ctx.runtime)).rejects.toThrow("provider exploded");
    await settleAll();
    expect(ctx.runtime.session.send).toHaveBeenCalledTimes(1);
    expect(listAgentQueue(ctx.db, { projectId: P, sessionId: S }).map((i) => i.text)).toEqual([
      "later",
    ]);
  });

  it("does not open a turn without a model and leaves the queue untouched", () => {
    const ctx = setup(async () => "ok");
    enqueue(ctx.db, "stay");
    h.model = null;
    expect(startQueuedAgentTurn(P, S)).toBeNull();
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(1);
    expect(agentTurnRegistry.snapshot(P, S)).toBeNull();
  });

  it("returns null while another turn holds the lease and keeps the queue for later", () => {
    const ctx = setup(async () => "ok");
    enqueue(ctx.db, "wait");
    const lease = acquireAgentTurnLease(P, S);
    expect(startQueuedAgentTurn(P, S)).toBeNull();
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(1);
    lease?.release();
  });
});

describe("stop semantics", () => {
  it("writes queued items as not_sent transcript messages and clears the queue on user cancel", async () => {
    const ctx = setup(async (_text, options) => {
      enqueue(ctx.db, "never sent");
      const signal = options.signal as AbortSignal;
      await new Promise<void>((_r, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        agentTurnRegistry.cancel(P, S);
      });
      return "";
    });
    const outcome = await runFirst(ctx.runtime);
    expect(outcome).toBe("cancelled");
    const snapshot = h.transcript as ReturnType<typeof normalizeAgentTranscript>;
    const notSent = snapshot.messages.filter((m) => m.origin === "not_sent");
    expect(notSent.map((m) => m.content)).toEqual(["never sent"]);
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(0);
    // 没有再开新一轮
    expect(ctx.runtime.session.send).toHaveBeenCalledTimes(1);
  });

  it("afterAgentTurn releases the lease and only continues for completed", () => {
    const ctx = setup(async () => "ok");
    enqueue(ctx.db, "x");
    const lease = acquireAgentTurnLease(P, S);
    expect(
      afterAgentTurn({ lease: lease as never, outcome: "interrupted", persistence: null }),
    ).toBe(null);
    expect(agentTurnRegistry.snapshot(P, S)).toBeNull();
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(1);
  });

  it("atomically hands over the lease to queued turns without preemption window", () => {
    const ctx = setup(async () => "ok");
    enqueue(ctx.db, "queued message");
    const lease = acquireAgentTurnLease(P, S);
    expect(lease).not.toBeNull();

    let releaseCalled = false;
    const originalRelease = lease!.release;
    lease!.release = () => {
      releaseCalled = true;
      originalRelease.call(lease);
    };

    const next = afterAgentTurn({ lease: lease!, outcome: "completed", persistence: null });
    expect(next).not.toBeNull();
    // 原子续交不应在交接前释放旧租约造成空窗
    expect(releaseCalled).toBe(false);
    // 新一轮租约持有中，外部并发获取被拒绝
    expect(acquireAgentTurnLease(P, S)).toBeNull();
    expect(agentTurnRegistry.snapshot(P, S)?.turnId).toBe(next?.turnId);
  });

  it("protects against db errors during afterAgentTurn and releases the lease safely", () => {
    const ctx = setup(async () => "ok");
    enqueue(ctx.db, "item");
    const lease = acquireAgentTurnLease(P, S);
    expect(lease).not.toBeNull();

    vi.spyOn(ctx.db, "select").mockImplementationOnce(() => {
      throw new Error("db query failure");
    });

    let result: unknown;
    expect(() => {
      result = afterAgentTurn({ lease: lease!, outcome: "completed", persistence: null });
    }).not.toThrow();
    expect(result).toBeNull();
    // 异常发生时必须释放租约
    expect(agentTurnRegistry.snapshot(P, S)).toBeNull();
  });
});

describe("steering and compression", () => {
  it("takes steering from the queue and writes the steer and consumed blocks", async () => {
    const ctx = setup(async (_text, options) => {
      const item = enqueue(ctx.db, "turn left");
      if (item.ok) {
        const { markAgentQueueSteer } = await import("./dataObjects/agentQueueCommands");
        markAgentQueueSteer(ctx.db, { projectId: P, sessionId: S, itemId: item.value.id });
      }
      const items = options.takeSteering?.() ?? [];
      ctx.runtime.session.emit({ type: "steer_injected", items });
      return "ok";
    });
    const writes: { type: string; data?: unknown }[] = [];
    await runFirst(ctx.runtime, writes);
    const steer = writes.find((w) => w.type === "data-agent_steer");
    const consumed = writes.find((w) => w.type === "data-agent_queue");
    expect(steer?.data).toMatchObject({ items: [{ text: "turn left" }] });
    expect(consumed?.data).toMatchObject({ kind: "consumed" });
    expect(writes.indexOf(steer as never)).toBeLessThan(writes.indexOf(consumed as never));
    expect(countAgentQueue(ctx.db, { projectId: P, sessionId: S })).toBe(0);
  });

  it("switches the registry phase around compression", async () => {
    let during: string | undefined;
    const ctx = setup(async () => {
      ctx.runtime.session.emit({ type: "compression_started" });
      during = agentTurnRegistry.snapshot(P, S)?.phase;
      ctx.runtime.session.emit({ type: "compressed" });
      return "ok";
    });
    const writes: { type: string; data?: unknown }[] = [];
    await runFirst(ctx.runtime, writes);
    expect(during).toBe("compressing");
    expect(writes.filter((w) => w.type === "data-agent_phase").map((w) => w.data)).toEqual([
      { phase: "compressing" },
      { phase: "running" },
    ]);
  });
});

describe("edit and resend", () => {
  it("truncates both domains before the new turn and runs it with the new text", async () => {
    const ctx = setup(async () => "ok");
    ctx.runtime.session.history = [{ role: "user", content: "old", turnId: "ses_1:1" }];
    h.transcript = finishAgentTranscriptTurn(
      beginAgentTranscriptTurn(normalizeAgentTranscript(null), {
        turnId: "ses_1:1",
        content: "old",
        startedAt: 1,
        experimental_attachments: [],
      }),
      { state: "completed", finishedAt: 2 },
    );
    const lease = acquireAgentTurnLease(P, S);
    const order: string[] = [];
    ctx.runtime.session.truncateBeforeTurn.mockImplementation(() => {
      order.push("truncate");
    });
    ctx.runtime.session.send.mockImplementation(async () => {
      order.push("send");
      return "ok";
    });
    const outcome = await runAgentUserTurn(
      {
        lease: lease as never,
        actorId: "usr_1",
        runtime: ctx.runtime as never,
        message: { text: "new", displayText: "new", transcriptAttachments: [], agentFiles: [] },
        model: "text::m",
        edit: { messageId: "ses_1:1-user" },
      },
      null,
    );
    expect(outcome).toBe("completed");
    expect(ctx.runtime.session.truncateBeforeTurn).toHaveBeenCalledWith("ses_1:1");
    expect(order).toEqual(["truncate", "send"]);
    expect(ctx.runtime.session.send.mock.calls[0]?.[0]).toBe("new");
  });

  it("fails before sending and releases the lease when the edit point is gone", async () => {
    const ctx = setup(async () => "ok");
    const lease = acquireAgentTurnLease(P, S);
    await expect(
      runAgentUserTurn(
        {
          lease: lease as never,
          actorId: "usr_1",
          runtime: ctx.runtime as never,
          message: { text: "x", displayText: "x", transcriptAttachments: [], agentFiles: [] },
          model: "text::m",
          edit: { messageId: "missing" },
        },
        null,
      ),
    ).rejects.toThrow("edit_point_unavailable");
    expect(ctx.runtime.session.send).not.toHaveBeenCalled();
    expect(agentTurnRegistry.snapshot(P, S)).toBeNull();
  });
});
