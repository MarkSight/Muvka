/**
 * Agent 会话（`AgentSession`）的契约测试：轮次生命周期、历史回滚、工具循环、技能隔离、
 * 流式与超时，以及若干真实事故的回归守卫。
 *
 * 控制手段：`FakeLlm` 用脚本化响应队列代替 provider，脚本耗尽即抛错（用来模拟 provider 失败）；
 * `fakeState`/`fakeSkills`/`makeRegistry` 提供最小宿主；超时与流式用例用 `vi.useFakeTimers`
 * 推进虚拟时钟，不真等 20 秒；id（`s1`/`p1`/`c1`…）与文案都是固定值。
 * 守护的契约（挑非显然的几条）：
 *   1. 提交的用户消息先落历史，`turn_started` 在消息进入内存历史后立即发，不等首个 token；
 *   2. 轮次失败或中止时回滚内部工具协议，但保留用户消息；未提交的带工具调用开场白不得留下；
 *   3. 相同工具调用连发要打断循环并收尾，轮次预算耗尽与「宣告后停住」同样以收尾结束而不是失败；
 *   4. 每轮都重新解析默认模型，单轮 override 不粘到下一轮；子 agent 用自己的模型与提示词，
 *      其提示词不进主历史，只把结果作为工具结果回传；
 *   5. 超时按空闲窗口计（`llmTimeoutMs` 硬上限 + `llmIdleTimeoutMs` 空闲窗口），流式有增量就不算卡住；
 *      中止信号要立刻释放挂起的 provider 调用。
 * 原始失败来源：`docs/fixlog/20260622-agent空转死循环与预算硬失败.md`（轮次上限优雅收尾）、
 * `docs/fixlog/20260701-技能注入与单发提示词稳定性.md`（停滞打断的注入生命周期）、
 * `docs/fixlog/20260904-游戏宣传远端流式空闲超时.md`（30 秒默认空闲窗口与可配置窗口）。
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { applyCacheMarkers } from "../cacheMarkers.js";
import {
  estimateTokens,
  parseSummary,
  parseTopics,
  rebuildWithCompression,
} from "../compressor.js";
import { LlmExecutionError } from "../llmExecution.js";
import { AgentSession, type SessionEvent } from "../session.js";
import type { Skill, SkillSource } from "../skills.js";
import { renderSkillPackageInstructions, renderSkillPackageInstructionsAsync } from "../skills.js";
import { FrozenPrompt } from "../systemPrompt.js";
import {
  ToolRegistry,
  buildCoreTools,
  createToolApprovalCredential,
  toolApprovalArgsHash,
} from "../toolRegistry.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmClient,
  LlmResponse,
  ProjectStateAccess,
  ToolApprovalContext,
} from "../types.js";
import { agentMessageText } from "../types.js";

/** 构造会话用的冻结提示词：技能索引只放一个占位技能，断言只关心文本形状。 */
function makePrompt() {
  return new FrozenPrompt({
    rolePrompt: "You are the main creative agent.",
    basePrompt: "Follow the rules.",
    skillsIndex: [{ name: "story-skeleton", description: "Build story skeleton" }],
  });
}

describe("regression: 骨架分段原文不能覆盖宿主已解析意图（2026-10-07）", () => {
  it("隔离技能增量只给可选旁路，观察失败与结束后的晚到分片不改变会话", async () => {
    const observed: string[] = [];
    let late: import("../types.js").LlmStreamHandlers | undefined;
    const events: SessionEvent[] = [];
    const skill: Skill = {
      name: "story-skeleton",
      description: "skeleton",
      execution: "subagent",
      instructions: "Generate the stage",
      enabled: true,
      version: 1,
    };
    const llm: LlmClient = {
      call: async () => {
        throw new Error("stream required");
      },
      stream: async (input, handlers) => {
        if (input.purpose === "isolated_skill") {
          late = handlers;
          handlers.onTextDelta?.("live document");
          handlers.onReasoningDelta?.("model reasoning");
          handlers.onToolInputStart?.({ id: "w", name: "write_project_state" });
          handlers.onToolInputDelta?.({ id: "w", delta: "partial" });
        }
        return { text: "done", toolCalls: [], usage: noUsage };
      },
    };
    const session = new AgentSession({
      sessionId: "live",
      projectId: "p",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      onEvent: (event) => events.push(event),
      skillStreamHandlers: {
        onTextDelta: (text) => {
          observed.push(text);
        },
        onReasoningDelta: (text) => {
          observed.push(text);
        },
        onToolInputStart: () => {
          throw new Error("observer failed");
        },
        onToolInputDelta: (event) => {
          observed.push(event.delta);
        },
      },
    });
    await expect(
      session.send("/story-skeleton 生成故事骨架", { hostRoutedSkill: true }),
    ).resolves.toBe("done");
    expect(observed).toEqual(["live document", "model reasoning", "partial"]);
    late?.onTextDelta?.("late document");
    late?.onReasoningDelta?.("late reasoning");
    late?.onToolInputDelta?.({ id: "w", delta: "late" });
    expect(observed).toHaveLength(3);
    expect(events.filter((event) => event.type === "reasoning_delta")).toHaveLength(0);
  });
  it.each([true, false])(
    "hostRoutedSkill=%s: 只有宿主路由可提供独立意图文本",
    async (hostRoutedSkill) => {
      const events: SessionEvent[] = [];
      const session = new AgentSession({
        sessionId: "stage",
        projectId: "p",
        prompt: makePrompt(),
        llm: new FakeLlm([{ text: "done", toolCalls: [], usage: noUsage }]),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
        onEvent: (event) => events.push(event),
      });
      await session.send("分析小说章节中的剧情。", {
        hostRoutedSkill,
        hostWorkflowText: "生成并保存故事骨架。",
      });
      const route = events.find((event) => event.type === "workflow_route");
      expect(route).toMatchObject({
        type: "workflow_route",
        route: { stage: hostRoutedSkill ? "script" : "novel" },
      });
    },
  );
});

/**
 * 脚本化 LLM：按顺序返回预设响应，并记录每次调用入参。
 * 脚本耗尽就抛错——用例借此模拟 provider 在中途失败。
 */
class FakeLlm implements LlmClient {
  calls: {
    system: string;
    messages: AgentMessage[];
    model?: string;
    effort?: string;
    tools: { name: string }[];
  }[] = [];
  private script: LlmResponse[];
  constructor(script: LlmResponse[]) {
    this.script = [...script];
  }
  async call(input: LlmCallInput): Promise<LlmResponse> {
    this.calls.push({
      system: input.system,
      messages: input.messages,
      model: input.model,
      effort: input.effort,
      tools: input.tools.map((tool) => ({ name: tool.name })),
    });
    const next = this.script.shift();
    if (!next) throw new Error("FakeLlm script exhausted");
    return next;
  }
}

/**
 * 先吐出两个增量再抛错的流式客户端：用来验证「provider 中途失败时已流出的文本要保留」。
 * `call()` 故意抛错，保证会话走流式路径。
 */
class FailingStreamLlm implements LlmClient {
  calls: LlmCallInput[] = [];
  async call(): Promise<LlmResponse> {
    throw new Error("call should not be used");
  }
  async stream(
    input: LlmCallInput,
    handlers: { onTextDelta?: (delta: string) => void },
  ): Promise<LlmResponse> {
    this.calls.push(input);
    handlers.onTextDelta?.("partial ");
    handlers.onTextDelta?.("answer");
    throw new Error("provider failed");
  }
}

/** 正常流式客户端：先给一段 reasoning 增量再给文本，用来验证两类增量分别落到哪里。 */
class StreamingLlm implements LlmClient {
  async call(): Promise<LlmResponse> {
    throw new Error("call should not be used");
  }
  async stream(
    _input: LlmCallInput,
    handlers: { onTextDelta?: (delta: string) => void; onReasoningDelta?: (delta: string) => void },
  ): Promise<LlmResponse> {
    handlers.onReasoningDelta?.("considering ");
    handlers.onTextDelta?.("hello");
    return { text: "hello", toolCalls: [], usage: noUsage };
  }
}

const noUsage = { promptTokens: 0, completionTokens: 0 };

/** 最小宿主状态访问：每个方法都返回固定成功值，不落任何库。 */
function fakeState(): ProjectStateAccess {
  return {
    read: async () => ({ ok: true }),
    write: async () => ({ ok: true }),
    searchMemory: async () => [],
    createTask: async () => ({ taskId: "tsk_1" }),
    cancelTask: async () => ({ cancelled: true }),
    cancelAllTasks: async () => ({ cancelled: 2 }),
  };
}

/**
 * 用给定技能数组拼一个技能源；`readResource` 只认技能自己声明过的资源路径，
 * 内容用 `resource:<技能>:<路径>` 占位，便于断言资源有没有被读到。
 */
function fakeSkills(skills: Skill[]): SkillSource {
  return {
    find: (name) => skills.find((s) => s.name === name),
    index: () =>
      skills.filter((s) => s.enabled).map((s) => ({ name: s.name, description: s.description })),
    all: () => skills,
    readResource: async (name, resourcePath) => {
      const skill = skills.find((s) => s.name === name);
      if (!skill) return undefined;
      const declared = [
        ...(skill.resources?.scripts ?? []),
        ...(skill.resources?.references ?? []),
        ...(skill.resources?.assets ?? []),
      ];
      if (!declared.includes(resourcePath)) return undefined;
      return {
        skill: name,
        path: resourcePath,
        content: `resource:${name}:${resourcePath}`,
      };
    },
  };
}

/** 只装核心工具的注册表；技能工具由会话按技能索引动态注册。 */
function makeRegistry() {
  const registry = new ToolRegistry();
  for (const t of buildCoreTools()) registry.register(t);
  return registry;
}

/** 工具执行上下文：固定 project/session id，注入与子 agent 都是空实现。 */
function toolContext(state: ProjectStateAccess) {
  return {
    projectId: "p1",
    sessionId: "s1",
    state,
    enqueueInjection: () => {},
    runSubagent: async () => "",
  };
}

describe("FrozenPrompt", () => {
  it("is immutable and stable", () => {
    const p = makePrompt();
    expect(p.text).toContain("AVAILABLE SKILLS");
    expect(p.text).toContain("invoke_skill");
    expect(p.text).toContain("read_skill_resource");
    expect(Object.isFrozen(p)).toBe(true);
    expect(makePrompt().text).toBe(p.text); // 构建确定性：同一输入每次得到同一文本
  });

  it("golden: 技能分发契约——匹配技能必须 invoke_skill，禁止裸工具手搓技能产物（20260701）", () => {
    // 正例：有技能索引时，强制分发规则必须逐字存在（弱模型靠这一条硬约束
    // 而不是自觉性选择 invoke_skill；真实事故：生成所有衍生资产 0 技能 27 次裸调用）。
    const withSkills = makePrompt().text;
    expect(withSkills).toContain("you MUST call invoke_skill");
    expect(withSkills).toContain("NEVER produce a skill-owned deliverable");
    expect(withSkills).toContain("Activate one skill at a time");
    // 反例：没有技能时不得出现技能分发规则块。
    const withoutSkills = new FrozenPrompt({
      rolePrompt: "You are the main creative agent.",
      basePrompt: "Follow the rules.",
      skillsIndex: [],
    }).text;
    expect(withoutSkills).not.toContain("AVAILABLE SKILLS");
    expect(withoutSkills).not.toContain("invoke_skill");
  });
});

describe("core tools", () => {
  it("passes structured state actions through write_project_state", async () => {
    const calls: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async (kind, data, action) => {
        calls.push({ kind, data, action });
        return { ok: true };
      },
    };
    const registry = makeRegistry();

    await expect(
      registry.execute(
        "write_project_state",
        { kind: "assets", action: "delete", data: { ids: ["ast_1"] } },
        toolContext(state),
      ),
    ).resolves.toEqual({
      error: { code: "approval_required", tool: "write_project_state" },
    });

    expect(calls).toEqual([]);
  });

  it("lets the agent cancel one task or all unfinished tasks", async () => {
    const calls: string[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      cancelTask: async (taskId) => {
        calls.push(`one:${taskId}`);
        return { taskId, state: "cancelled" };
      },
      cancelAllTasks: async () => {
        calls.push("all");
        return { cancelled: 2 };
      },
    };
    const registry = makeRegistry();

    expect(registry.get("cancel_task")?.description).toContain("Cancel");
    expect(registry.get("cancel_all_tasks")?.description).toContain("Cancel");
    await expect(
      registry.execute("cancel_task", { taskId: "tsk_1" }, toolContext(state)),
    ).resolves.toEqual({ taskId: "tsk_1", state: "cancelled" });
    await expect(registry.execute("cancel_all_tasks", {}, toolContext(state))).resolves.toEqual({
      error: { code: "approval_required", tool: "cancel_all_tasks" },
    });
    expect(calls).toEqual(["one:tsk_1"]);
  });
});

