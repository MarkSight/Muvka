/**
 * 非流式对话、审批续跑与会话删除三条路由的租约与队列语义（D-1003 / D-1004 / D-1005 / D-1011）。
 *
 * 为什么用真实内存库 + 假会话：队列行、会话行、软删与「清队列先于回收缓存」的顺序都要在库里观察；
 * 模型与工具在假会话里，provider 不会被调用。续跑回合走真实的 `agentTurnRunner`，其余重模块与
 * `stream/route.test.ts` 一样用桩。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  agentQueuedInputs,
  agentSessions,
  createDb,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const base = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/W18";
  return {
    base,
    db: null as unknown,
    session: null as unknown,
    transcripts: new Map<string, unknown>(),
    evict: [] as string[],
    onEvict: null as null | (() => void),
  };
});

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: h.db, taskCenter: {} }),
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) => ({ id: projectId, userId: "owner" }),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "owner" }));
vi.mock("@/lib/server/agent", () => ({
  AgentSessionNotFoundError: class AgentSessionNotFoundError extends Error {},
  getAgentSession: () => ({ session: h.session, idle: { touch: () => {} } }),
  saveAgentSession: () => {},
  loadAgentTranscript: (_projectId: string, sessionId: string) =>
    h.transcripts.get(sessionId) ?? {
      version: 1,
      messages: [],
      pendingUserQuestion: null,
      turn: null,
      revision: 0,
      roundHasAssistantDelta: false,
    },
  saveAgentTranscript: (_projectId: string, sessionId: string, snapshot: unknown) => {
    h.transcripts.set(sessionId, snapshot);
  },
  recordAgentApprovalDecision: () => {},
  evictAgentSessionRuntime: (_projectId: string, sessionId: string) => {
    h.evict.push(sessionId);
    h.onEvict?.();
  },
  ensureEpisodeSkeleton: () => ({}),
  resolveEpisodeId: () => "ep_1",
}));
vi.mock("@/lib/server/approvalHost", () => ({
  ApprovalDecisionError: class extends Error {
    constructor(
      readonly code: string,
      readonly status: number,
    ) {
      super(code);
    }
  },
  decideApproval: (_db: unknown, requestId: string, projectId: string) => ({
    requestId,
    projectId,
    sessionId: "ses_a",
    toolCallId: "call-1",
    turnId: "ses_a:1000",
  }),
  consumeApproval: () => {},
}));
vi.mock("@/lib/server/llm", () => ({
  defaultTextModelName: () => "builtin-text",
  buildRecordingLlmClient: () => ({}),
  resolveTextModelCandidate: () => null,
}));
vi.mock("@/lib/server/providerReferences", () => ({ resolveProviderFileReference: vi.fn() }));
vi.mock("@/lib/server/providerConfigResolution", () => ({
  enabledProviderConfigsForOwner: () => [],
  resolveOwnerIdForProject: () => null,
}));
vi.mock("@/lib/server/providerDefinitions", () => ({ visibleProviderDefinitions: () => [] }));
vi.mock("@/lib/server/agentReferenceInputs", () => ({
  resolveAgentMentionReferences: () => ({ text: "", files: [] }),
}));
vi.mock("@/lib/server/promptInjectionPolicy", () => ({
  buildProjectAgentTurnContext: (
    _db: unknown,
    _projectId: string,
    _surface: unknown,
    recallInput?: unknown,
  ) =>
    recallInput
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
    openTrace: () => ({ id: "trace" }),
    closeTrace: () => {},
    runInTrace: (_trace: unknown, fn: () => unknown) => fn(),
  },
}));
vi.mock("@/lib/server/audit/auditTurn", () => ({
  createAuditTurnListener: () => ({ listener: () => {}, finalizeStreamedText: () => {} }),
}));
vi.mock("@/lib/server/agentDocStream", () => ({
  createAgentDocStreamBridge: () => ({
    startSkill: () => {},
    feed: () => {},
    feedToolCall: () => {},
    settleToolResult: () => {},
    finishAll: () => {},
    failAll: () => {},
  }),
}));
vi.mock("@/lib/server/agentStoryboardStream", () => ({
  createAgentStoryboardStreamBridge: () => ({
    feedToolCall: () => {},
    settleToolResult: () => {},
    failAll: () => {},
  }),
}));
vi.mock("@/lib/server/agentDecisionExtraction", () => ({
  extractDecisionCandidatesFromPersistedTurn: async () => ({ ok: true }),
}));
vi.mock("@/lib/server/skills", () => ({ listSkills: () => [] }));

import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { enqueueAgentInput } from "@/lib/server/dataObjects/agentQueueCommands";
import { POST as approvalPOST } from "./approvals/[requestId]/route";
import { DELETE as deleteConversation } from "./conversations/[sessionId]/route";
import { GET as listConversations } from "./conversations/route";
import { GET as historyGET, POST as syncPOST } from "./route";

const migrations = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);
const dataRoot = (() => {
  mkdirSync(h.base, { recursive: true });
  return mkdtempSync(join(h.base, "route-"));
})();
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataRoot;
afterAll(() => {
  if (previousDataDir === undefined) process.env.MUVKA_DATA_DIR = undefined;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

type Listener = (event: unknown) => void;

function makeSession(history: unknown[] = []) {
  const listeners = new Set<Listener>();
  const session = {
    sessionId: "ses_a",
    projectId: "p1",
    history,
    visibleHistory: () => [] as unknown[],
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: vi.fn(async (_text: string, _options?: Record<string, unknown>) => "reply"),
    executeApprovedTool: vi.fn(async (): Promise<unknown> => ({})),
    clearPendingApproval: vi.fn(),
  };
  return { session, listeners };
}

function seed(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "owner", name: "O", passwordHash: "x", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p1", userId: "owner", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(agentSessions)
    .values({
      id: "ses_a",
      projectId: "p1",
      systemPrompt: "",
      messages: [],
      chunks: [],
      model: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const ctx = { params: Promise.resolve({ projectId: "p1" }) };

function post(body: unknown) {
  return new Request("http://localhost/api/projects/p1/agent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function approve() {
  // 决策已落库（finish:false）后，被批准的那一轮回到 running
  h.transcripts.set("ses_a", {
    version: 1,
    messages: [{ id: "ses_a:1000-user", role: "user", content: "q" }],
    pendingUserQuestion: null,
    turn: { id: "ses_a:1000", state: "running", startedAt: 1000 },
    revision: 1,
    roundHasAssistantDelta: false,
  });
  return approvalPOST(
    new Request("http://localhost/api/projects/p1/agent/approvals/r1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approved" }),
    }),
    { params: Promise.resolve({ projectId: "p1", requestId: "r1" }) },
  );
}

function queue(db: MuvkaDb, text: string) {
  const result = enqueueAgentInput(db, {
    projectId: "p1",
    sessionId: "ses_a",
    actorId: "owner",
    text,
    model: "prov::text",
  });
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

async function until(check: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timeout: ${label}`);
}

beforeEach(() => {
  h.db = seed();
  h.transcripts.clear();
  h.evict = [];
  h.onEvict = null;
});

afterEach(() => {
  // 红灯时租约会泄漏到后续用例：统一在这里收掉
  const leaked = agentTurnRegistry.attach("p1", "ses_a");
  if (leaked) agentTurnRegistry.finish("p1", "ses_a", leaked.controller);
  (h.db as MuvkaDb).$client.close();
});

describe("非流式 POST 经租约准入并接队列收尾", () => {
  it("已有活动轮次时返回 409 且不 abort 旧轮次", async () => {
    const { session } = makeSession();
    h.session = session;
    const lease = agentTurnRegistry.acquire("p1", "ses_a");
    if (!lease) throw new Error("lease");
    const response = await syncPOST(post({ message: "hi" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "agent_turn_busy" });
    expect(lease.controller.signal.aborted).toBe(false);
    lease.release();
  });

  it("回合 completed 后自动续跑排队：排队按序拼成一条消息，模型取最后一条", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async () => {
      queue(db, "补充一");
      queue(db, "补充二");
      return "reply";
    });
    const response = await syncPOST(post({ message: "first" }), ctx);
    expect(response.status).toBe(200);
    await until(() => session.send.mock.calls.length === 2, "queued turn started");
    expect(session.send.mock.calls[1]?.[0]).toBe("补充一\n\n补充二");
    expect(session.send.mock.calls[1]?.[1]).toMatchObject({
      authenticatedActorId: "owner",
      model: "prov::text",
    });
    await until(() => agentTurnRegistry.snapshot("p1", "ses_a") === null, "queued turn finished");
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(0);
  });

  it("失败不续跑，排队原样保留，租约释放", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async () => {
      queue(db, "留着");
      throw new Error("model exploded");
    });
    const response = await syncPOST(post({ message: "first" }), ctx);
    expect(response.status).toBe(500);
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(1);
    expect(agentTurnRegistry.snapshot("p1", "ses_a")).toBeNull();
  });

  it("用户取消：排队原话写成 not_sent 进 transcript，队列清空，不续跑", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async (_text, options) => {
      queue(db, "没送达");
      agentTurnRegistry.cancel("p1", "ses_a");
      const signal = options?.signal as AbortSignal;
      throw signal.reason;
    });
    await syncPOST(post({ message: "first" }), ctx);
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(0);
    const saved = h.transcripts.get("ses_a") as { messages: Array<Record<string, unknown>> };
    expect(saved.messages).toEqual([
      expect.objectContaining({ role: "user", origin: "not_sent", content: "没送达" }),
    ]);
  });
});

describe("历史接口", () => {
  it("activeTurn 带 phase，压缩阶段可见", async () => {
    const { session } = makeSession();
    h.session = session;
    const lease = agentTurnRegistry.acquire("p1", "ses_a");
    if (!lease) throw new Error("lease");
    const read = async () =>
      (await (
        await historyGET(new Request("http://localhost/api/projects/p1/agent?sessionId=ses_a"), ctx)
      ).json()) as { activeTurn: { phase: string; startedAt: number } | null };
    expect((await read()).activeTurn).toMatchObject({ phase: "running" });
    agentTurnRegistry.setPhase("p1", "ses_a", lease.controller, "compressing");
    expect((await read()).activeTurn).toMatchObject({ phase: "compressing" });
    lease.release();
    expect((await read()).activeTurn).toBeNull();
  });

  it("活动轮次期间过滤本轮助手消息与本轮引导，交给重连流回放；每条消息带 actions", async () => {
    const turnId = "ses_a:1000";
    const { session } = makeSession([
      { role: "system", content: "SYS" },
      { role: "user", content: "q", turnId },
    ]);
    h.session = session;
    h.transcripts.set("ses_a", {
      version: 1,
      messages: [
        { id: "ses_a:900-user", role: "user", content: "old" },
        { id: "ses_a:900-assistant", role: "assistant", content: "old reply" },
        { id: `${turnId}-user`, role: "user", content: "q" },
        { id: `${turnId}-user-2`, role: "user", origin: "steer", content: "steer" },
        { id: `${turnId}-assistant`, role: "assistant", content: "partial" },
      ],
      pendingUserQuestion: null,
      turn: { id: turnId, state: "running", startedAt: 1000 },
      revision: 3,
      roundHasAssistantDelta: false,
    });
    const lease = agentTurnRegistry.acquire("p1", "ses_a");
    if (!lease) throw new Error("lease");
    const body = (await (
      await historyGET(new Request("http://localhost/api/projects/p1/agent?sessionId=ses_a"), ctx)
    ).json()) as { messages: Array<{ id: string; actions?: Record<string, unknown> }> };
    lease.release();
    expect(body.messages.map((message) => message.id)).toEqual([
      "ses_a:900-user",
      "ses_a:900-assistant",
      `${turnId}-user`,
    ]);
    const byId = new Map(body.messages.map((message) => [message.id, message]));
    expect(byId.get(`${turnId}-user`)?.actions).toEqual({ edit: true });
    expect(byId.get("ses_a:900-assistant")?.actions).toHaveProperty("branch");
  });
});

describe("审批续跑经租约准入并接队列收尾", () => {
  it("完成后响应带 next 并开续跑，续跑回合拿到拼好的排队消息", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async () => {
      queue(db, "之后再说");
      return "continued";
    });
    const response = await approve();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; next?: { turnId: string } };
    expect(body.status).toBe("approved");
    expect(body.next?.turnId).toMatch(/^ses_a:/);
    await until(() => session.send.mock.calls.length === 2, "queued turn after approval");
    expect(session.send.mock.calls[1]?.[0]).toBe("之后再说");
  });

  it("续跑回合把 takeSteering 传给 session.send，并把事件记进轮次缓冲供重连回放", async () => {
    const { session, listeners } = makeSession();
    h.session = session;
    let recorded = 0;
    session.send.mockImplementationOnce(async () => {
      for (const listener of listeners) {
        listener({ type: "assistant_delta", text: "x" });
      }
      recorded = agentTurnRegistry.snapshot("p1", "ses_a")?.events.length ?? 0;
      return "continued";
    });
    await approve();
    expect(typeof session.send.mock.calls[0]?.[1]?.takeSteering).toBe("function");
    expect(recorded).toBeGreaterThan(0);
  });

  it("续跑被用户取消：记 cancelled，排队写 not_sent，不续跑", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async (_text, options) => {
      queue(db, "取消时排队");
      agentTurnRegistry.cancel("p1", "ses_a");
      throw (options?.signal as AbortSignal).reason;
    });
    const response = await approve();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "cancelled" });
    const saved = h.transcripts.get("ses_a") as {
      turn: { state: string } | null;
      messages: Array<Record<string, unknown>>;
    };
    expect(saved.turn?.state).toBe("cancelled");
    expect(saved.messages).toContainEqual(
      expect.objectContaining({ origin: "not_sent", content: "取消时排队" }),
    );
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(0);
    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("续跑出错仍记 failed 并抛出，排队保留", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    session.send.mockImplementationOnce(async () => {
      queue(db, "留着");
      throw new Error("boom");
    });
    await expect(approve()).rejects.toThrow("boom");
    const saved = h.transcripts.get("ses_a") as { turn: { state: string } | null };
    expect(saved.turn?.state).toBe("failed");
    expect(db.select().from(agentQueuedInputs).all()).toHaveLength(1);
    expect(agentTurnRegistry.snapshot("p1", "ses_a")).toBeNull();
  });
});

describe("会话列表与删除", () => {
  it("列表项合并 active：有活动轮次的会话为 true", async () => {
    const { session } = makeSession();
    h.session = session;
    const read = async () =>
      (await (
        await listConversations(
          new Request("http://localhost/api/projects/p1/agent/conversations"),
          ctx,
        )
      ).json()) as { conversations: Array<{ id: string; active: boolean }> };
    expect((await read()).conversations).toEqual([
      expect.objectContaining({ id: "ses_a", active: false }),
    ]);
    const lease = agentTurnRegistry.acquire("p1", "ses_a");
    expect((await read()).conversations[0]?.active).toBe(true);
    lease?.release();
  });

  it("删除顺序：取消 → 软删 → 清队列 → 回收缓存", async () => {
    const { session } = makeSession();
    h.session = session;
    const db = h.db as MuvkaDb;
    queue(db, "待清");
    const order: string[] = [];
    const lease = agentTurnRegistry.acquire("p1", "ses_a");
    if (!lease) throw new Error("lease");
    lease.controller.signal.addEventListener("abort", () => {
      order.push("cancel");
      // 取消发出时库里什么都还没动
      order.push(
        db.select().from(agentSessions).where(eq(agentSessions.id, "ses_a")).get()?.deletedAt === 0
          ? "row-intact"
          : "row-already-deleted",
      );
      setTimeout(() => lease.release(), 0);
    });
    h.onEvict = () => {
      const row = db.select().from(agentSessions).where(eq(agentSessions.id, "ses_a")).get();
      order.push(row && row.deletedAt > 0 ? "soft-deleted" : "not-deleted");
      order.push(
        db.select().from(agentQueuedInputs).all().length === 0 ? "queue-cleared" : "queue-left",
      );
    };
    const response = await deleteConversation(
      new Request("http://localhost/api/projects/p1/agent/conversations/ses_a", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ projectId: "p1", sessionId: "ses_a" }) },
    );
    expect(response.status).toBe(200);
    expect(order).toEqual(["cancel", "row-intact", "soft-deleted", "queue-cleared"]);
    expect(h.evict).toEqual(["ses_a"]);
  });

  it("会话不存在返回 404，不回收缓存", async () => {
    const response = await deleteConversation(
      new Request("http://localhost/api/projects/p1/agent/conversations/ses_x", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ projectId: "p1", sessionId: "ses_x" }) },
    );
    expect(response.status).toBe(404);
    expect(h.evict).toEqual([]);
  });
});
