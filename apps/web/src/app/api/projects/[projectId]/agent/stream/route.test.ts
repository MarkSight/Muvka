/**
 * 流式轮次结算守卫：`begin` 之后、内层 try 之前的同步初始化抛错时，轮次也必须结算。
 *
 * 为什么用 mock 打通整个 POST：要复现的窗口是「audit 监听器已挂上、registry 条目已登记、
 * settled 已创建，但 persistTurn/转写初始化抛错」——只有走真实 route 的 execute 才能观察到
 * 外层 finally 是否兜底。修复前这三样都会泄漏：监听器永久挂载、registry 条目永不 finish、
 * settled 永不 resolve，同会话下一个 POST 会无限等它的 settled。
 * 被测契约：mock persistTurn（`saveAgentSession`）抛错 → 流终止、监听器全部退订、registry
 * 条目被 finish；随后同会话的正常 POST 不挂起并跑完整轮。
 */
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  type FakeSession = {
    sessionId: string;
    listeners: Set<(event: unknown) => void>;
    send: ReturnType<typeof vi.fn>;
  };
  const state: {
    saveAgentSessionError: Error | null;
    session: FakeSession | null;
    recallFailure: { code: string; retryable: boolean } | null;
  } = {
    saveAgentSessionError: null,
    session: null,
    recallFailure: null,
  };
  return { state };
});

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: {}, taskCenter: {} }),
}));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) => ({ id: projectId, userId: "authenticated-owner" }),
}));

vi.mock("@/lib/server/agent", () => ({
  AgentSessionNotFoundError: class AgentSessionNotFoundError extends Error {
    constructor() {
      super("agent session not found");
      this.name = "AgentSessionNotFoundError";
    }
  },
  getAgentSession: () => {
    if (!h.state.session) throw new Error("test session not prepared");
    return { session: h.state.session, idle: { touch: () => {} } };
  },
  saveAgentSession: () => {
    if (h.state.saveAgentSessionError) throw h.state.saveAgentSessionError;
  },
  loadAgentTranscript: () => ({
    version: 1,
    messages: [],
    pendingUserQuestion: null,
    turn: null,
    revision: 0,
    roundHasAssistantDelta: false,
  }),
  saveAgentTranscript: () => {},
  recordAgentApprovalDecision: () => {},
  ensureEpisodeSkeleton: () => ({}),
  resolveEpisodeId: () => "ep_1",
}));

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "authenticated-owner" }));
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
    sessionId: "ses_cross_entry",
    toolCallId: "audit-call",
    turnId: "audit-turn",
  }),
  consumeApproval: () => {},
}));

vi.mock("@/lib/server/llm", () => ({
  defaultTextModelName: () => "builtin-text",
  buildRecordingLlmClient: () => ({}),
  resolveTextModelCandidate: () => null,
}));

vi.mock("@/lib/server/providerConfigResolution", () => ({
  enabledProviderConfigsForOwner: () => [],
  resolveOwnerIdForProject: () => null,
}));

vi.mock("@/lib/server/providerDefinitions", () => ({
  visibleProviderDefinitions: () => [],
}));

vi.mock("@/lib/server/agentReferenceInputs", () => ({
  resolveAgentMentionReferences: () => ({ text: "", files: [] }),
}));

vi.mock("@/lib/server/promptInjectionPolicy", () => ({
  buildProjectAgentTurnContext: (
    _db: unknown,
    _projectId: string,
    _surface: unknown,
    recallInput?: unknown,
  ) => {
    // 无 recall 入参的重载只返回项目上下文纯文本（召回失败降级时用）。
    if (!recallInput) return "base-context";
    if (h.state.recallFailure) {
      return { ok: false, message: "recall failed", ...h.state.recallFailure };
    }
    return RECALL_OK;
  },
}));

const RECALL_OK = vi.hoisted(() => ({
  ok: true,
  value: {
    text: "recall-context",
    recall: {
      tokenBudget: 1000,
      estimatedTokens: 10,
      truncatedCount: 0,
      unavailableCount: 0,
      counts: {},
      archiveState: null,
      entries: [],
    },
  },
}));

vi.mock("@/lib/server/audit/auditOwner", () => ({
  auditOwner: {
    openTrace: () => ({ id: "trace_test" }),
    closeTrace: () => {},
    runInTrace: (_trace: unknown, fn: () => unknown) => fn(),
  },
}));