describe("agent session event subscriptions", () => {
  it("fans one turn's stream events out to multiple subscribers without replacing them", async () => {
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm: new StreamingLlm(),
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    const first: string[] = [];
    const second: string[] = [];

    const unsubscribeFirst = session.subscribe((event) => first.push(event.type));
    session.subscribe((event) => second.push(event.type));

    await session.send("hello");
    unsubscribeFirst();
    await session.send("again");

    expect(first).toEqual([
      "workflow_route",
      "turn_started",
      "reasoning_delta",
      "assistant_delta",
      "usage",
      "assistant_text",
    ]);
    expect(second).toEqual([
      "workflow_route",
      "turn_started",
      "reasoning_delta",
      "assistant_delta",
      "usage",
      "assistant_text",
      "workflow_route",
      "turn_started",
      "reasoning_delta",
      "assistant_delta",
      "usage",
      "assistant_text",
    ]);
  });

  it("regression: 旁路事件监听器失败不再中断 agent turn（20260626-agent-loop-context-observer-isolation.md）", async () => {
    const llm = new FakeLlm([{ text: "done", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: () => {
        throw new Error("observer failed");
      },
    });
    const seen: string[] = [];
    session.subscribe((event) => seen.push(event.type));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(session.send("hello")).resolves.toBe("done");
      expect(seen).toEqual(["workflow_route", "turn_started", "usage", "assistant_text"]);
      expect(consoleError).toHaveBeenCalledWith(
        "[session] agent session event handler failed:",
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("skill rendering", () => {
  it("substitutes official skill arguments and skill directory variables", () => {
    const skill: Skill = {
      name: "fix-issue",
      description: "Fix issues",
      execution: "inject",
      instructions:
        "Fix $issue on $branch.\nFull: $ARGUMENTS\nFirst: $ARGUMENTS[0]\nShort: $1\nDir: ${CLAUDE_SKILL_DIR}\nPrice: \\$1.00",
      arguments: ["issue", "branch"],
      enabled: true,
      version: 1,
      rootDir: "/skills/fix-issue",
    };

    const rendered = renderSkillPackageInstructions(skill, 'BUG-123 "release branch"');

    expect(rendered).toContain("Fix BUG-123 on release branch.");
    expect(rendered).toContain('Full: BUG-123 "release branch"');
    expect(rendered).toContain("First: BUG-123");
    expect(rendered).toContain("Short: release branch");
    expect(rendered).toContain("Dir: /skills/fix-issue");
    expect(rendered).toContain("Price: $1.00");
  });

  it("appends ARGUMENTS when an invoked skill receives arguments without a placeholder", () => {
    const skill: Skill = {
      name: "deploy",
      description: "Deploy",
      execution: "inject",
      instructions: "Deploy the application.",
      enabled: true,
      version: 1,
    };

    expect(renderSkillPackageInstructions(skill, "staging")).toContain("ARGUMENTS: staging");
  });

  it("renders dynamic shell context before the skill reaches the model", async () => {
    const commands: string[] = [];
    const skill: Skill = {
      name: "summarize-changes",
      description: "Summarize changes",
      execution: "inject",
      instructions:
        "## Current changes\n!`git diff HEAD`\nKEY=!`literal`\n```!\nnode --version\ngit status --short\n```\n",
      enabled: true,
      version: 1,
      shell: "powershell",
    };

    const rendered = await renderSkillPackageInstructionsAsync(
      skill,
      undefined,
      async (command, context) => {
        commands.push(`${context.shell}:${command}`);
        return `output:${command.split(/\r?\n/)[0]}`;
      },
    );

    expect(rendered).toContain("output:git diff HEAD");
    expect(rendered).toContain("KEY=!`literal`");
    expect(rendered).toContain("output:node --version");
    expect(commands).toEqual([
      "powershell:git diff HEAD",
      "powershell:node --version\ngit status --short",
    ]);
  });

  it("replaces dynamic shell context with a policy marker when no executor is provided", async () => {
    const skill: Skill = {
      name: "summarize-changes",
      description: "Summarize changes",
      execution: "inject",
      instructions: "!`git diff HEAD`",
      enabled: true,
      version: 1,
    };

    await expect(renderSkillPackageInstructionsAsync(skill)).resolves.toContain(
      "[shell command execution disabled by policy]",
    );
  });
});

describe("applyCacheMarkers", () => {
  it("marks the last two durable conversation messages and clears stale markers", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "a", cacheMarker: true },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ];
    const marked = applyCacheMarkers(messages);
    expect(marked[0]?.cacheMarker).toBeUndefined();
    expect(marked[1]?.cacheMarker).toBe(true);
    expect(marked[2]?.cacheMarker).toBe(true);
  });

  it("skips system-injected context and compression messages when choosing cache breakpoints", () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "project context", systemInjected: true, cacheMarker: true },
      { role: "user", content: "write episode one" },
      { role: "assistant", content: "drafted episode one" },
      { role: "user", content: "MEMORY COMPRESSION MODE", systemInjected: true },
    ];

    const marked = applyCacheMarkers(messages);

    expect(marked.map((message) => message.cacheMarker ?? false)).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("marks a single durable message when the prompt has not accumulated two yet", () => {
    const marked = applyCacheMarkers([
      { role: "user", content: "session context", systemInjected: true },
      { role: "user", content: "hello" },
    ]);

    expect(marked[0]?.cacheMarker).toBeUndefined();
    expect(marked[1]?.cacheMarker).toBe(true);
  });
});

describe("compressor", () => {
  it("parses topics and summary", () => {
    const text = "<topics>script, assets</topics>\n<summary>Did stuff.</summary>";
    expect(parseTopics(text)).toBe("script, assets");
    expect(parseSummary(text)).toBe("Did stuff.");
  });

  it("rebuilds history as system + summary + recent", () => {
    const original: AgentMessage[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "old 1" },
      { role: "assistant", content: "old 2" },
      { role: "user", content: "recent" },
    ];
    const rebuilt = rebuildWithCompression({
      original,
      summaryText: "Summary here",
      recent: [{ role: "user", content: "recent" }],
      chunkPath: "/chunks/0001.md",
      topics: "stuff",
      previousChunks: [{ path: "/chunks/0000.md", topics: "earlier", createdAt: 1 }],
    });
    expect(rebuilt[0]).toEqual({ role: "system", content: "SYS" });
    expect(rebuilt[1]?.compressedSummary).toBe(true);
    expect(rebuilt[1]?.role).toBe("user");
    expect(rebuilt[1]?.content).toContain("Summary here");
    expect(rebuilt[1]?.content).toContain("/chunks/0000.md");
    expect(rebuilt[1]?.content).toContain("/chunks/0001.md");
    expect(rebuilt[2]?.content).toBe("recent");
  });
});

describe("AgentSession", () => {
  it("runs a plain text turn", async () => {
    const llm = new FakeLlm([{ text: "hello!", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    const reply = await session.send("hi");
    expect(reply).toBe("hello!");
    // system prompt 单独传，每次调用都是同一份文本（命中缓存前缀的前提）。
    expect(llm.calls[0]?.system).toBe(makePrompt().text);
  });

  it("resumes the same turn after an approval-required tool is approved", async () => {
    const secret = "approval-resume-secret";
    const writeCalls: unknown[] = [];
    const approval: ToolApprovalContext = {
      hmacSecret: secret,
      request: async (input) => ({
        requestId: "apr_resume",
        status: "requested" as const,
        projectId: input.projectId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        expiresAt: Date.now() + 60_000,
        reason: "dangerous_tool_requires_user_approval",
      }),
    };
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async (...args) => {
        writeCalls.push(args);
        return { ok: true, committed: true };
      },
    };
    const llm = new FakeLlm([
      {
        text: "先申请批准。",
        toolCalls: [
          {
            id: "approval-call-1",
            name: "write_project_state",
            arguments: { kind: "assets", action: "delete", data: { ids: ["ast_1"] } },
          },
        ],
        usage: noUsage,
      },
      { text: "批准后已完成。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
      approval,
    });

    const turnId = "turn-resume";
    await expect(session.send("删除资产 ast_1", { turnId })).resolves.toBe("");
    expect(writeCalls).toEqual([]);
    const args = { kind: "assets", action: "delete", data: { ids: ["ast_1"] } };
    const credential = createToolApprovalCredential(
      {
        requestId: "apr_resume",
        status: "approved",
        projectId: "p1",
        sessionId: "s1",
        turnId,
        toolCallId: "approval-call-1",
        toolName: "write_project_state",
        toolArgsHash: toolApprovalArgsHash(args),
        expiresAt: Date.now() + 60_000,
        policyVersion: "security-dangerous-v1",
      },
      secret,
    );

    const result = await session.executeApprovedTool("approval-call-1", turnId, credential);
    expect(result).toEqual({ ok: true, committed: true });
    expect(writeCalls).toHaveLength(1);
    await expect(session.send("", { turnId, resumeAfterApproval: true })).resolves.toBe(
      "批准后已完成。",
    );
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "approval-call-1",
      toolError: false,
    });
  });

  it("emits turn_started as soon as the submitted user message is durable in memory", async () => {
    let release!: () => void;
    const providerBlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const llm: LlmClient = {
      call: async () => {
        await providerBlocked;
        return { text: "done", toolCalls: [], usage: noUsage };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: (event) => {
        if (event.type === "turn_started") {
          events.push(event.type);
          expect(session.visibleHistory()).toEqual([
            { id: "history-1", role: "user", content: "start now" },
          ]);
        }
      },
    });

    const turn = session.send("start now");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(["turn_started"]);
    release();
    await expect(turn).resolves.toBe("done");
  });

  it("does not register skill tools when no model-invocable skills are available", () => {
    const registry = makeRegistry();
    new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: new FrozenPrompt({
        rolePrompt: "You are the main creative agent.",
        basePrompt: "Follow the rules.",
        skillsIndex: [],
      }),
      llm: new FakeLlm([]),
      tools: registry,
      skills: fakeSkills([]),
      state: fakeState(),
    });

    const toolNames = registry.serialize().map((tool) => tool.name);
    expect(toolNames).not.toContain("invoke_skill");
    expect(toolNames).not.toContain("read_skill_resource");
  });

  it("adds per-turn context to provider calls without storing it in visible history", async () => {
    const llm = new FakeLlm([{ text: "ready", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await session.send("write episode one", { context: "[Project context]\nRatio: 9:16" });

    expect(llm.calls[0]?.messages[0]).toMatchObject({
      role: "user",
      content: "[Project context]\nRatio: 9:16",
      systemInjected: true,
    });
    expect(
      session.history.some((message) =>
        agentMessageText(message.content).includes("Project context"),
      ),
    ).toBe(false);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "write episode one" },
      { id: "history-2", role: "assistant", content: "ready" },
    ]);
  });

  it("executes tool calls and feeds results back", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    const reply = await session.send("list assets");
    expect(reply).toBe("done");
    const secondCall = llm.calls[1]?.messages ?? [];
    const toolMsg = secondCall.find((m) => m.role === "tool");
    expect(toolMsg?.toolCallId).toBe("c1");
    expect(toolMsg?.content).toContain("ok");
  });

  it("连续两轮相同工具调用时打断死循环并带现有进展收尾，而非整轮失败", async () => {
    // 纯聊天轮（没有技能完成契约）里连续两次相同工具调用，不得硬失败成「执行失败」并把
    // 整轮进展丢掉：这里要打断循环，用一句收尾把本轮正常结束。
    const repeatedCall = (id: string): LlmResponse => ({
      text: "",
      toolCalls: [
        {
          id,
          name: "write_project_state",
          arguments: {
            kind: "script_episode",
            action: "upsert",
            data: { episode: 2, name: "EP2", content: "EP2正文" },
          },
        },
      ],
      usage: noUsage,
    });
    const llm = new FakeLlm([
      repeatedCall("call-1"),
      repeatedCall("call-2"),
      // 循环打断后强制发起一次不带工具的收尾调用。
      { text: "已根据现有进展收尾。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await expect(session.send("write EP2")).resolves.toBe("已根据现有进展收尾。");
    // 收尾调用不带任何工具，模型只能作答。
    expect(llm.calls.at(-1)?.tools).toEqual([]);
  });

  it("keeps provider reasoning on assistant tool-call history for the next round", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        reasoning: "I need to inspect project assets first.",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await session.send("list assets");
    const secondCall = llm.calls[1]?.messages ?? [];
    const assistantToolMessage = secondCall.find(
      (m) => m.role === "assistant" && m.toolCalls?.some((call) => call.id === "c1"),
    );
    expect(assistantToolMessage?.reasoning).toBe("I need to inspect project assets first.");
  });

  it("finalizes without tools when the main loop exhausts its round budget", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [{ id: "c2", name: "read_project_state", arguments: { kind: "tasks" } }],
        usage: noUsage,
      },
      // 最后一次不带工具的调用：必须用手上已有的信息作答。
      { text: "Here is what I found so far.", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      maxToolRounds: 2,
    });

    // 轮次上限不再让本轮失败，而是优雅收尾。
    await expect(session.send("keep using tools")).resolves.toBe("Here is what I found so far.");
    // 收尾调用不带工具，模型只能作答。
    expect(llm.calls.at(-1)?.tools).toEqual([]);
    const history = session.visibleHistory();
    expect(history[0]).toEqual({ id: "history-1", role: "user", content: "keep using tools" });
    expect(history.at(-1)).toMatchObject({
      role: "assistant",
      content: "Here is what I found so far.",
    });
  });

  it("returns to the session default model when a later turn supplies no override", async () => {
    const llm = new FakeLlm([
      { text: "one", toolCalls: [], usage: noUsage },
      { text: "two", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      model: "default-model",
    });

    await session.send("first", { model: "override-model" });
    await session.send("second");

    // override 只作用于当轮：下一轮回到默认模型，不会粘在上次选过的模型上。
    expect(llm.calls[0]?.model).toBe("override-model");
    expect(llm.calls[1]?.model).toBe("default-model");
  });

  it("re-resolves the default model for every turn after settings change", async () => {
    const llm = new FakeLlm([
      { text: "one", toolCalls: [], usage: noUsage },
      { text: "two", toolCalls: [], usage: noUsage },
    ]);
    let currentModel = "deepseek::old-model";
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      model: currentModel,
      resolveModel: () => currentModel,
    });

    await session.send("first");
    currentModel = "lmstudio::loaded-model";
    await session.send("second");

    expect(llm.calls[0]?.model).toBe("deepseek::old-model");
    expect(llm.calls[1]?.model).toBe("lmstudio::loaded-model");
  });

  it("nudges once when the model announces an action mid-workflow then stops", async () => {
    // 真实会话 ses_d8b66a1d… 停滞事故的回归：第 1 轮跑了工具，第 2 轮是不带工具调用的
    // 「现在写EP2剧本…」宣告。本轮不能在这里结束——守卫注入一条隐藏的续写指令，模型随后完成。
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: "现在写EP2剧本（事件3-7）。", toolCalls: [], usage: noUsage },
      { text: "EP2 已写入。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    const reply = await session.send("write episodes");
    expect(reply).toBe("EP2 已写入。");
    expect(llm.calls.length).toBe(3);
    const thirdCall = llm.calls[2]?.messages ?? [];
    expect(
      thirdCall.some(
        (m) => m.role === "user" && agentMessageText(m.content).includes("announced a next action"),
      ),
    ).toBe(true);
    // 续写指令标记为 systemInjected，用户看不到。
    expect(session.visibleHistory().some((m) => m.content.includes("[SYSTEM]"))).toBe(false);
  });

  it("nudges at most once so a persistently stalling model still terminates", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: "现在写EP2剧本。", toolCalls: [], usage: noUsage },
      { text: "接下来写EP3剧本。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    const reply = await session.send("write episodes");
    expect(reply).toBe("接下来写EP3剧本。");
    expect(llm.calls.length).toBe(3); // 只注入一次，然后本轮正常结束
  });

  it("does not let a structured storyboard skill complete before write_storyboard_rows succeeds", async () => {
    const skill: Skill = {
      name: "storyboard-table",
      description: "Write storyboard rows",
      execution: "inject",
      instructions: "Write storyboard rows.",
      allowedTools: ["read_project_state", "write_storyboard_rows"],
      requiredTools: ["write_storyboard_rows"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "storyboard-table", task: "write EP2 storyboard" },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2分镜表已写好。", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "c2",
            name: "write_storyboard_rows",
            arguments: {
              scriptEpisodeId: "sep_2",
              rows: [
                {
                  sceneNo: 1,
                  order: 0,
                  videoDescription: "人物推门进入",
                  shotSize: "medium",
                  cameraMovement: "static",
                  lighting: "室内白天，窗侧自然光",
                  cameraPosition: "与角色同高，门口正前方",
                },
              ],
            },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2分镜表已写入。", toolCalls: [], usage: noUsage },
    ]);
    const writes: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      // D007: 本 fixture 没有既有分镜，宿主评估首建无破坏。
      describeWriteApproval: () => ({ required: false, policyVersion: "fixture-first-create" }),
      write: async (kind, data, action) => {
        writes.push({ kind, data, action });
        return { ok: true };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    const reply = await session.send("/storyboard-table write EP2 storyboard");

    expect(reply).toBe("EP2分镜表已写入。");
    expect(writes).toHaveLength(1);
    expect(
      llm.calls[2]?.messages.some((message) =>
        agentMessageText(message.content).includes("Missing required tool"),
      ),
    ).toBe(true);
  });

  it("ends a tool-commit skill without an extra model summary call", async () => {
    const skill: Skill = {
      name: "commit-skill",
      description: "Commit structured state",
      execution: "inject",
      completion: "tool_commit",
      instructions: "Commit through write_project_state.",
      allowedTools: ["write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "write_project_state",
            arguments: {
              kind: "script_workspace",
              action: "upsert",
              data: { kind: "skeleton", content: "done" },
            },
          },
        ],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(session.send("/commit-skill save it")).resolves.toBe("已完成并保存。");
    expect(llm.calls).toHaveLength(1);
  });

  it("regression: 分集剧本首次成功写入后不再重复 Tool Call（20260622-分集剧本重复工具调用.md）", async () => {
    const skill: Skill = {
      name: "script-content",
      description: "Write episode script",
      execution: "subagent",
      completion: "tool_commit",
      instructions: "Write one episode through write_project_state exactly once.",
      allowedTools: ["write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-1",
            name: "invoke_skill",
            arguments: { skill_name: "script-content", task: "write EP2" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "sub-1",
            name: "write_project_state",
            arguments: {
              kind: "script_episode",
              action: "upsert",
              data: { episode: 2, name: "EP2", content: "EP2正文" },
            },
          },
        ],
        usage: noUsage,
      },
      // 隔离子循环里没有 tool_commit 支持时，这条响应会被技能内部消费掉，
      // 然后主 agent 耗尽 fixture 脚本。
      { text: "EP2已保存。", toolCalls: [], usage: noUsage },
    ]);
    const writes: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async (kind, data, action) => {
        writes.push({ kind, data, action });
        return { ok: true, scriptEpisodeId: "sep_2", episode: 2, name: "EP2" };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    await expect(session.send("write EP2")).resolves.toBe("EP2已保存。");
    expect(llm.calls).toHaveLength(3);
    expect(writes).toEqual([
      {
        kind: "script_episode",
        action: "upsert",
        data: { episode: 2, name: "EP2", content: "EP2正文" },
      },
    ]);
  });

  it("regression: 隔离 skill 重复相同工具结果后无硬提交契约时转入无工具收尾（20260626-agent-loop-context-observer-isolation.md）", async () => {
    const skill: Skill = {
      name: "inspect-skill",
      description: "Inspect state",
      execution: "subagent",
      instructions: "Inspect project state and answer.",
      allowedTools: ["stable_echo"],
      enabled: true,
      version: 1,
    };
    const repeatedRead = (id: string): LlmResponse => ({
      text: "",
      toolCalls: [{ id, name: "stable_echo", arguments: { value: "same" } }],
      usage: noUsage,
    });
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-1",
            name: "invoke_skill",
            arguments: { skill_name: "inspect-skill", task: "inspect assets" },
          },
        ],
        usage: noUsage,
      },
      repeatedRead("sub-1"),
      repeatedRead("sub-2"),
      { text: "资产检查收尾。", toolCalls: [], usage: noUsage },
      { text: "主流程完成。", toolCalls: [], usage: noUsage },
    ]);
    const registry = makeRegistry();
    registry.register({
      name: "stable_echo",
      description: "Return a stable result.",
      parameters: z.object({ value: z.string() }),
      execute: async (args) => ({ echoed: args.value }),
    });
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: registry,
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(session.send("inspect assets")).resolves.toBe("主流程完成。");

    expect(llm.calls[3]?.tools).toEqual([]);
  });

  it("分集剧本写入失败时允许修正后重试", async () => {
    const skill: Skill = {
      name: "script-content",
      description: "Write episode script",
      execution: "subagent",
      completion: "tool_commit",
      instructions: "Write one episode through write_project_state.",
      allowedTools: ["write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-1",
            name: "invoke_skill",
            arguments: { skill_name: "script-content", task: "write EP2" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "sub-1",
            name: "write_project_state",
            arguments: { kind: "script_episode", action: "upsert", data: { episode: 2 } },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "sub-2",
            name: "write_project_state",
            arguments: {
              kind: "script_episode",
              action: "upsert",
              data: { episode: 2, name: "EP2", content: "EP2正文" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2已保存。", toolCalls: [], usage: noUsage },
    ]);
    let attempts = 0;
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async () => {
        attempts += 1;
        return attempts === 1
          ? { error: "content is required" }
          : { ok: true, scriptEpisodeId: "sep_2" };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    await expect(session.send("write EP2")).resolves.toBe("EP2已保存。");
    expect(llm.calls).toHaveLength(4);
    expect(attempts).toBe(2);
  });

  it("分集剧本未调用必需写入工具时继续提示而不误报完成", async () => {
    const skill: Skill = {
      name: "script-content",
      description: "Write episode script",
      execution: "subagent",
      completion: "tool_commit",
      instructions: "Write one episode through write_project_state.",
      allowedTools: ["write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-1",
            name: "invoke_skill",
            arguments: { skill_name: "script-content", task: "write EP2" },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2已保存。", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "sub-1",
            name: "write_project_state",
            arguments: {
              kind: "script_episode",
              action: "upsert",
              data: { episode: 2, name: "EP2", content: "EP2正文" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2已保存。", toolCalls: [], usage: noUsage },
    ]);
    let writes = 0;
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async () => {
        writes += 1;
        return { ok: true, scriptEpisodeId: "sep_2" };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    await expect(session.send("write EP2")).resolves.toBe("EP2已保存。");
    expect(writes).toBe(1);
    expect(llm.calls[2]?.messages.map((message) => message.content)).toEqual(
      expect.arrayContaining([expect.stringContaining("Missing required tool(s)")]),
    );
  });

  it("does not let a state-writing skill complete before write_project_state succeeds", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "inject",
      instructions: "Write the story skeleton.",
      allowedTools: ["read_project_state", "write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "write skeleton" },
          },
        ],
        usage: noUsage,
      },
      { text: "故事骨架已完成。", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "c2",
            name: "write_project_state",
            arguments: {
              kind: "script_workspace",
              data: { kind: "skeleton", content: "故事骨架正文" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "故事骨架已写入。", toolCalls: [], usage: noUsage },
    ]);
    const writes: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async (kind, data, action) => {
        writes.push({ kind, data, action });
        return { ok: true };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    const reply = await session.send("build story skeleton");

    expect(reply).toBe("故事骨架已写入。");
    expect(writes).toEqual([
      {
        kind: "script_workspace",
        data: { kind: "skeleton", content: "故事骨架正文" },
        action: "upsert",
      },
    ]);
    expect(
      llm.calls[2]?.messages.some((message) =>
        agentMessageText(message.content).includes("Missing required tool(s): write_project_state"),
      ),
    ).toBe(true);
  });

  it("feeds structured repair hints back after an empty project-state read", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "inject",
      instructions: "Read current state, then write the story skeleton.",
      allowedTools: ["read_project_state", "write_project_state"],
      requiredTools: ["write_project_state"],
      completion: "tool_commit",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "write skeleton" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [{ id: "c2", name: "read_project_state", arguments: {} }],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "c3",
            name: "write_project_state",
            arguments: {
              kind: "script_workspace",
              data: { kind: "skeleton", content: "故事骨架正文" },
            },
          },
        ],
        usage: noUsage,
      },
    ]);
    const writes: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      write: async (kind, data, action) => {
        writes.push({ kind, data, action });
        return { ok: true };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
    });

    await expect(session.send("build story skeleton")).resolves.toBe("已完成并保存。");

    const repairMessages = llm.calls[2]?.messages.filter(
      (message) => message.role === "tool" && message.toolName === "read_project_state",
    );
    expect(repairMessages?.[0]?.content).toContain('"code":"invalid_tool_arguments"');
    expect(repairMessages?.[0]?.content).toContain("script_workspace");
    expect(writes).toHaveLength(1);
  });

  it("nudges a state-writing skill even when it asks a plain-text question", async () => {
    const skill: Skill = {
      name: "script-content",
      description: "Write episode script",
      execution: "inject",
      instructions: "Write an episode script.",
      allowedTools: ["read_project_state", "write_project_state", "request_user_feedback"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "script-content", task: "write EP2" },
          },
        ],
        usage: noUsage,
      },
      { text: "是否需要我先确认EP2范围？", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "c2",
            name: "write_project_state",
            arguments: {
              kind: "script_episode",
              data: { episode: 2, name: "EP2", content: "EP2正文" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "EP2已写入。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(session.send("write EP2")).resolves.toBe("EP2已写入。");
    expect(
      llm.calls[2]?.messages.some((message) =>
        agentMessageText(message.content).includes("Missing required tool(s): write_project_state"),
      ),
    ).toBe(true);
  });

  it("does not complete a state-writing skill that keeps ignoring the required write", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "inject",
      instructions: "Write the story skeleton.",
      allowedTools: ["read_project_state", "write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "write skeleton" },
          },
        ],
        usage: noUsage,
      },
      { text: "现在写入故事骨架。", toolCalls: [], usage: noUsage },
      { text: "马上写入工作区。", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      maxToolRounds: 3,
    });

    await expect(session.send("build story skeleton")).rejects.toThrow(
      "required_tools_incomplete:main-agent:write_project_state",
    );
  });

  it("returns a lightweight unchanged marker for repeated identical project-state reads", async () => {
    const reads: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      read: async (kind, query) => {
        reads.push({ kind, query });
        return { content: "long shooting plan", version: 1 };
      },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "read_project_state",
            arguments: {
              kind: "episode_production_workspace",
              query: { scriptEpisodeId: "sep_1", kind: "shooting_plan" },
            },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "c2",
            name: "read_project_state",
            arguments: {
              kind: "episode_production_workspace",
              query: { scriptEpisodeId: "sep_1", kind: "shooting_plan" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });

    await session.send("read twice");

    expect(reads).toHaveLength(2);
    const secondTool = session.history.find((message) => message.toolCallId === "c2");
    expect(secondTool?.content).toContain('"cached":true');
    expect(secondTool?.content).not.toContain("long shooting plan");
  });

  it("regression: 新用户轮次第一次读取项目状态不复用上一轮 unchanged 标记（20260626-agent-loop-context-observer-isolation.md）", async () => {
    const reads: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      read: async (kind, query) => {
        reads.push({ kind, query });
        return { content: "current shooting plan", version: 1 };
      },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "turn1-read",
            name: "read_project_state",
            arguments: {
              kind: "episode_production_workspace",
              query: { scriptEpisodeId: "sep_1", kind: "shooting_plan" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "turn one done", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "turn2-read",
            name: "read_project_state",
            arguments: {
              kind: "episode_production_workspace",
              query: { scriptEpisodeId: "sep_1", kind: "shooting_plan" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "turn two done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });

    await expect(session.send("read current plan")).resolves.toBe("turn one done");
    await expect(session.send("read current plan again")).resolves.toBe("turn two done");

    expect(reads).toHaveLength(2);
    const secondTurnTool = session.history.find((message) => message.toolCallId === "turn2-read");
    expect(secondTurnTool?.content).toContain("current shooting plan");
    expect(secondTurnTool?.content).not.toContain('"cached":true');
  });

  it("normalizes undefined tool results before emitting and storing them", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "returns_undefined",
      description: "Return undefined",
      parameters: z.object({}),
      execute: async () => undefined,
    });
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "returns_undefined", arguments: {} }],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const events: unknown[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: registry,
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: (event) => events.push(event),
    });

    await session.send("run undefined tool");

    const toolEvent = events.find(
      (event): event is { type: "tool_result"; callId: string; result: unknown } =>
        typeof event === "object" && event !== null && (event as any).type === "tool_result",
    );
    expect(toolEvent?.result).toBeNull();
    expect(session.history.find((message) => message.role === "tool")?.content).toBe("null");
  });

  it("A1: forwards response.performance onto the usage SessionEvent", async () => {
    const llm = new FakeLlm([
      {
        text: "done",
        toolCalls: [],
        usage: noUsage,
        performance: { stepDurationMs: 320, toolDurationMs: 0, timeToFirstOutputMs: 180 },
      },
    ]);
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: (event) => events.push(event),
    });
    await session.send("hello");
    const usage = events.find(
      (e): e is Extract<SessionEvent, { type: "usage" }> => e.type === "usage",
    );
    expect(usage).toBeTruthy();
    expect(usage?.performance).toEqual({
      stepDurationMs: 320,
      toolDurationMs: 0,
      timeToFirstOutputMs: 180,
    });
  });

  it("A2: emits startedAtMs on tool_call and durationMs on tool_result", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "quick_tool",
      description: "Returns immediately",
      parameters: z.object({}),
      execute: async () => "ok",
    });
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "tc1", name: "quick_tool", arguments: {} }],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: registry,
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: (event) => events.push(event),
    });
    await session.send("run tool");
    const toolCall = events.find(
      (e): e is Extract<SessionEvent, { type: "tool_call" }> => e.type === "tool_call",
    );
    const toolResult = events.find(
      (e): e is Extract<SessionEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(toolCall).toBeTruthy();
    expect(toolResult).toBeTruthy();
    expect(typeof toolCall?.startedAtMs).toBe("number");
    expect(typeof toolResult?.durationMs).toBe("number");
    expect(toolResult?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("B3: send({ effort }) forwards per-turn reasoning effort to the LLM call", async () => {
    const llm = new FakeLlm([{ text: "done", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    await session.send("think hard", { effort: "high" });
    expect(llm.calls[0]?.effort).toBe("high");
  });

  it("B3: per-turn effort does not leak into the next turn when omitted", async () => {
    const llm = new FakeLlm([
      { text: "first", toolCalls: [], usage: noUsage },
      { text: "second", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    await session.send("think hard", { effort: "high" });
    await session.send("relax");
    expect(llm.calls[0]?.effort).toBe("high");
    expect(llm.calls[1]?.effort).toBeUndefined();
  });

  it("funnels every assistant message through captureStructured", async () => {
    const captured: string[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      captureStructured: async (text) => {
        captured.push(text);
        return {};
      },
    };
    const llm = new FakeLlm([
      {
        text: "<adaptationStrategy>策略</adaptationStrategy>",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: '<scriptItem name="X EP01：A">正文</scriptItem>', toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });
    await session.send("write");
    // 中间的（带工具调用的）与最终的助手文本都要被捕获。
    expect(captured).toHaveLength(2);
    expect(captured[0]).toContain("adaptationStrategy");
    expect(captured[1]).toContain("scriptItem");
  });

  it("passes the current user turn to captureStructured", async () => {
    const captured: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      captureStructured: async (_text, context) => {
        captured.push(context);
        return {};
      },
    };
    const llm = new FakeLlm([
      { text: "<scriptPlan>导演计划</scriptPlan>", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });

    await session.send("请为 EP3 生成导演计划");

    expect(captured).toEqual([{ userText: "请为 EP3 生成导演计划" }]);
  });

  it("threads the surface-selected scriptEpisodeId to captureStructured", async () => {
    const captured: unknown[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      captureStructured: async (_text, context) => {
        captured.push(context);
        return {};
      },
    };
    const llm = new FakeLlm([
      { text: "<scriptPlan>导演计划</scriptPlan>", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });

    await session.send("做一下导演计划", { scriptEpisodeId: "sep_42" });

    expect(captured).toEqual([{ userText: "做一下导演计划", scriptEpisodeId: "sep_42" }]);
  });

  it("a throwing captureStructured never breaks the turn", async () => {
    const state: ProjectStateAccess = {
      ...fakeState(),
      captureStructured: async () => {
        throw new Error("db down");
      },
    };
    const llm = new FakeLlm([{ text: "fine", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
    });
    await expect(session.send("hi")).resolves.toBe("fine");
  });

  it("invoke_skill (inject) flushes instructions AFTER the tool result", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "inject",
      instructions: "SKELETON INSTRUCTIONS",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build it" },
          },
        ],
        usage: noUsage,
      },
      { text: "skeleton built", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });
    await session.send("make a skeleton");

    const history = session.history;
    const toolIdx = history.findIndex((m) => m.role === "tool");
    const injIdx = history.findIndex((m) =>
      agentMessageText(m.content).includes("SKELETON INSTRUCTIONS"),
    );
    expect(toolIdx).toBeGreaterThan(-1);
    expect(injIdx).toBeGreaterThan(toolIdx); // 注入消息要在工具结果之后，严格校验顺序的 provider 才接受
    expect(history[injIdx]?.systemInjected).toBe(true);
  });

  it("regression: 文档 Skill 执行前必须发布激活事件（2026-06-22）", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "inject",
      instructions: "SKELETON INSTRUCTIONS",
      enabled: true,
      version: 1,
    };
    const events: SessionEvent[] = [];
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build it" },
          },
        ],
        usage: noUsage,
      },
      { text: "skeleton built", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      onEvent: (event) => events.push(event),
    });

    await session.send("make a skeleton");

    const started = events.findIndex(
      (event) => event.type === "skill_started" && event.skillName === "story-skeleton",
    );
    const writeOrText = events.findIndex(
      (event) => event.type === "assistant_text" || event.type === "tool_result",
    );
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(writeOrText);
  });

  it("injects skill package context for relative resource loading", async () => {
    const skill: Skill = {
      name: "pdf-processing",
      description: "Extract PDFs",
      execution: "inject",
      instructions: "Use scripts/extract.py. Read references/forms.md only for forms.",
      enabled: true,
      version: 1,
      rootDir: "/skills/pdf-processing",
      resources: {
        scripts: ["scripts/extract.py"],
        references: ["references/forms.md"],
        assets: ["assets/template.md"],
      },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "pdf-processing", task: "extract this PDF" },
          },
        ],
        usage: noUsage,
      },
      { text: "pdf extracted", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await session.send("extract this PDF");

    const injection = session.history.find(
      (m) => m.systemInjected && agentMessageText(m.content).includes("Use scripts/extract.py"),
    );
    expect(injection?.content).toContain("Skill root: /skills/pdf-processing");
    expect(injection?.content).toContain("Resolve relative paths against the skill root");
    expect(injection?.content).toContain("scripts/extract.py");
    expect(injection?.content).toContain("references/forms.md");
    expect(injection?.content).toContain("assets/template.md");
  });

  it("lets the agent read declared skill resources on demand", async () => {
    const skill: Skill = {
      name: "pdf-processing",
      description: "Extract PDFs",
      execution: "inject",
      instructions: "Read references/forms.md only for form tasks.",
      enabled: true,
      version: 1,
      resources: { scripts: [], references: ["references/forms.md"], assets: [] },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "read_skill_resource",
            arguments: { skill_name: "pdf-processing", path: "references/forms.md" },
          },
        ],
        usage: noUsage,
      },
      { text: "read it", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await session.send("load the form reference");

    const toolResult = session.history.find(
      (m) => m.role === "tool" && m.toolName === "read_skill_resource",
    );
    expect(toolResult?.content).toContain("resource:pdf-processing:references/forms.md");
  });

  it("limits tool schemas after skill activation using allowed and disallowed tools", async () => {
    const skill: Skill = {
      name: "safe-skill",
      description: "Use safe tools",
      execution: "inject",
      instructions: "Only read state and resources.",
      allowedTools: ["read_project_state"],
      disallowedTools: ["write_project_state"],
      enabled: true,
      version: 1,
      resources: { scripts: [], references: ["references/guide.md"], assets: [] },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "safe-skill", task: "run safely" },
          },
        ],
        usage: noUsage,
      },
      { text: "safe", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await session.send("use safe skill");

    // request_user_feedback 不受技能策略影响，恒可用（向用户提问的能力绝不能被剥掉），
    // 所以这里也在列。
    expect(llm.calls[1]?.tools.map((tool) => tool.name)).toEqual([
      "read_project_state",
      "request_user_feedback",
      "invoke_skill",
      "read_skill_resource",
    ]);
  });

  it("keeps invoke_skill available after activating a resource-only skill", async () => {
    const skill: Skill = {
      name: "category-overview",
      description: "Route to a narrower skill",
      execution: "inject",
      instructions: "Choose the leaf skill and invoke it before doing the task.",
      enabled: true,
      version: 1,
      resources: { scripts: [], references: ["references/router.md"], assets: [] },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "category-overview", task: "route this" },
          },
        ],
        usage: noUsage,
      },
      { text: "ready", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await session.send("use the overview");

    expect(llm.calls[1]?.tools.map((tool) => tool.name)).toEqual([
      "request_user_feedback",
      "invoke_skill",
      "read_skill_resource",
    ]);
  });

  it("uses skill model and effort for injected skill follow-up calls", async () => {
    const skill: Skill = {
      name: "focused-skill",
      description: "Use a focused model",
      execution: "inject",
      instructions: "Run with the focused model.",
      model: "skill-model",
      effort: "high",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "focused-skill", task: "focus" },
          },
        ],
        usage: noUsage,
      },
      { text: "focused", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
    });

    await session.send("use focused skill");

    expect(llm.calls[0]?.model).toBe("main-model");
    expect(llm.calls[0]?.effort).toBeUndefined();
    expect(llm.calls[1]?.model).toBe("skill-model");
    expect(llm.calls[1]?.effort).toBe("high");
  });

  it("lets users invoke an enabled user-invocable skill with a slash command", async () => {
    const skill: Skill = {
      name: "direct-skill",
      description: "Use directly",
      execution: "inject",
      instructions: "Direct instructions for $ARGUMENTS",
      model: "skill-model",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([{ text: "direct done", toolCalls: [], usage: noUsage }]);
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
      onEvent: (event) => events.push(event),
    });

    await session.send("/direct-skill build this");

    expect(llm.calls[0]?.model).toBe("skill-model");
    expect(
      llm.calls[0]?.messages.some((m) =>
        agentMessageText(m.content).includes("Direct instructions for build this"),
      ),
    ).toBe(true);
    expect(events).toContainEqual({ type: "skill_started", skillName: "direct-skill" });
  });

  it("allows the host task runner to activate a host-routed skill", async () => {
    const skill: Skill = {
      name: "host-routed-skill",
      description: "Run from a deterministic host task",
      execution: "subagent",
      instructions: "HOST ROUTED INSTRUCTIONS",
      muvka: { stage: "script", roles: ["executor"], skillKind: "executor" },
      allowedTools: ["write_project_state"],
      disableModelInvocation: true,
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      { text: "host subagent done", toolCalls: [], usage: noUsage },
      { text: "host task done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(
      session.send("/host-routed-skill build this", {
        hostRoutedSkill: true,
        context: "PROJECT CONTEXT",
      }),
    ).resolves.toBe("host task done");
    expect(llm.calls[0]?.messages[0]?.content).toBe("PROJECT CONTEXT");
    expect(
      llm.calls[1]?.messages.some((m) =>
        agentMessageText(m.content).includes("host subagent done"),
      ),
    ).toBe(true);
  });

  it("does not directly invoke skills that opt out of user invocation", async () => {
    const skill: Skill = {
      name: "private-skill",
      description: "Private skill",
      execution: "inject",
      instructions: "PRIVATE INSTRUCTIONS",
      userInvocable: false,
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([{ text: "ordinary reply", toolCalls: [], usage: noUsage }]);
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
      onEvent: (event) => events.push(event),
    });

    await session.send("/private-skill build this");

    expect(llm.calls[0]?.model).toBe("main-model");
    expect(
      llm.calls[0]?.messages.some((m) =>
        agentMessageText(m.content).includes("PRIVATE INSTRUCTIONS"),
      ),
    ).toBe(false);
    expect(events.some((event) => event.type === "skill_started")).toBe(false);
  });

  it("rejects a direct slash skill at the same workflow boundary as invoke_skill", async () => {
    const skill: Skill = {
      name: "script-only",
      description: "Write script",
      execution: "inject",
      instructions: "MUST NOT BE INJECTED",
      muvka: { stage: "script", roles: ["executor"], skillKind: "executor" },
      allowedTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([{ text: "rejected safely", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(
      session.send("/script-only write", {
        surface: "production",
        scriptEpisodeId: "ep_1",
      }),
    ).resolves.toBe("rejected safely");
    expect(
      llm.calls[0]?.messages.some((message) =>
        agentMessageText(message.content).includes("wrong_stage"),
      ),
    ).toBe(true);
    expect(
      llm.calls[0]?.messages.some((message) =>
        agentMessageText(message.content).includes("MUST NOT BE INJECTED"),
      ),
    ).toBe(false);
  });

  it("invoke_skill (subagent) isolates skill messages from the main history", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "subagent",
      instructions: "SUBAGENT PROMPT",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "go" },
          },
        ],
        usage: noUsage,
      },
      { text: "subagent result text", toolCalls: [], usage: noUsage }, // 子 agent 调用
      { text: "all done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
      subagentModel: "subagent-model",
    });
    const reply = await session.send("run the skill");
    expect(reply).toBe("all done");
    expect(llm.calls[0]?.model).toBe("main-model");
    expect(llm.calls[1]?.model).toBe("subagent-model");
    expect(llm.calls[2]?.model).toBe("main-model");
    // 子 agent 自己的提示词绝不进入主历史。
    expect(
      session.history.some((m) => agentMessageText(m.content).includes("SUBAGENT PROMPT")),
    ).toBe(false);
    // 但它的结果通过 tool 消息回到了主历史。
    expect(
      session.history.some(
        (m) => m.role === "tool" && agentMessageText(m.content).includes("subagent result text"),
      ),
    ).toBe(true);
  });

  it("uses skill model and effort for isolated subagent skill calls", async () => {
    const skill: Skill = {
      name: "subagent-skill",
      description: "Use a dedicated subagent model",
      execution: "subagent",
      instructions: "SUBAGENT PROMPT",
      model: "skill-subagent-model",
      effort: "medium",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "subagent-skill", task: "go" },
          },
        ],
        usage: noUsage,
      },
      { text: "subagent result", toolCalls: [], usage: noUsage },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
      subagentModel: "default-subagent-model",
    });

    await session.send("run subagent skill");

    expect(llm.calls[0]?.model).toBe("main-model");
    expect(llm.calls[1]?.model).toBe("skill-subagent-model");
    expect(llm.calls[1]?.effort).toBe("medium");
    expect(llm.calls[2]?.model).toBe("main-model");
  });

  it("runs isolated skills through multiple restricted tool rounds", async () => {
    const skill: Skill = {
      name: "isolated-state-editor",
      description: "Read and update state in isolation",
      execution: "subagent",
      instructions: "Read assets, then write derived assets.",
      allowedTools: ["read_project_state", "write_project_state"],
      enabled: true,
      version: 1,
    };
    const stateCalls: string[] = [];
    const state: ProjectStateAccess = {
      ...fakeState(),
      read: async (kind) => {
        stateCalls.push(`read:${kind}`);
        return [{ id: "asset-1" }];
      },
      write: async (kind) => {
        stateCalls.push(`write:${kind}`);
        return { ok: true };
      },
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-1",
            name: "invoke_skill",
            arguments: { skill_name: skill.name, task: "edit state" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        reasoning: "The isolated editor needs to inspect assets before writing.",
        reasoningDetails: [
          {
            type: "text",
            text: "The isolated editor needs to inspect assets before writing.",
            signature: "isolated-sig",
          },
        ],
        toolCalls: [
          {
            id: "isolated-1",
            name: "read_project_state",
            arguments: { kind: "assets" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "isolated-2",
            name: "write_project_state",
            arguments: {
              kind: "derived_assets",
              action: "create",
              data: { baseAssetId: "asset-1", name: "variant" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "isolated complete", toolCalls: [], usage: noUsage },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state,
      model: "main-model",
      subagentModel: "subagent-model",
    });

    await expect(session.send("run isolated editor")).resolves.toBe("done");

    expect(llm.calls[1]?.tools.map((tool) => tool.name)).toEqual([
      "read_project_state",
      "write_project_state",
      "request_user_feedback",
      "invoke_skill",
    ]);
    expect(llm.calls[2]?.messages.some((message) => message.role === "tool")).toBe(true);
    expect(
      llm.calls[2]?.messages.find(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some((toolCall) => toolCall.id === "isolated-1"),
      )?.reasoning,
    ).toBe("The isolated editor needs to inspect assets before writing.");
    expect(
      llm.calls[2]?.messages.find(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some((toolCall) => toolCall.id === "isolated-1"),
      )?.reasoningDetails,
    ).toEqual([
      {
        type: "text",
        text: "The isolated editor needs to inspect assets before writing.",
        signature: "isolated-sig",
      },
    ]);
    expect(stateCalls).toEqual(["read:assets", "write:derived_assets"]);
    expect(
      session.history.some(
        (message) =>
          message.toolName === "read_project_state" || message.toolName === "write_project_state",
      ),
    ).toBe(false);
    expect(
      session.history.some(
        (message) =>
          message.role === "tool" &&
          agentMessageText(message.content).includes("isolated complete"),
      ),
    ).toBe(true);
  });

  it("blocks recursive isolated skill invocation without starting another subagent", async () => {
    const skill: Skill = {
      name: "recursive-skill",
      description: "Attempts to invoke itself",
      execution: "subagent",
      instructions: "Do not recursively invoke this skill.",
      allowedTools: ["invoke_skill"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "main-recursive",
            name: "invoke_skill",
            arguments: { skill_name: skill.name, task: "start" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "nested-recursive",
            name: "invoke_skill",
            arguments: { skill_name: skill.name, task: "repeat" },
          },
        ],
        usage: noUsage,
      },
      { text: "recursion blocked", toolCalls: [], usage: noUsage },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });

    await expect(session.send("run recursive skill")).resolves.toBe("done");

    expect(llm.calls).toHaveLength(4);
    expect(
      llm.calls[2]?.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "nested-recursive" &&
          agentMessageText(message.content).includes("skill_invocation_cycle"),
      ),
    ).toBe(true);
  });

  it("keeps subagent prompts isolated across consecutive main-agent turns", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "subagent",
      instructions: "SUBAGENT PROMPT",
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "go" },
          },
        ],
        usage: noUsage,
      },
      { text: "subagent private result", toolCalls: [], usage: noUsage },
      { text: "first done", toolCalls: [], usage: noUsage },
      { text: "second done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      model: "main-model",
      subagentModel: "subagent-model",
    });

    await expect(session.send("run the skill")).resolves.toBe("first done");
    await expect(session.send("continue")).resolves.toBe("second done");

    const secondMainCall = llm.calls[3]?.messages ?? [];
    expect(llm.calls.map((call) => call.model)).toEqual([
      "main-model",
      "subagent-model",
      "main-model",
      "main-model",
    ]);
    expect(
      secondMainCall.some((message) =>
        agentMessageText(message.content).includes("SUBAGENT PROMPT"),
      ),
    ).toBe(false);
    expect(
      secondMainCall.some((message) =>
        agentMessageText(message.content).includes("subagent private result"),
      ),
    ).toBe(true);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "run the skill" },
      { id: "history-2", role: "assistant", content: "first done" },
      { id: "history-3", role: "user", content: "continue" },
      { id: "history-4", role: "assistant", content: "second done" },
    ]);
  });

  it("resets skill tool policy across consecutive turns and skill changes", async () => {
    const readSkill: Skill = {
      name: "read-skill",
      description: "Read assets",
      execution: "inject",
      instructions: "Read assets.",
      allowedTools: ["read_project_state"],
      enabled: true,
      version: 1,
    };
    const generationSkill: Skill = {
      name: "generation-skill",
      description: "Queue generation",
      execution: "inject",
      instructions: "Queue an asset generation task.",
      allowedTools: ["create_generation_task"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "invoke-read",
            name: "invoke_skill",
            arguments: { skill_name: readSkill.name, task: "read" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "read",
            name: "read_project_state",
            arguments: { kind: "assets" },
          },
        ],
        usage: noUsage,
      },
      { text: "read done", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "write",
            name: "write_project_state",
            arguments: {
              kind: "creative_memory",
              action: "create",
              data: { kind: "note", content: "remember" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "write done", toolCalls: [], usage: noUsage },
      {
        text: "",
        toolCalls: [
          {
            id: "invoke-generation",
            name: "invoke_skill",
            arguments: { skill_name: generationSkill.name, task: "generate" },
          },
        ],
        usage: noUsage,
      },
      {
        text: "",
        toolCalls: [
          {
            id: "generate",
            name: "create_generation_task",
            arguments: {
              type: "asset_image_generation",
              relatedObject: { kind: "asset", id: "asset-1" },
              description: "Generate asset",
              payload: {},
            },
          },
        ],
        usage: noUsage,
      },
      { text: "generation done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([readSkill, generationSkill]),
      state: fakeState(),
    });

    await expect(session.send("read assets")).resolves.toBe("read done");
    await expect(session.send("save a note")).resolves.toBe("write done");
    await expect(session.send("generate asset")).resolves.toBe("generation done");

    expect(llm.calls[1]?.tools.map((tool) => tool.name)).toEqual([
      "read_project_state",
      "request_user_feedback",
      "invoke_skill",
    ]);
    expect(llm.calls[3]?.tools.map((tool) => tool.name)).toContain("write_project_state");
    expect(llm.calls[6]?.tools.map((tool) => tool.name)).toEqual([
      "create_generation_task",
      "request_user_feedback",
      "invoke_skill",
    ]);
  });

  it("injects the resolved workflow route before the first model call", async () => {
    const productionSkill: Skill = {
      name: "production-plan",
      description: "Plan production",
      execution: "inject",
      instructions: "Plan production.",
      muvka: {
        stage: "production",
        roles: ["planner", "executor"],
        skillKind: "planner",
        completion: "answer",
      },
      enabled: true,
      version: 1,
    };
    const scriptSkill: Skill = {
      name: "script-only",
      description: "Write script",
      execution: "inject",
      instructions: "Write script.",
      muvka: {
        stage: "script",
        roles: ["planner", "executor"],
        skillKind: "executor",
      },
      allowedTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([{ text: "routed", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([productionSkill, scriptSkill]),
      state: fakeState(),
    });

    await expect(
      session.send("plan this episode", { surface: "production", scriptEpisodeId: "ep_1" }),
    ).resolves.toBe("routed");

    const workflowMessage = llm.calls[0]?.messages.find((message) =>
      agentMessageText(message.content).includes("[Workflow route]"),
    );
    expect(workflowMessage).toMatchObject({ role: "user", systemInjected: true });
    expect(workflowMessage?.content).toContain("stage: production");
    expect(workflowMessage?.content).toContain("visibleSkills: production-plan");
    expect(workflowMessage?.content).not.toContain("script-only");
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "plan this episode" },
      { id: "history-2", role: "assistant", content: "routed" },
    ]);
  });

  it("blocks model-invoked skills that do not match the current workflow route", async () => {
    const scriptSkill: Skill = {
      name: "script-only",
      description: "Write script",
      execution: "inject",
      instructions: "Write script.",
      muvka: {
        stage: "script",
        roles: ["planner", "executor"],
        skillKind: "executor",
      },
      allowedTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const events: SessionEvent[] = [];
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "invoke-wrong-stage",
            name: "invoke_skill",
            arguments: { skill_name: "script-only", task: "write" },
          },
        ],
        usage: noUsage,
      },
      { text: "asked for the right production target", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([scriptSkill]),
      state: fakeState(),
    });
    session.subscribe((event) => events.push(event));

    await expect(
      session.send("make the production plan", { surface: "production", scriptEpisodeId: "ep_1" }),
    ).resolves.toBe("asked for the right production target");

    const toolMessage = llm.calls[1]?.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "invoke-wrong-stage",
    );
    expect(toolMessage?.content).toContain("wrong_stage");
    expect(events.some((event) => event.type === "skill_started")).toBe(false);
  });

  it("restores conversations without restoring a stale skill tool policy", async () => {
    const skill: Skill = {
      name: "read-skill",
      description: "Read assets",
      execution: "inject",
      instructions: "Read assets.",
      allowedTools: ["read_project_state"],
      enabled: true,
      version: 1,
    };
    const firstLlm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "invoke-read",
            name: "invoke_skill",
            arguments: { skill_name: skill.name, task: "read" },
          },
        ],
        usage: noUsage,
      },
      { text: "read done", toolCalls: [], usage: noUsage },
    ]);
    const first = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm: firstLlm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });
    await first.send("read assets");
    const saved = first.serialize();

    const restoredLlm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "write",
            name: "write_project_state",
            arguments: {
              kind: "creative_memory",
              data: { kind: "note", content: "restored" },
            },
          },
        ],
        usage: noUsage,
      },
      { text: "restored write done", toolCalls: [], usage: noUsage },
    ]);
    const restored = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm: restoredLlm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
    });
    restored.restore(saved.messages, saved.chunks);

    await expect(restored.send("write after restore")).resolves.toBe("restored write done");
    expect(restoredLlm.calls[0]?.tools.map((tool) => tool.name)).toContain("write_project_state");
  });

  it("compress() inserts instruction into live conversation then rebuilds", async () => {
    const llm = new FakeLlm([
      { text: "first reply", toolCalls: [], usage: noUsage },
      {
        text: "<topics>setup</topics>\n<summary>User said hi; agent replied.</summary>",
        toolCalls: [],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      keepRecent: 1,
      archiveChunk: async () => "/chunks/0001.md",
    });
    await session.send("hi");
    await session.compress();

    // 压缩调用看到的是原始历史，外加临时插入的压缩指令。
    const compressionCall = llm.calls[1]?.messages ?? [];
    expect(compressionCall.at(-1)?.content).toContain("MEMORY COMPRESSION MODE");

    // 历史重建为：system + 摘要 + 近期尾部。
    const history = session.history;
    expect(history[0]?.role).toBe("system");
    expect(history[1]?.compressedSummary).toBe(true);
    expect(history[1]?.content).toContain("User said hi");
    expect(session.archivedChunks).toHaveLength(1);
  });

  it("removes the temporary compression instruction if compression fails", async () => {
    const llm = new FakeLlm([{ text: "first reply", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      keepRecent: 1,
    });
    await session.send("hi");

    (session as unknown as { llm: LlmClient }).llm = {
      call: async () => {
        throw new Error("compression failed");
      },
    };

    await expect(session.compress()).rejects.toThrow("compression failed");

    expect(
      session.history.some((message) =>
        agentMessageText(message.content).includes("MEMORY COMPRESSION MODE"),
      ),
    ).toBe(false);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "hi" },
      { id: "history-2", role: "assistant", content: "first reply" },
    ]);
  });

  it("estimateTokens grows with content", () => {
    const small = estimateTokens([{ role: "user", content: "hi" }]);
    const big = estimateTokens([{ role: "user", content: "x".repeat(4000) }]);
    expect(big).toBeGreaterThan(small);
  });

  it("estimateTokens treats CJK characters as larger token weight than ASCII", () => {
    const ascii = estimateTokens([{ role: "user", content: "hello world" }]); // 11 个 ASCII 字符
    const cjk = estimateTokens([{ role: "user", content: "你好世界！这里是测试" }]); // 10 个全角字符，估算应更高
    expect(cjk).toBeGreaterThan(ascii);
  });

  it("parseTopics and parseSummary handle various formats robustly", () => {
    expect(parseTopics("<topics>a, b, c</topics>")).toBe("a, b, c");
    expect(parseSummary("<summary>sum</summary>")).toBe("sum");

    // 标签大小写不敏感。
    expect(parseTopics("<Topics>a, b, c</Topics>")).toBe("a, b, c");
    expect(parseSummary("<Summary>sum</Summary>")).toBe("sum");

    // 标签未闭合也能提取。
    expect(parseTopics("<topics>a, b, c<summary>sum</summary>")).toBe("a, b, c");
    expect(parseSummary("<summary>sum")).toBe("sum");

    // 兜底格式：`Topics:` 前缀，中文冒号同样适用。
    expect(parseTopics("Topics: a, b, c")).toBe("a, b, c");
    expect(parseTopics("主题: a, b, c")).toBe("a, b, c");
  });

  it("preserves streamed assistant text when a provider fails mid-response", async () => {
    const llm = new FailingStreamLlm();
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await expect(session.send("draft it")).rejects.toThrow("provider failed");

    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "draft it" },
      { id: "history-2", role: "assistant", content: "partial answer" },
    ]);
  });

  it("drops incomplete tool protocol but preserves the failed user turn", async () => {
    // 第 1 轮发出工具调用，第 2 轮直接爆炸（fixture 脚本耗尽）：不回滚的话历史会以 tool
    // 结果结尾而没有助手回复，这种顺序会被 provider 在之后每次调用里拒绝。
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    await expect(session.send("list assets")).rejects.toThrow("FakeLlm script exhausted");
    // 内部工具调用协议清掉，但用户这一轮的消息保留。
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "list assets" },
    ]);

    // 会话还能继续用，下一轮正常。
    (session as unknown as { llm: LlmClient }).llm = new FakeLlm([
      { text: "recovered", toolCalls: [], usage: noUsage },
    ]);
    await expect(session.send("try again")).resolves.toBe("recovered");
    expect(session.history.at(-1)?.content).toBe("recovered");
  });

  it("drops a tool-round preamble on rollback so an interrupted turn cannot claim uncommitted work", async () => {
    // 第 1 轮宣告要写入并调用一个中途失败的工具（代表被第二条消息打断的轮次）。写入从未提交，
    // 所以「I'll write the storyboard」这句开场白不能留下——否则转录会声称做过分镜表从未收到的工作。
    const llm = new FakeLlm([
      {
        text: "I'll write the storyboard table now.",
        toolCalls: [{ id: "c1", name: "explode", arguments: {} }],
        usage: noUsage,
      },
    ]);
    const registry = makeRegistry();
    registry.register({
      name: "explode",
      description: "Aborts mid-execution to simulate an interrupted tool round.",
      parameters: z.object({}),
      execute: () => {
        throw new DOMException("The agent turn was aborted", "AbortError");
      },
    });
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: registry,
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await expect(session.send("write the storyboard")).rejects.toThrow(/abort/i);

    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "write the storyboard" },
    ]);
  });

  it("aborts a turn via signal and keeps the submitted user message", async () => {
    const llm = new FakeLlm([{ text: "never used", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    const controller = new AbortController();
    controller.abort();
    await expect(session.send("hello", { signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(session.visibleHistory()).toEqual([{ id: "history-1", role: "user", content: "hello" }]);
    expect(llm.calls).toHaveLength(0); // 在调用 provider 之前就中止了
  });

  it("times out a hung provider call and keeps the submitted user message", async () => {
    class HangingLlm implements LlmClient {
      calls = 0;
      async call(): Promise<LlmResponse> {
        this.calls++;
        return new Promise(() => {
          // 模拟本地 provider 永不返回、也不理 abort。
        });
      }
    }
    const llm = new HangingLlm();
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      llmTimeoutMs: 5,
    });

    await expect(session.send("hello")).rejects.toThrow(/timed out/i);

    expect(llm.calls).toBe(1);
    expect(session.visibleHistory()).toEqual([{ id: "history-1", role: "user", content: "hello" }]);
  });

  it("keeps a slow but actively streaming call alive past the idle window", async () => {
    vi.useFakeTimers();
    try {
      class SlowStreamingLlm implements LlmClient {
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onTextDelta?: (text: string) => void },
        ): Promise<LlmResponse> {
          return new Promise((resolve) => {
            // 三次增量间隔 20 秒，每次都在 30 秒空闲窗口内；但整轮 60 秒会超过任何
            // 比它短的固定超时，所以这里固定的是「按空闲计」而不是「按时长计」。
            let tick = 0;
            const next = () => {
              tick += 1;
              handlers.onTextDelta?.(`chunk${tick} `);
              if (tick < 3) {
                setTimeout(next, 20_000);
              } else {
                resolve({ text: "chunk1 chunk2 chunk3 ", toolCalls: [], usage: noUsage });
              }
            };
            setTimeout(next, 20_000);
          });
        }
      }
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm: new SlowStreamingLlm(),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });

      const turn = session.send("hello");
      await vi.advanceTimersByTimeAsync(20_000 * 3 + 1_000);
      await expect(turn).resolves.toBe("chunk1 chunk2 chunk3 ");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the configured idle window for slow remote streaming calls", async () => {
    vi.useFakeTimers();
    try {
      class SlowRemoteLlm implements LlmClient {
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onTextDelta?: (text: string) => void },
        ): Promise<LlmResponse> {
          return new Promise((resolve) => {
            let tick = 0;
            const next = () => {
              tick += 1;
              handlers.onTextDelta?.(`chunk${tick} `);
              if (tick < 2) {
                setTimeout(next, 40_000);
              } else {
                resolve({ text: "chunk1 chunk2 ", toolCalls: [], usage: noUsage });
              }
            };
            setTimeout(next, 40_000);
          });
        }
      }
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm: new SlowRemoteLlm(),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
        llmIdleTimeoutMs: 60_000,
      });

      const turn = session.send("hello");
      await vi.advanceTimersByTimeAsync(40_000 * 2 + 1_000);
      await expect(turn).resolves.toBe("chunk1 chunk2 ");
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a stream that goes idle mid-generation", async () => {
    vi.useFakeTimers();
    try {
      class StallingLlm implements LlmClient {
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onTextDelta?: (text: string) => void },
        ): Promise<LlmResponse> {
          return new Promise(() => {
            // 先来一次增量，然后永久静默：模拟 provider 开始响应后卡住、Promise 永不 resolve。
            setTimeout(() => handlers.onTextDelta?.("partial "), 1_000);
          });
        }
      }
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm: new StallingLlm(),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });

      const turn = session.send("hello");
      const assertion = expect(turn).rejects.toThrow(/idle/i);
      // 空闲中止会在原步骤重试一次，重试再卡住才真正失败，所以要走满两个空闲窗口。
      await vi.advanceTimersByTimeAsync((1_000 + 30_000 + 1_000) * 2);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start the idle window before the first output (queued behind another request)", async () => {
    vi.useFakeTimers();
    try {
      class QueuedLlm implements LlmClient {
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onTextDelta?: (text: string) => void },
        ): Promise<LlmResponse> {
          return new Promise((resolve) => {
            // 单卡排队：首字节前静默 100 秒（远超 30 秒空闲窗口），随后正常输出。
            setTimeout(() => {
              handlers.onTextDelta?.("late ");
              resolve({ text: "late ", toolCalls: [], usage: noUsage });
            }, 100_000);
          });
        }
      }
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm: new QueuedLlm(),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });
      const turn = session.send("hello");
      await vi.advanceTimersByTimeAsync(101_000);
      await expect(turn).resolves.toBe("late ");
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats tool-call argument streaming as activity so a long tool call is not idle-aborted", async () => {
    vi.useFakeTimers();
    try {
      class ToolArgStreamingLlm implements LlmClient {
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onReasoningDelta?: (text: string) => void; onActivity?: () => void },
        ): Promise<LlmResponse> {
          return new Promise((resolve) => {
            // 推理块先出一次，之后只有工具参数在流（没有文本 / 推理增量），共 90 秒，每 20 秒一次活动。
            setTimeout(() => handlers.onReasoningDelta?.("think"), 1_000);
            let tick = 0;
            const next = () => {
              tick += 1;
              handlers.onActivity?.();
              if (tick < 5) setTimeout(next, 20_000);
              else resolve({ text: "wrote", toolCalls: [], usage: noUsage });
            };
            setTimeout(next, 20_000);
          });
        }
      }
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm: new ToolArgStreamingLlm(),
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });
      const turn = session.send("hello");
      await vi.advanceTimersByTimeAsync(110_000);
      await expect(turn).resolves.toBe("wrote");
    } finally {
      vi.useRealTimers();
    }
  });

  /** 第 n 次流式调用先吐一个增量再永久静默（触发空闲中止），其余次数按脚本返回。 */
  function idleThenScripted(script: Array<LlmResponse | "stall">) {
    const state = { calls: 0 };
    const llm: LlmClient = {
      async call(): Promise<LlmResponse> {
        throw new Error("expected the session to stream, not call");
      },
      stream(_input, handlers) {
        const step = script[state.calls++];
        if (step === undefined) return Promise.reject(new Error("script exhausted"));
        if (step === "stall") {
          return new Promise<LlmResponse>(() => {
            setTimeout(() => handlers.onTextDelta?.("partial "), 100);
          });
        }
        return Promise.resolve(step);
      },
    };
    return { llm, state };
  }

  it("classifies an idle stream abort as a retryable timeout and retries the same step once", async () => {
    vi.useFakeTimers();
    try {
      const { llm, state } = idleThenScripted([
        "stall",
        { text: "recovered", toolCalls: [], usage: noUsage },
      ]);
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm,
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });
      const turn = session.send("hello");
      await vi.advanceTimersByTimeAsync(40_000);
      await expect(turn).resolves.toBe("recovered");
      expect(state.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a timeout-coded LlmExecutionError when the retry also goes idle", async () => {
    vi.useFakeTimers();
    try {
      const { llm, state } = idleThenScripted(["stall", "stall"]);
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm,
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });
      const turn = session.send("hello");
      const assertion = expect(turn).rejects.toMatchObject({
        name: "LlmExecutionError",
        code: "timeout",
      });
      await vi.advanceTimersByTimeAsync(80_000);
      await assertion;
      expect(state.calls).toBe(2);
      await expect(turn).rejects.toBeInstanceOf(LlmExecutionError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry an idle abort once the turn has written project state", async () => {
    vi.useFakeTimers();
    try {
      const { llm, state } = idleThenScripted([
        {
          text: "",
          toolCalls: [
            {
              id: "w1",
              name: "write_project_state",
              arguments: { kind: "assets", data: { name: "hero" } },
            },
          ],
          usage: noUsage,
        },
        "stall",
        { text: "must not be reached", toolCalls: [], usage: noUsage },
      ]);
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm,
        tools: makeRegistry(),
        skills: fakeSkills([]),
        state: fakeState(),
      });
      const turn = session.send("write something");
      const assertion = expect(turn).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(40_000);
      await assertion;
      expect(state.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 对应 docs/fixlog/2026-10-07-story-stream-idle.md；工具循环真实执行，只有模型传输与时钟替代。
  it.each(["slow_tool", "queued_next_call"])(
    "regression: 故事骨架跨轮等待 %s 被上一轮空闲计时中止（2026-10-07）",
    async (branch) => {
      vi.useFakeTimers();
      try {
        let calls = 0;
        const writes: unknown[] = [];
        const skill: Skill = {
          name: "story-skeleton",
          description: "Build skeleton",
          execution: "subagent",
          instructions: "Read then save skeleton",
          enabled: true,
          version: 1,
          allowedTools: ["read_project_state", "write_project_state"],
          requiredTools: ["write_project_state"],
          completion: "tool_commit",
        };
        const llm: LlmClient = {
          async call() {
            throw new Error("expected stream");
          },
          async stream(_input, handlers) {
            calls++;
            if (calls === 1) {
              handlers.onReasoningDelta?.("read first");
              return {
                text: "",
                toolCalls: [
                  { id: "r", name: "read_project_state", arguments: { kind: "chapter_events" } },
                ],
                usage: noUsage,
              };
            }
            if (calls === 2) {
              if (branch === "queued_next_call")
                await new Promise((resolve) => setTimeout(resolve, 130_000));
              handlers.onActivity?.();
              return {
                text: "",
                toolCalls: [
                  {
                    id: "w",
                    name: "write_project_state",
                    arguments: {
                      kind: "script_workspace",
                      action: "upsert",
                      data: { kind: "skeleton", content: "完整骨架" },
                    },
                  },
                ],
                usage: noUsage,
              };
            }
            return { text: "已保存", toolCalls: [], usage: noUsage };
          },
        };
        const session = new AgentSession({
          sessionId: "s1",
          projectId: "p1",
          prompt: makePrompt(),
          llm,
          tools: makeRegistry(),
          skills: fakeSkills([skill]),
          llmIdleTimeoutMs: 120_000,
          model: "lmstudio::Qwen3.8-27B-FP8",
          state: {
            ...fakeState(),
            read: async () => {
              if (branch === "slow_tool")
                await new Promise((resolve) => setTimeout(resolve, 130_000));
              return { events: [] };
            },
            write: async (_kind, data) => {
              writes.push(data);
              return { ok: true };
            },
          },
        });
        const turn = session.send("/story-skeleton 生成故事骨架");
        const assertion = expect(turn).resolves.toBe("已保存");
        void assertion.catch(() => {});
        await vi.advanceTimersByTimeAsync(131_000);
        await assertion;
        expect(writes).toEqual([{ kind: "skeleton", content: "完整骨架" }]);
        expect(calls).toBe(3);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("streams isolated-skill subagent calls so a slow-but-alive run isn't killed by idle timeout", async () => {
    vi.useFakeTimers();
    try {
      const skill: Skill = {
        name: "story-skeleton",
        description: "Build story skeleton",
        execution: "subagent",
        instructions: "SUBAGENT PROMPT",
        enabled: true,
        version: 1,
      };
      class SlowStreamingSubagentLlm implements LlmClient {
        streamCalls = 0;
        async call(): Promise<LlmResponse> {
          throw new Error("expected the session to stream, not call");
        }
        stream(
          _input: LlmCallInput,
          handlers: { onTextDelta?: (text: string) => void },
        ): Promise<LlmResponse> {
          this.streamCalls++;
          if (this.streamCalls === 1) {
            // 主轮决定调用技能，立即返回。
            return Promise.resolve({
              text: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "invoke_skill",
                  arguments: { skill_name: "story-skeleton", task: "go" },
                },
              ],
              usage: noUsage,
            });
          }
          if (this.streamCalls === 2) {
            // 隔离子 agent 自己的慢生成：三次增量，间隔 20 秒。
            return new Promise((resolve) => {
              let tick = 0;
              const next = () => {
                tick += 1;
                handlers.onTextDelta?.(`chunk${tick} `);
                if (tick < 3) {
                  setTimeout(next, 20_000);
                } else {
                  resolve({ text: "done", toolCalls: [], usage: noUsage });
                }
              };
              setTimeout(next, 20_000);
            });
          }
          // 第三次流式调用：工具结果回灌后主轮的收尾回复，立即返回且不带工具调用。
          return Promise.resolve({ text: "已完成", toolCalls: [], usage: noUsage });
        }
      }
      const llm = new SlowStreamingSubagentLlm();
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "p1",
        prompt: makePrompt(),
        llm,
        tools: makeRegistry(),
        skills: fakeSkills([skill]),
        state: fakeState(),
      });

      const turn = session.send("run the skill");
      await vi.advanceTimersByTimeAsync(20_000 * 3 + 1_000);
      await turn;

      expect(llm.streamCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a hung subagent provider call and rolls back the turn", async () => {
    const skill: Skill = {
      name: "story-skeleton",
      description: "Build story skeleton",
      execution: "subagent",
      instructions: "SUBAGENT PROMPT",
      enabled: true,
      version: 1,
    };
    class HangingSubagentLlm implements LlmClient {
      calls = 0;
      async call(): Promise<LlmResponse> {
        this.calls++;
        if (this.calls === 1) {
          return {
            text: "",
            toolCalls: [
              {
                id: "c1",
                name: "invoke_skill",
                arguments: { skill_name: "story-skeleton", task: "go" },
              },
            ],
            usage: noUsage,
          };
        }
        return new Promise(() => {
          // 模拟子 agent 的 provider 请求永不返回。
        });
      }
    }
    const llm = new HangingSubagentLlm();
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      llmTimeoutMs: 5,
    });

    await expect(session.send("run the skill")).rejects.toThrow(/timed out/i);

    expect(llm.calls).toBe(2);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "run the skill" },
    ]);
  });

  it("releases a hung provider call immediately when the turn is aborted", async () => {
    class HangingLlm implements LlmClient {
      calls = 0;
      async call(): Promise<LlmResponse> {
        this.calls++;
        return new Promise(() => {
          // 模拟忽略 abort 的本地 provider。
        });
      }
    }
    const llm = new HangingLlm();
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      llmTimeoutMs: 60_000,
    });
    const controller = new AbortController();
    const turn = session.send("hello", { signal: controller.signal });

    setTimeout(() => controller.abort(), 5);

    await expect(turn).rejects.toThrow(/abort/i);
    expect(llm.calls).toBe(1);
    expect(session.visibleHistory()).toEqual([{ id: "history-1", role: "user", content: "hello" }]);
  });

  it("aborts idle prewarm before starting a user turn", async () => {
    let calls = 0;
    let firstCallStarted!: () => void;
    const firstCall = new Promise<void>((resolve) => {
      firstCallStarted = resolve;
    });
    const llm: LlmClient = {
      call: async (input) => {
        calls++;
        if (calls === 1) {
          firstCallStarted();
          return new Promise(() => {
            // 模拟卡住的空闲预热请求。
          });
        }
        expect(
          input.messages.some((message) =>
            agentMessageText(message.content).includes("pre-warm ping"),
          ),
        ).toBe(false);
        return { text: "ready", toolCalls: [], usage: noUsage };
      },
    };
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      llmTimeoutMs: 60_000,
    });

    const idle = session.idleMaintain();
    await firstCall;

    await expect(session.send("hi")).resolves.toBe("ready");
    await idle;

    expect(calls).toBe(2);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "hi" },
      { id: "history-2", role: "assistant", content: "ready" },
    ]);
  });

  it("emits a structured user question and pauses the turn", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "q1",
            name: "request_user_feedback",
            arguments: {
              question: "Which script workspace should I build first?",
              choices: [
                { label: "Story skeleton", value: "story-skeleton" },
                { label: "Adaptation strategy", value: "adaptation-strategy" },
              ],
            },
          },
        ],
        usage: noUsage,
      },
      { text: "should not be called until the user answers", toolCalls: [], usage: noUsage },
    ]);
    const questions: unknown[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      onEvent: (event) => {
        if (event.type === "user_question") questions.push(event.question);
      },
    });

    const reply = await session.send("make a script");

    expect(reply).toBe("");
    expect(llm.calls).toHaveLength(1);
    expect(questions).toEqual([
      {
        id: "q1",
        question: "Which script workspace should I build first?",
        choices: [
          { label: "Story skeleton", value: "story-skeleton" },
          { label: "Adaptation strategy", value: "adaptation-strategy" },
        ],
      },
    ]);
  });

  it("exports user-visible chat history without system messages", async () => {
    const llm = new FakeLlm([{ text: "hello!", toolCalls: [], usage: noUsage }]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    await session.send("hi");

    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "hi" },
      { id: "history-2", role: "assistant", content: "hello!" },
    ]);
  });

  it("preserves visible history when restoring across frozen prompt changes", async () => {
    const oldPrompt = makePrompt();
    const newPrompt = new FrozenPrompt({
      rolePrompt: "You are the main creative agent.",
      basePrompt: "Follow the updated rules.",
      skillsIndex: [{ name: "story-skeleton", description: "Build story skeleton" }],
    });
    const llm = new FakeLlm([]);
    const session = new AgentSession({
      sessionId: "s2",
      projectId: "p1",
      prompt: newPrompt,
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    session.restoreReplacingSystemPrompt(
      [
        { role: "system", content: oldPrompt.text },
        { role: "user", content: "old question" },
        { role: "assistant", content: "old answer" },
      ],
      [],
    );

    expect(session.serialize().messages[0]).toEqual({
      role: "system",
      content: newPrompt.text,
    });
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "old question" },
      { id: "history-2", role: "assistant", content: "old answer" },
    ]);
  });

  it("restoreWithRunId recovers session for a production run", () => {
    const llm = new FakeLlm([]);
    const session = new AgentSession({
      sessionId: "s_run",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    session.restoreWithRunId(
      "run_42",
      [
        { role: "system", content: makePrompt().text },
        { role: "user", content: "Start the production run" },
        { role: "assistant", content: "Run started with plan 1" },
      ],
      [],
    );

    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "Start the production run" },
      { id: "history-2", role: "assistant", content: "Run started with plan 1" },
    ]);
    expect(session.history[0]?.role).toBe("system");
    expect(session.history[0]?.content).toBe(makePrompt().text);
  });

  it("restoreWithRunId replaces the system prompt when it differs", () => {
    const oldPrompt = makePrompt();
    const newPrompt = new FrozenPrompt({
      rolePrompt: "You are the production agent.",
      basePrompt: "Execute production runs.",
      skillsIndex: [],
    });
    const llm = new FakeLlm([]);
    const session = new AgentSession({
      sessionId: "s_run2",
      projectId: "p1",
      prompt: newPrompt,
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    session.restoreWithRunId(
      "run_99",
      [
        { role: "system", content: oldPrompt.text },
        { role: "user", content: "old context" },
      ],
      [],
    );

    expect(session.serialize().messages[0]?.content).toBe(newPrompt.text);
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "old context" },
    ]);
  });

  it("restoreWithRunId preserves visible history after resumption", () => {
    const llm = new FakeLlm([]);
    const session = new AgentSession({
      sessionId: "s_run3",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    session.restoreWithRunId(
      "run_77",
      [
        { role: "system", content: makePrompt().text },
        { role: "user", content: "Step 1" },
        { role: "assistant", content: "Done step 1" },
        { role: "user", content: "Step 2" },
        { role: "assistant", content: "Done step 2" },
      ],
      [],
    );

    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "Step 1" },
      { id: "history-2", role: "assistant", content: "Done step 1" },
      { id: "history-3", role: "user", content: "Step 2" },
      { id: "history-4", role: "assistant", content: "Done step 2" },
    ]);
  });

  it("rejects restoreWithRunId when messages do not start with a system prompt", () => {
    const session = new AgentSession({
      sessionId: "s_fail",
      projectId: "p1",
      prompt: makePrompt(),
      llm: new FakeLlm([]),
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    expect(() =>
      session.restoreWithRunId("run_1", [{ role: "user", content: "Missing system prompt" }], []),
    ).toThrow("Restored history must start with a system prompt");
  });

  it("rejects an invoked skill whose declared tool is not registered", async () => {
    const invalidSkill: Skill = {
      name: "invalid-skill",
      description: "Uses a missing tool",
      execution: "inject",
      instructions: "Call the missing tool.",
      allowedTools: ["missing_tool"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "invalid-skill", task: "run it" },
          },
        ],
        usage: noUsage,
      },
      { text: "contract rejected", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([invalidSkill]),
      state: fakeState(),
    });

    await expect(session.send("run invalid skill")).resolves.toBe("contract rejected");

    expect(
      session.history.find((message) => message.role === "tool" && message.toolCallId === "c1")
        ?.content,
    ).toContain("invalid_skill_tool_contract:invalid-skill");
    expect(
      session.history.some(
        (message) =>
          message.systemInjected &&
          agentMessageText(message.content).includes("Call the missing tool."),
      ),
    ).toBe(false);
  });
});

