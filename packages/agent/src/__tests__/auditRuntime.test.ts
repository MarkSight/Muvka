import { MockLanguageModelV4 } from "ai/test";
/** 审计 D008–D011：真实会话/注册表 owner，模型和状态仅用内存 fixture。
 * 事故与验收：docs/fixlog/2026-09-30-audit-agent-chain.md。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AiSdkClient, normalizeTextProtocolToolCalls } from "../aiSdkClient.js";
import { normalizeSdkErrorCode } from "../aiSdkClient.js";
import { AgentSession, type SessionOptions } from "../session.js";
import type { Skill } from "../skills.js";
import { FrozenPrompt } from "../systemPrompt.js";
import { runToolLoop } from "../toolLoop.js";
import { ToolRegistry, createToolApprovalCredential } from "../toolRegistry.js";
import { buildAgentToolRegistry } from "../toolRegistry.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmResponse,
  ProjectStateAccess,
  ToolApprovalContext,
} from "../types.js";

const response = (text: string, toolCalls: LlmResponse["toolCalls"] = []): LlmResponse => ({
  text,
  toolCalls,
  usage: { promptTokens: 1, completionTokens: 1 },
});
const fakeState = (): ProjectStateAccess => ({
  read: async () => ({}),
  write: async () => ({}),
  searchMemory: async () => [],
  createTask: async () => ({}),
  cancelTask: async () => ({}),
  cancelAllTasks: async () => ({}),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function makeSession(
  call: (input: LlmCallInput) => Promise<LlmResponse>,
  tools = new ToolRegistry(),
  skills: Skill[] = [],
  state?: ProjectStateAccess,
  options: Partial<SessionOptions> = {},
) {
  return new AgentSession({
    sessionId: "audit-session",
    projectId: "audit-project",
    tools,
    prompt: new FrozenPrompt({ rolePrompt: "Audit", basePrompt: "Audit", skillsIndex: [] }),
    skills: {
      index: () => skills,
      find: (name) => skills.find((skill) => skill.name === name),
      all: () => skills,
    },
    state: state ?? fakeState(),
    llm: { call },
    ...options,
  });
}

describe("audit session admission", () => {
  it("regression: 并发send不能截掉成功历史，失败后允许下一轮（2026-09-30）", async () => {
    const entered = deferred<void>();
    const held = deferred<LlmResponse>();
    let calls = 0;
    const session = makeSession(async () => {
      calls++;
      if (calls === 1) {
        entered.resolve();
        return held.promise;
      }
      return response("B成功");
    });
    const first = session.send("A").catch((error: Error) => error);
    await entered.promise;
    await expect(session.send("B")).rejects.toThrow("agent_turn_busy");
    expect(calls).toBe(1);
    held.reject(new Error("fixture failure"));
    expect(await first).toMatchObject({ message: "fixture failure" });
    expect(await session.send("B")).toBe("B成功");
    expect(session.visibleHistory().map((message) => message.content)).toEqual(["A", "B", "B成功"]);
  });
  it("已开始工具忽略取消正常返回后，实际主循环不再执行后续写入", async () => {
    const entered = deferred<void>();
    const held = deferred<unknown>();
    let writes = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "slow",
      description: "slow",
      parameters: z.object({}),
      execute: async () => {
        entered.resolve();
        return held.promise;
      },
    });
    tools.register({
      name: "write",
      description: "write",
      parameters: z.object({}),
      execute: async () => {
        writes++;
        return {};
      },
    });
    const session = makeSession(
      async () =>
        response("", [
          { id: "slow", name: "slow", arguments: {} },
          { id: "write", name: "write", arguments: {} },
        ]),
      tools,
    );
    const controller = new AbortController();
    const turn = session.send("run", { signal: controller.signal }).catch((error: Error) => error);
    await entered.promise;
    controller.abort();
    held.resolve({ ok: true });
    expect(await turn).toMatchObject({ name: "AbortError" });
    expect(writes).toBe(0);
  });
});

async function sdkAccepts(history: readonly AgentMessage[]) {
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: "accepted" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    },
  });
  return new AiSdkClient(() => model).call({
    system: "audit",
    messages: [...history, { role: "user", content: "continue" }],
    tools: [],
  });
}

describe("audit pause pairing and approval recovery", () => {
  it.each(["question", "approval"])(
    "regression: %s首项暂停历史可恢复且余项零副作用（2026-09-30）",
    async (variant) => {
      let tail = 0;
      const tools = buildAgentToolRegistry();
      tools.register({
        name: "tail_write",
        description: "write",
        parameters: z.object({}),
        execute: async () => {
          tail++;
          return {};
        },
      });
      tools.register({
        name: "tail_read",
        description: "read",
        parameters: z.object({}),
        execute: async () => {
          tail++;
          return {};
        },
      });
      tools.register({
        name: "guarded",
        description: "guarded",
        parameters: z.object({}),
        approval: { required: true, policyVersion: "audit" },
        execute: async () => ({}),
      });
      const first =
        variant === "question"
          ? {
              id: "first",
              name: "request_user_feedback",
              arguments: { question: "Choose", choices: [] },
            }
          : { id: "first", name: "guarded", arguments: {} };
      const session = makeSession(
        async () =>
          response("", [
            first,
            { id: "tail-read", name: "tail_read", arguments: {} },
            { id: "tail-write", name: "tail_write", arguments: {} },
          ]),
        tools,
        [],
        undefined,
        {
          approval: {
            hmacSecret: "audit",
            request: async (input) => ({ ...input, requestId: "request", status: "requested" }),
          },
        },
      );
      await session.send("pause", { turnId: "audit-turn" });
      expect(tail).toBe(0);
      expect(
        session.history.find((message) => message.toolCalls)?.toolCalls?.map((call) => call.id),
      ).toEqual(["first"]);
      expect((await sdkAccepts(session.history)).text).toBe("accepted");
    },
  );
  it("regression: 旧暂停快照不因MissingToolResults阻断（2026-09-30）", async () => {
    expect(
      (
        await sdkAccepts([
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "first", name: "ask", arguments: {} },
              { id: "deferred", name: "write", arguments: {} },
            ],
          },
          {
            role: "tool",
            toolCallId: "first",
            toolName: "ask",
            content: '{"pendingUserQuestion":{}}',
          },
        ])
      ).text,
    ).toBe("accepted");
  });
  it("regression: 批准恢复政策收紧不扩权，合法批准不重复写入（2026-09-30）", async () => {
    const secret = "audit-secret";
    let request: Parameters<NonNullable<ToolApprovalContext["request"]>>[0] | undefined;
    let writes = 0;
    let calls = 0;
    const actors: Array<string | undefined> = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "write",
      description: "write",
      parameters: z.object({}),
      approval: { required: true, policyVersion: "audit" },
      execute: async (_args, ctx) => {
        writes++;
        actors.push(ctx.authenticatedActorId);
        return {};
      },
    });
    tools.register({
      name: "read",
      description: "read",
      parameters: z.object({}),
      execute: async () => ({}),
    });
    const skill: Skill = {
      name: "approval-skill",
      description: "write",
      execution: "inject",
      instructions: "write",
      allowedTools: ["write"],
      requiredTools: ["write"],
      completion: "tool_commit",
      enabled: true,
      version: 1,
    };
    const approval: ToolApprovalContext = {
      hmacSecret: secret,
      request: async (input) => {
        request = input;
        return { ...input, requestId: "request", status: "requested" };
      },
    };
    const call = async () => {
      calls++;
      return response("", [{ id: "write-call", name: "write", arguments: {} }]);
    };
    const session = makeSession(call, tools, [skill], undefined, { approval });
    await session.send("/approval-skill write", {
      turnId: "audit-turn",
      authenticatedActorId: "trusted-user",
    });
    if (!request) throw new Error("missing approval");
    const { toolArgs: _args, ...binding } = request;
    const credential = createToolApprovalCredential(
      { ...binding, requestId: "request", status: "approved", expiresAt: Date.now() + 60_000 },
      secret,
    );
    const snapshot = JSON.parse(JSON.stringify(session.serialize()));
    const forbidden = makeSession(
      call,
      tools,
      [{ ...skill, allowedTools: ["read"], requiredTools: [] }],
      undefined,
      { approval },
    );
    forbidden.restoreReplacingSystemPrompt(snapshot.messages, snapshot.chunks);
    expect(
      await forbidden.executeApprovedTool(
        "write-call",
        "audit-turn",
        credential,
        "verified-current-user",
      ),
    ).toMatchObject({ error: { code: "forbidden_tool" } });
    expect(writes).toBe(0);
    const restored = makeSession(call, tools, [skill], undefined, { approval });
    restored.restoreReplacingSystemPrompt(snapshot.messages, snapshot.chunks);
    expect(
      await restored.executeApprovedTool(
        "write-call",
        "audit-turn",
        credential,
        "verified-current-user",
      ),
    ).not.toHaveProperty("error");
    expect(actors).toEqual(["verified-current-user"]);
    expect(await restored.send("", { resumeAfterApproval: true, turnId: "audit-turn" })).toBe(
      "已完成并保存。",
    );
    expect(calls).toBe(1);
    expect(writes).toBe(1);
    expect((await sdkAccepts(restored.history)).text).toBe("accepted");
    expect(
      await restored.executeApprovedTool(
        "write-call",
        "audit-turn",
        credential,
        "verified-current-user",
      ),
    ).toMatchObject({ error: { code: "approval_request_missing" } });
    expect(writes).toBe(1);
  });
});

describe("audit effective tool policy", () => {
  const skill: Skill = {
    name: "read-only",
    description: "read",
    execution: "inject",
    instructions: "Read only",
    allowedTools: ["read_project_state"],
    enabled: true,
    version: 1,
  };
  it("regression: DSML隐藏写工具返回forbidden且零副作用（2026-09-30）", async () => {
    let writes = 0;
    let calls = 0;
    const tools = buildAgentToolRegistry();
    const parsed = normalizeTextProtocolToolCalls(
      '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="write_project_state">{"kind":"story_bible","data":{},"action":"upsert"}</｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>',
      [],
    );
    expect(parsed.toolCalls).toHaveLength(1);
    const session = makeSession(
      async () => (++calls === 1 ? response(parsed.text, parsed.toolCalls) : response("finished")),
      tools,
      [skill],
      {
        ...fakeState(),
        write: async () => {
          writes++;
          return {};
        },
      },
    );
    await session.send("/read-only inspect");
    expect(writes).toBe(0);
    expect(session.history.find((message) => message.role === "tool")?.content).toContain(
      "forbidden_tool",
    );
  });
  it("子循环使用同一 effective policy，合法可见调用仍执行", async () => {
    let writes = 0;
    let calls = 0;
    const tools = new ToolRegistry();
    tools.register({
      name: "write",
      description: "write",
      parameters: z.object({}),
      execute: async () => {
        writes++;
        return {};
      },
    });
    tools.register({
      name: "read",
      description: "read",
      parameters: z.object({}),
      execute: async () => ({ read: true }),
    });
    const output = await runToolLoop({
      system: "audit",
      messages: [],
      registry: tools,
      context: {
        projectId: "p",
        sessionId: "s",
        state: {} as ProjectStateAccess,
        enqueueInjection: () => {},
        runSubagent: async () => "",
      },
      policy: { allowed: ["read"] },
      maxRounds: 3,
      scope: "audit",
      call: async () =>
        ++calls === 1
          ? response("", [
              { id: "write", name: "write", arguments: {} },
              { id: "read", name: "read", arguments: {} },
            ])
          : response("done"),
    });
    expect(writes).toBe(0);
    expect(output.messages.find((message) => message.toolCallId === "write")?.content).toContain(
      "forbidden_tool",
    );
    expect(output.messages.find((message) => message.toolCallId === "read")?.content).toContain(
      '"read":true',
    );
  });
});

describe("audit required commit evidence", () => {
  const skill: Skill = {
    name: "commit",
    description: "commit",
    instructions: "Commit state",
    execution: "inject",
    allowedTools: ["write"],
    requiredTools: ["write"],
    completion: "tool_commit",
    enabled: true,
    version: 1,
  };
  it.each(["never-called", "failed-write"])(
    "regression: %s缺提交不得完成且保留草稿（2026-09-30）",
    async (variant) => {
      let calls = 0;
      let writes = 0;
      const tools = new ToolRegistry();
      tools.register({
        name: "write",
        description: "write",
        parameters: z.object({}),
        execute: async () => {
          writes++;
          return { error: "fixture write failed" };
        },
      });
      const session = makeSession(
        async () => {
          calls++;
          if (variant === "failed-write" && calls === 1)
            return response("", [{ id: "write-1", name: "write", arguments: {} }]);
          return response("未提交的草稿");
        },
        tools,
        [skill],
      );
      const error = await session.send("/commit draft").catch((failure: Error) => failure);
      expect(error).toMatchObject({ code: "incomplete" });
      expect(normalizeSdkErrorCode(error)).toBe("incomplete");
      expect(writes).toBe(variant === "failed-write" ? 1 : 0);
      expect(session.visibleHistory().some((message) => message.content === "未提交的草稿")).toBe(
        true,
      );
      expect(calls).toBe(variant === "failed-write" ? 4 : 3);
    },
  );
  it("隔离子循环提醒耗尽仍缺提交时返回 incomplete，成功提交不多请求模型", async () => {
    const tools = new ToolRegistry();
    tools.register({
      name: "write",
      description: "write",
      parameters: z.object({}),
      execute: async () => ({}),
    });
    const base = {
      system: "audit",
      messages: [],
      registry: tools,
      context: {
        projectId: "p",
        sessionId: "s",
        state: fakeState(),
        enqueueInjection: () => {},
        runSubagent: async () => "",
      },
      policy: { allowed: ["write"] },
      requiredTools: ["write"],
      completion: "tool_commit" as const,
      maxRounds: 8,
      scope: "audit",
    };
    await expect(
      runToolLoop({ ...base, call: async () => response("草稿") }),
    ).rejects.toMatchObject({ code: "incomplete" });
    let calls = 0;
    expect(
      (
        await runToolLoop({
          ...base,
          call: async () => {
            calls++;
            return response("", [{ id: "write-1", name: "write", arguments: {} }]);
          },
        })
      ).text,
    ).toBe("已完成并保存。");
    expect(calls).toBe(1);
  });
});