vi.mock("@/lib/server/audit/auditTurn", () => ({
  createAuditTurnListener: () => ({
    listener: () => {},
    finalizeStreamedText: () => {},
  }),
}));

vi.mock("@/lib/server/agentStreamWriter", () => ({
  createAgentStreamWriterState: () => ({ totals: {}, sawAssistantDelta: false }),
  writeAgentStreamEvent: () => {},
  writeAgentTurnFinish: () => {},
  agentUsageAnnotation: () => ({}),
  truncateAgentResult: (result: unknown) => result,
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

vi.mock("@/lib/server/skills", () => ({
  listSkills: () => [],
}));

import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { POST as approvalPOST } from "../approvals/[requestId]/route";
import { POST as synchronousPOST } from "../route";
import { POST } from "./route";

function makeSession(sessionId: string) {
  const listeners = new Set<(event: unknown) => void>();
  const session = {
    sessionId,
    visibleHistory: () => [] as unknown[],
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send: vi.fn(
      async (_text: string, _options?: { signal?: AbortSignal; authenticatedActorId?: string }) =>
        "",
    ),
    executeApprovedTool: vi.fn(async (): Promise<unknown> => ({})),
    clearPendingApproval: vi.fn(),
    // FakeSession 契约要求携带引用：断言用它与 subscribe 的注销副作用对账。
    listeners,
  };
  return { session, listeners };
}

function postRequest(projectId: string, sessionId: string) {
  return new Request(`http://localhost/api/projects/${projectId}/agent/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", parts: [{ type: "text", text: "hello" }] }],
      model: "prov::text",
      sessionId,
    }),
  });
}

function requestContext(projectId: string) {
  return { params: Promise.resolve({ projectId }) };
}

/** 轮次若不能在短时间内 settle 就判失败：修复前「下一个 POST」会在这里无限挂起。 */
async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: did not settle in time`)), 2000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("agent stream turn settlement", () => {
  it("regression: 批准执行被版本检查拒绝后不再调用模型或工具（2026-09-30）", async () => {
    const { session } = makeSession("ses_cross_entry");
    h.state.session = session;
    h.state.saveAgentSessionError = null;
    session.executeApprovedTool.mockResolvedValue({ error: "approval_replay" });
    const rejected = await approvalPOST(
      new Request("http://localhost/api/projects/prj_replay/agent/approvals/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
      { params: Promise.resolve({ projectId: "prj_replay", requestId: "request" }) },
    );
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      status: "failed",
      result: { error: "approval_replay" },
    });
    expect(session.send).not.toHaveBeenCalled();
    expect(session.clearPendingApproval).toHaveBeenCalledWith("audit-call", "audit-turn");
    expect(agentTurnRegistry.snapshot("prj_replay", "ses_cross_entry")).toBeNull();
    h.state.session = null;
  });

  it("POST 与流式共用租约：同步忙时返回409，流式取消同步并等待其结算", async () => {
    const { session, listeners } = makeSession("ses_cross_entry");
    h.state.session = session;
    h.state.saveAgentSessionError = null;
    let entered!: () => void;
    let failFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    session.send.mockImplementation(async (_text, options) => {
      if (!options?.signal) throw new Error("missing turn signal");
      const signal = options.signal;
      calls++;
      if (calls === 1) {
        entered();
        await new Promise<void>((_resolve, reject) => {
          failFirst = () => reject(new Error("cancelled fixture"));
          signal.addEventListener(
            "abort",
            () => {
              // 刻意不立刻结算：替代流必须等已失败轮的回滚/持久化收口。
              expect(calls).toBe(1);
            },
            { once: true },
          );
        });
      }
      return "second completed";
    });
    const makePost = () =>
      new Request("http://localhost/api/projects/prj_cross/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "sync" }),
      });
    const first = synchronousPOST(makePost(), requestContext("prj_cross"));
    await firstEntered;
    const busyApproval = await approvalPOST(
      new Request("http://localhost/api/projects/prj_cross/agent/approvals/audit-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved" }),
      }),
      { params: Promise.resolve({ projectId: "prj_cross", requestId: "audit-request" }) },
    );
    expect(busyApproval.status).toBe(409);
    expect(session.executeApprovedTool).not.toHaveBeenCalled();
    const busy = await synchronousPOST(makePost(), requestContext("prj_cross"));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: "agent_turn_busy" });
    expect(session.send.mock.calls[0]?.[1]).toMatchObject({
      authenticatedActorId: "authenticated-owner",
    });
    const stream = await POST(
      postRequest("prj_cross", "ses_cross_entry"),
      requestContext("prj_cross"),
    );
    const completion = stream.text();
    await Promise.resolve();
    expect(session.send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(calls).toBe(1);
    failFirst();
    expect((await first).status).toBe(500);
    await withTimeout(completion, "stream replaces synchronous POST");
    expect(calls).toBe(2);
    expect(agentTurnRegistry.snapshot("prj_cross", "ses_cross_entry")).toBeNull();
    expect(listeners.size).toBe(0);
    h.state.session = null;
  });

  it("settles the registry turn and unsubscribes listeners when persistTurn throws before the inner try", async () => {
    const { session, listeners } = makeSession("ses_crash");
    h.state.session = session;
    h.state.saveAgentSessionError = new Error("db down");

    const response = await POST(
      postRequest("prj_settle", "ses_crash"),
      requestContext("prj_settle"),
    );
    expect(response.status).toBe(200);
    // 流要终止（execute 抛错走 onError），不能把消费端挂住。
    await withTimeout(response.text(), "crashed turn stream");

    // registry 条目被 finish（即 settled 已随外层 finally release）。
    expect(agentTurnRegistry.snapshot("prj_settle", "ses_crash")).toBeNull();
    // 异常发生在内层 try 之前：这一轮确实没跑到 session.send。
    expect(session.send).not.toHaveBeenCalled();
    // audit 监听器不永久挂载：会话上没有残留订阅者。
    expect(listeners.size).toBe(0);

    h.state.saveAgentSessionError = null;
    h.state.session = null;
  });

  it("lets the next POST on the same session proceed instead of awaiting a never-settled turn", async () => {
    const crashed = makeSession("ses_reuse");
    h.state.session = crashed.session;
    h.state.saveAgentSessionError = new Error("db down");
    const first = await POST(postRequest("prj_settle", "ses_reuse"), requestContext("prj_settle"));
    await withTimeout(first.text(), "first stream");
    expect(agentTurnRegistry.snapshot("prj_settle", "ses_reuse")).toBeNull();

    // 修复前：被崩溃轮次留下的 settled 永不 resolve，这里的 POST 会无限等它。
    const healthy = makeSession("ses_reuse");
    h.state.session = healthy.session;
    h.state.saveAgentSessionError = null;
    const second = await POST(postRequest("prj_settle", "ses_reuse"), requestContext("prj_settle"));
    const body = await withTimeout(second.text(), "second stream");
    expect(body).toContain('"type":"start"');
    expect(healthy.session.send).toHaveBeenCalledTimes(1);
    expect(agentTurnRegistry.snapshot("prj_settle", "ses_reuse")).toBeNull();
    expect(healthy.listeners.size).toBe(0);

    h.state.session = null;
  });

  it("continues the turn without recall when a fresh session has no row yet (not_found)", async () => {
    const { session } = makeSession("ses_fresh");
    h.state.session = session;
    h.state.recallFailure = { code: "not_found", retryable: false };

    const response = await POST(
      postRequest("prj_recall", "ses_fresh"),
      requestContext("prj_recall"),
    );
    const body = await withTimeout(response.text(), "recall not_found stream");

    // 仍产生助手回复：模型被调用，且带的是不含召回的项目上下文。
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.send.mock.calls[0]?.[1]).toMatchObject({ context: "base-context" });
    // 失败说明对客户端可见，并标明这一轮是降级继续。
    expect(body).toContain('"status":"failed"');
    expect(body).toContain('"code":"not_found"');
    expect(body).toContain('"degraded":true');
    expect(agentTurnRegistry.snapshot("prj_recall", "ses_fresh")).toBeNull();

    h.state.recallFailure = null;
    h.state.session = null;
  });

  it("surfaces a real error part and stops when recall fails fatally", async () => {
    const { session } = makeSession("ses_fatal");
    h.state.session = session;
    h.state.recallFailure = { code: "invalid_relation", retryable: false };

    const response = await POST(
      postRequest("prj_recall", "ses_fatal"),
      requestContext("prj_recall"),
    );
    const body = await withTimeout(response.text(), "recall fatal stream");

    expect(session.send).not.toHaveBeenCalled();
    expect(body).toContain('"type":"error"');
    expect(body).toContain("invalid_relation");
    expect(agentTurnRegistry.snapshot("prj_recall", "ses_fatal")).toBeNull();

    h.state.recallFailure = null;
    h.state.session = null;
  });
});