describe("regression: 技能注入生命周期不稳定（20260701-提示词与技能注入稳定性）", () => {
  const skeletonSkill: Skill = {
    name: "story-skeleton",
    description: "Build story skeleton",
    execution: "inject",
    instructions: "SKELETON INSTRUCTIONS",
    enabled: true,
    version: 1,
  };
  const planSkill: Skill = {
    name: "director-plan",
    description: "Build director plan",
    execution: "inject",
    instructions: "DIRECTOR PLAN INSTRUCTIONS",
    enabled: true,
    version: 1,
  };

  it("同轮先激活技能再提问暂停时，技能指令必须已进入历史，等待用户回答", async () => {
    // 原始失败：invoke_skill 返回"instructions expanded"后同轮出现用户提问，
    // turn 提前返回，注入停留在 pendingInjections——历史里只有"已展开"的声明，
    // 指令本体缺失，并会在之后某个无关轮次中途冒出来。
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build it" },
          },
          {
            id: "q1",
            name: "request_user_feedback",
            arguments: {
              question: "先从哪一集开始？",
              choices: [{ label: "EP01", value: "ep01" }],
            },
          },
        ],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skeletonSkill]),
      state: fakeState(),
    });

    await expect(session.send("make a skeleton")).resolves.toBe("");

    const injected = session.history.filter((message) =>
      agentMessageText(message.content).includes("SKELETON INSTRUCTIONS"),
    );
    expect(injected).toHaveLength(1);
    expect(injected[0]?.systemInjected).toBe(true);
  });

  /** 一个只读工具轮：参数各不相同，绕开「连续相同调用」的指纹停滞检测。 */
  function readRound(n: number, text = "", usage = noUsage): LlmResponse {
    return {
      text,
      toolCalls: [
        { id: `r${n}`, name: "read_project_state", arguments: { kind: "assets", query: { n } } },
      ],
      usage,
    };
  }

  it("连续 3 个工具轮既无成功写入也无新文本时停止，并给出可读原因", async () => {
    const llm = new FakeLlm([
      readRound(1),
      readRound(2),
      readRound(3),
      { text: "整理已有进展", toolCalls: [], usage: noUsage },
      { text: "must not be reached", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await expect(session.send("干点事")).resolves.toBe("整理已有进展");

    // 3 个空转轮 + 1 次无工具收尾，第 4 个只读轮没有机会发生。
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls[3]?.tools).toEqual([]);
    const notice = session.history.find(
      (m) => m.systemInjected && agentMessageText(m.content).includes("no progress"),
    );
    expect(notice).toBeDefined();
  });

  it("有新文本或成功写入的轮次会重置无进展计数", async () => {
    const llm = new FakeLlm([
      readRound(1),
      readRound(2),
      readRound(3, "我先看了一圈，下面开始整理。"),
      readRound(4),
      readRound(5),
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });

    await expect(session.send("干点事")).resolves.toBe("done");
    expect(llm.calls).toHaveLength(6);
  });

  it("输入与输出合计 token 超过会话上限时停止并说明原因", async () => {
    const llm = new FakeLlm([
      readRound(1, "", { promptTokens: 80, completionTokens: 30 }),
      { text: "must not be reached", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      maxTotalTokens: 100,
    });

    await expect(session.send("干点事")).rejects.toMatchObject({
      name: "LlmExecutionError",
      code: "budget_exhausted",
      message: expect.stringMatching(/total token/i),
    });
    expect(llm.calls).toHaveLength(1);
  });

  it("停滞打断时未冲刷的注入不得泄漏到下一轮对话中途", async () => {
    // 原始失败：连续两轮相同 invoke_skill 触发停滞 break，第二次注入仍在队列；
    // 下一个用户轮次的第一个工具轮之后，这份过期技能指令被冲刷进完全无关的
    // 对话中——表现为"技能指令随机出现/不生效"。
    const invokeRound = {
      text: "",
      toolCalls: [
        {
          id: "c1",
          name: "invoke_skill",
          arguments: { skill_name: "story-skeleton", task: "build it" },
        },
      ],
      usage: noUsage,
    };
    const llm = new FakeLlm([
      invokeRound,
      { ...invokeRound, toolCalls: [{ ...invokeRound.toolCalls[0]!, id: "c2" }] },
      // 停滞 break 后的无工具收尾
      { text: "stalled but finished", toolCalls: [], usage: noUsage },
      // 下一轮：一个普通工具轮 + 收尾——过期注入曾在这里冒出
      {
        text: "",
        toolCalls: [{ id: "c3", name: "read_project_state", arguments: { kind: "assets" } }],
        usage: noUsage,
      },
      { text: "unrelated answer", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skeletonSkill]),
      state: fakeState(),
    });

    await session.send("make a skeleton");
    await session.send("列出资产");

    const injected = session.history.filter((message) =>
      agentMessageText(message.content).includes("SKELETON INSTRUCTIONS"),
    );
    // 只保留第一次正常冲刷的那份；停滞轮排队的第二份必须随 turn 结束丢弃。
    expect(injected).toHaveLength(1);
  });

  it("同一轮内第二个 inject 技能激活被拒绝，避免双份指令混注与工具策略互踩", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build skeleton" },
          },
          {
            id: "c2",
            name: "invoke_skill",
            arguments: { skill_name: "director-plan", task: "build plan" },
          },
        ],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skeletonSkill, planSkill]),
      state: fakeState(),
    });

    await expect(session.send("skeleton and plan")).resolves.toBe("done");

    const secondResult = session.history.find(
      (message) => message.role === "tool" && message.toolCallId === "c2",
    );
    expect(secondResult?.content).toContain("skill_injection_pending");
    expect(
      session.history.filter((message) =>
        agentMessageText(message.content).includes("SKELETON INSTRUCTIONS"),
      ),
    ).toHaveLength(1);
    expect(
      session.history.some((message) =>
        agentMessageText(message.content).includes("DIRECTOR PLAN INSTRUCTIONS"),
      ),
    ).toBe(false);
  });

  it("同一轮内第二个 inject 技能激活被拒绝后，下一轮普通对话不受残留影响", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build skeleton" },
          },
          {
            id: "c2",
            name: "invoke_skill",
            arguments: { skill_name: "director-plan", task: "build plan" },
          },
        ],
        usage: noUsage,
      },
      { text: "done", toolCalls: [], usage: noUsage },
      { text: "next turn answer", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skeletonSkill, planSkill]),
      state: fakeState(),
    });

    await session.send("skeleton and plan");
    await session.send("anything else");

    const skillInstructionsAcrossTurns = session.history.filter(
      (message) =>
        agentMessageText(message.content).includes("SKELETON INSTRUCTIONS") ||
        agentMessageText(message.content).includes("DIRECTOR PLAN INSTRUCTIONS"),
    );
    expect(skillInstructionsAcrossTurns).toHaveLength(1);
    const lastAssistant = session.history[session.history.length - 1];
    expect(lastAssistant?.content).toBe("next turn answer");
  });
});

describe("regression: 停滞催促后继续，不抛 stalled（2026-10-10-生成任务不停止与来源锁定）", () => {
  const writeSkill: Skill = {
    name: "story-skeleton",
    description: "Build story skeleton",
    execution: "inject",
    instructions: "SKELETON INSTRUCTIONS",
    allowedTools: ["read_project_state", "write_project_state"],
    requiredTools: ["write_project_state"],
    completion: "tool_commit",
    enabled: true,
    version: 1,
  };

  it("必需工具未满足时重复同样调用改为催促并继续，直到成功写入", async () => {
    const repeatRead = {
      text: "",
      toolCalls: [{ id: "r1", name: "read_project_state", arguments: { kind: "assets" } }],
      usage: noUsage,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "c1",
            name: "invoke_skill",
            arguments: { skill_name: "story-skeleton", task: "build it" },
          },
        ],
        usage: noUsage,
      },
      repeatRead,
      { ...repeatRead, toolCalls: [{ ...repeatRead.toolCalls[0]!, id: "r2" }] },
      { ...repeatRead, toolCalls: [{ ...repeatRead.toolCalls[0]!, id: "r3" }] },
      {
        text: "",
        toolCalls: [
          {
            id: "w1",
            name: "write_project_state",
            arguments: { kind: "script_workspace", data: { kind: "skeleton", content: "骨架" } },
          },
        ],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([writeSkill]),
      state: fakeState(),
      maxToolRounds: 4,
      stallPauseMs: 0,
    });

    // 旧实现在第 3 轮指纹重复且缺必需工具时抛 stalled；新实现催促后继续，
    // 且停滞轮不消耗轮次（maxToolRounds=3 内完成写入）。
    await expect(session.send("make a skeleton")).resolves.toBe("已完成并保存。");
    const stallNudges = session.history.filter(
      (m) =>
        m.systemInjected &&
        agentMessageText(m.content).includes("repeated the exact same tool call"),
    );
    expect(stallNudges.length).toBeGreaterThanOrEqual(1);
  });
});

describe("regression: 当前智能体跨页面委托服务端改提示词并出图（2026-10-20）", () => {
  // 复盘：docs/fixlog/2026-10-20-agent-server-prompt-delegation.md。
  it.each([false, true])("小说页续问不中断服务委托，scenario=%s", async (withScenario) => {
    const calls: string[] = [];
    const state = fakeState();
    state.generateObjectPrompt = async () => {
      calls.push("prompt");
      return { taskId: "prompt-1", state: "pending" };
    };
    state.read = async () => {
      calls.push("read");
      return [{ id: "prompt-1", state: "succeeded" }];
    };
    state.createTask = async () => {
      calls.push("image");
      return { taskId: "image-1", state: "pending" };
    };
    const llm = new FakeLlm([
      {
        text: "",
        usage: noUsage,
        toolCalls: [
          {
            id: "prompt",
            name: "generate_object_prompt",
            arguments: { target: { kind: "asset", id: "linwan" }, mode: "regenerate" },
          },
        ],
      },
      {
        text: "",
        usage: noUsage,
        toolCalls: [
          {
            id: "read",
            name: "read_project_state",
            arguments: { kind: "tasks", query: { ids: ["prompt-1"] } },
          },
        ],
      },
      {
        text: "",
        usage: noUsage,
        toolCalls: [
          {
            id: "image",
            name: "create_generation_task",
            arguments: {
              type: "asset_image_generation",
              relatedObject: { kind: "asset", id: "linwan" },
            },
          },
        ],
      },
      { text: "已提交林晚主卡生成。", usage: noUsage, toolCalls: [] },
    ]);
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "delegation",
      projectId: "p1",
      model: "mock::text",
      prompt: makePrompt(),
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state,
      llm,
      onEvent: (event) => events.push(event),
      scenarioModel: withScenario
        ? {
            objectGraph: { objects: ["asset"], relations: [] },
            stageGraph: {
              nodes: [
                {
                  id: "asset_design",
                  type: "generate",
                  label: "Asset design",
                  inputObjects: [],
                  outputObjects: ["asset"],
                  actions: ["generate_prompt", "generate_media"],
                  reviewGateId: null,
                  parallel: false,
                  when: null,
                },
              ],
              edges: [],
            },
            capabilityBindings: [
              {
                nodeId: "asset_design",
                skillSlots: [],
                taskTypes: ["prompt_generation", "asset_image_generation"],
                providerKinds: ["text", "image"],
              },
            ],
            reviewGates: [],
          }
        : null,
    });
    await session.send("只修林晚这张主卡，其余不变", { surface: "novel" });
    expect(calls).toEqual(["prompt", "read", "image"]);
    expect(events.filter((event) => event.type === "workflow_route")).toMatchObject([
      { route: { stage: "novel" } },
    ]);
    expect(
      events.filter((event) => event.type === "tool_result").map((event) => event.result),
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ error: expect.anything() })]));
  });
});

describe("D-1001 回合内引导（takeSteering）", () => {
  const readCall = (id: string, kind = "assets"): LlmResponse => ({
    text: "",
    toolCalls: [{ id, name: "read_project_state", arguments: { kind } }],
    usage: noUsage,
  });

  function steerSession(llm: LlmClient, events: SessionEvent[] = []) {
    return new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      stallPauseMs: 0,
      onEvent: (event) => events.push(event),
    });
  }

  /** 去掉缓存标记后逐条比较：断点位置每次请求都会滚动，不属于前缀内容。 */
  const stripMarkers = (messages: readonly AgentMessage[]) =>
    messages.map(({ cacheMarker: _marker, ...rest }) => rest);

  it("工具轮之后注入引导：前缀逐条深等，引导是尾部真实 user 并带缓存断点，system 与工具表不变", async () => {
    const llm = new FakeLlm([readCall("c1"), { text: "done", toolCalls: [], usage: noUsage }]);
    const events: SessionEvent[] = [];
    const session = steerSession(llm, events);
    let taken = 0;
    await session.send("list assets", {
      takeSteering: () => {
        taken++;
        return taken === 1 ? [{ id: "aqi_1", text: "改成竖屏" }] : [];
      },
    });
    const first = llm.calls[0]?.messages ?? [];
    const second = llm.calls[1]?.messages ?? [];
    expect(stripMarkers(second.slice(0, first.length))).toEqual(stripMarkers(first));
    const tail = second.at(-1);
    expect(tail).toMatchObject({ role: "user", content: "改成竖屏", steerId: "aqi_1" });
    expect(tail?.systemInjected).toBeUndefined();
    expect(tail?.turnId).toBeTruthy();
    expect(tail?.cacheMarker).toBe(true);
    expect(second.at(-2)?.role).toBe("tool");
    expect(llm.calls[1]?.system).toBe(llm.calls[0]?.system);
    expect(llm.calls[1]?.tools).toEqual(llm.calls[0]?.tools);
    expect(events.filter((event) => event.type === "steer_injected")).toEqual([
      { type: "steer_injected", items: [{ id: "aqi_1", text: "改成竖屏" }] },
    ]);
  });

  it("首次模型调用前不调用 takeSteering；轮首用户消息带 turnId 且无 steerId", async () => {
    const llm = new FakeLlm([{ text: "hi", toolCalls: [], usage: noUsage }]);
    const session = steerSession(llm);
    const takeSteering = vi.fn(() => []);
    await session.send("hello", { turnId: "turn-A", takeSteering });
    expect(takeSteering).not.toHaveBeenCalled();
    const head = session.history.find((m) => m.role === "user" && !m.systemInjected);
    expect(head).toMatchObject({ role: "user", content: "hello", turnId: "turn-A" });
    expect(head?.steerId).toBeUndefined();
  });

  it("tool_commit 完成时不消费引导", async () => {
    const skill: Skill = {
      name: "commit-skill",
      description: "Commit structured state",
      execution: "inject",
      completion: "tool_commit",
      instructions: "Commit through write_project_state.",
      allowedTools: ["write_project_state"],
      requiredTools: ["write_project_state"],
      enabled: true,
      version: 1,
    };
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "w1",
            name: "write_project_state",
            arguments: {
              kind: "script_workspace",
              action: "upsert",
              data: { kind: "skeleton", content: "done" },
            },
          },
        ],
        usage: noUsage,
      },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([skill]),
      state: fakeState(),
      stallPauseMs: 0,
    });
    const takeSteering = vi.fn(() => [{ id: "aqi_x", text: "不该被吞" }]);
    const reply = await session.send("/commit-skill save it", { takeSteering });
    expect(reply).toBe("已完成并保存。");
    expect(takeSteering).not.toHaveBeenCalled();
    expect(session.history.some((m) => m.steerId)).toBe(false);
  });

  it("停滞重试分支与收尾调用前都会注入引导", async () => {
    const llm = new FakeLlm([
      readCall("c1"),
      readCall("c2"),
      { text: "收尾", toolCalls: [], usage: noUsage },
    ]);
    const session = steerSession(llm);
    const queue = [[], [{ id: "aqi_s", text: "换个角度" }]];
    await session.send("inspect", { takeSteering: () => queue.shift() ?? [] });
    const finalCall = llm.calls.at(-1)?.messages ?? [];
    expect(finalCall.some((m) => m.steerId === "aqi_s")).toBe(true);
    expect(finalCall.at(-1)).toMatchObject({ role: "user", steerId: "aqi_s" });
  });

  it("引导注入后下一次模型调用失败：回滚保留引导与已确认的工具轮、用户消息", async () => {
    const llm = new FakeLlm([readCall("c1")]);
    const session = steerSession(llm);
    let n = 0;
    await expect(
      session.send("go", {
        takeSteering: () => (++n === 1 ? [{ id: "aqi_r", text: "补充" }] : []),
      }),
    ).rejects.toThrow("FakeLlm script exhausted");
    const roles = session.history.filter((m) => m.role !== "system" && !m.systemInjected);
    expect(roles.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(roles.at(-1)).toMatchObject({ content: "补充", steerId: "aqi_r" });
  });

  it("takeSteering 抛错不影响回合完成", async () => {
    const llm = new FakeLlm([readCall("c1"), { text: "ok", toolCalls: [], usage: noUsage }]);
    const session = steerSession(llm);
    await expect(
      session.send("go", {
        takeSteering: () => {
          throw new Error("db down");
        },
      }),
    ).resolves.toBe("ok");
  });
});

describe("D-1003 压缩事件", () => {
  const summaryReply: LlmResponse = {
    text: "<topics>t</topics>\n<summary>摘要</summary>",
    toolCalls: [],
    usage: noUsage,
  };

  it("超阈值先发 compression_started 再发 compressed；未超阈值都不发", async () => {
    const events: SessionEvent[] = [];
    const llm = new FakeLlm([
      { text: "r1", toolCalls: [], usage: noUsage },
      summaryReply,
      { text: "r2", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
      keepRecent: 1,
      compressionThreshold: 1_000_000,
      onEvent: (event) => events.push(event),
    });
    await session.send("hi");
    expect(events.some((e) => e.type === "compression_started" || e.type === "compressed")).toBe(
      false,
    );
    (session as unknown as { compressionThreshold: number }).compressionThreshold = 1;
    await session.send("again");
    const types = events.map((e) => e.type);
    const started = types.indexOf("compression_started");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("compressed")).toBeGreaterThan(started);
  });
});

describe("D-1008 truncateBeforeTurn", () => {
  it("截到轮次首条之前、清 pendingApproval，返回被截轮次；回合进行中抛 agent_turn_busy", async () => {
    const llm = new FakeLlm([
      { text: "a1", toolCalls: [], usage: noUsage },
      { text: "a2", toolCalls: [], usage: noUsage },
      { text: "a3", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    await session.send("q1", { turnId: "t1" });
    await session.send("q2", { turnId: "t2" });
    await session.send("q3", { turnId: "t3" });
    (session as unknown as { pendingApproval: unknown }).pendingApproval = { turnId: "t3" };
    const result = session.truncateBeforeTurn("t2");
    expect(result).toEqual({ removedTurnIds: ["t2", "t3"] });
    expect(
      session.history.filter((m) => m.role === "user" && !m.systemInjected).map((m) => m.content),
    ).toEqual(["q1"]);
    expect((session as unknown as { pendingApproval: unknown }).pendingApproval).toBeNull();
    expect(() => session.truncateBeforeTurn("missing")).toThrow("turn_not_found");

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = new AgentSession({
      sessionId: "s2",
      projectId: "p1",
      prompt: makePrompt(),
      llm: {
        call: async () => {
          await gate;
          return { text: "x", toolCalls: [], usage: noUsage };
        },
      },
      tools: makeRegistry(),
      skills: fakeSkills([]),
      state: fakeState(),
    });
    const running = slow.send("busy", { turnId: "tb" });
    await Promise.resolve();
    expect(() => slow.truncateBeforeTurn("tb")).toThrow("agent_turn_busy");
    release();
    await running;
  });
});
