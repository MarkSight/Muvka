/**
 * 自动生产模式（`SessionOptions.automationMode`）的会话契约测试。
 *
 * 守护的契约（对应「自动生产模式：不再逐步征求用户确认并自动续跑」）：
 *   1. 自动模式下模型调用 `request_user_feedback` 不把回合停成待答问题（`waiting_input`）：
 *      不发 `user_question` 事件，工具结果被改写成「不要向用户提问、按推荐项继续」的指令，
 *      后续工具调用照常发生，回合在同一轮里跑到最终文本；
 *   2. 非自动模式行为逐字节不变：仍然发 `user_question`、返回空串、脚本里的后续调用不执行；
 *   3. 自动模式的系统提示词只在末尾追加自动执行段，非自动模式的提示词逐字节不变；
 *   4. 自动模式标志经 `ToolContext.automationMode` 传给工具（工具可据此自行跳过确认）。
 *
 * 控制手段与会话测试一致：`FakeLlm` 按脚本返回响应，`fakeState`/`makeRegistry` 提供最小宿主。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentSession, type SessionEvent } from "../session.js";
import { FrozenPrompt, type SystemPromptLayers } from "../systemPrompt.js";
import { ToolRegistry, buildCoreTools } from "../toolRegistry.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmClient,
  LlmResponse,
  ProjectStateAccess,
  SkillSource,
} from "../types.js";

const noUsage = { promptTokens: 0, completionTokens: 0 };

/** 脚本化 LLM：按顺序返回预设响应并记录每次调用入参；脚本耗尽即抛错。 */
class FakeLlm implements LlmClient {
  calls: { system: string; messages: AgentMessage[]; tools: { name: string }[] }[] = [];
  private script: LlmResponse[];
  constructor(script: LlmResponse[]) {
    this.script = [...script];
  }
  async call(input: LlmCallInput): Promise<LlmResponse> {
    this.calls.push({
      system: input.system,
      messages: input.messages,
      tools: input.tools.map((tool) => ({ name: tool.name })),
    });
    const next = this.script.shift();
    if (!next) throw new Error("FakeLlm script exhausted");
    return next;
  }
}

/** 提示词三层输入固定值；`automationMode` 由用例决定加在哪一层。 */
const PROMPT_LAYERS: SystemPromptLayers = {
  rolePrompt: "You are the main creative agent.",
  basePrompt: "Follow the rules.",
  skillsIndex: [],
};

/** 构造会话用的冻结提示词：automationMode 留给会话选项去开启，覆盖会话自身派生路径。 */
function makePrompt(): FrozenPrompt {
  return new FrozenPrompt(PROMPT_LAYERS);
}

/** 空技能源：自动模式用例不涉及技能，只要会话能构造。 */
function emptySkills(): SkillSource {
  return {
    find: () => undefined,
    index: () => [],
    all: () => [],
    readResource: async () => undefined,
  };
}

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

/** 只装核心工具的注册表；技能工具由会话按技能索引动态注册。 */
function makeRegistry() {
  const registry = new ToolRegistry();
  for (const tool of buildCoreTools()) registry.register(tool);
  return registry;
}

/** 一次 `request_user_feedback` 调用；选项固定，便于断言自动建议取第一项。 */
const feedbackCall = (id: string): LlmResponse => ({
  text: "",
  toolCalls: [
    {
      id,
      name: "request_user_feedback",
      arguments: {
        question: "用哪种分镜模式？",
        choices: [
          { label: "分镜图辅助多参模式", value: "storyboard-multi-reference" },
          { label: "纯文本多参模式", value: "text-only-multi-reference" },
        ],
      },
    },
  ],
  usage: noUsage,
});

/** 自动模式回合：提问 → 继续读状态 → 收尾文本；非自动模式不该走到第二个调用。 */
const feedbackThenContinueScript = (): LlmResponse[] => [
  feedbackCall("q1"),
  {
    text: "",
    toolCalls: [{ id: "r1", name: "read_project_state", arguments: { kind: "assets" } }],
    usage: noUsage,
  },
  { text: "已按推荐模式自动完成。", toolCalls: [], usage: noUsage },
];

/** 取指定工具调用对应的 tool 历史消息文本。 */
function toolResultText(messages: readonly AgentMessage[], callId: string): string {
  return messages
    .filter((message) => message.role === "tool" && message.toolCallId === callId)
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("");
}

describe("FrozenPrompt automation mode", () => {
  it("only appends the automation section at the end when enabled", () => {
    const interactive = makePrompt();
    expect(interactive.text).not.toContain("AUTOMATION MODE IS ON");

    // 宿主在提示词层开启，与会话选项派生（`withAutomationMode`）得到同一份文本。
    const viaLayers = new FrozenPrompt({ ...PROMPT_LAYERS, automationMode: true });
    const derived = interactive.withAutomationMode();
    expect(derived.text).toBe(viaLayers.text);
    expect(derived.text).not.toBe(interactive.text);
    // 既有内容保持前缀不变：自动模式只追加末尾段，不破坏交互模式的缓存前缀。
    expect(derived.text.startsWith(interactive.text)).toBe(true);
    expect(derived.text).toContain("request_user_feedback");
    // 幂等：已开启的提示词不会重复追加。
    expect(derived.withAutomationMode()).toBe(derived);
  });
});

describe("AgentSession automation mode", () => {
  it("continues the tool loop after request_user_feedback instead of pausing for input", async () => {
    const llm = new FakeLlm(feedbackThenContinueScript());
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: emptySkills(),
      state: fakeState(),
      automationMode: true,
      onEvent: (event) => events.push(event),
    });

    await expect(session.send("把这一集全流程做完")).resolves.toBe("已按推荐模式自动完成。");

    // 回合没有暂停：三个脚本响应全部被消费（提问、继续读状态、收尾）。
    expect(llm.calls).toHaveLength(3);
    expect(events.some((event) => event.type === "user_question")).toBe(false);

    // 提问工具结果被改写成自动模式指令：不再含 pendingUserQuestion，并给出推荐项。
    const feedbackResult = JSON.parse(toolResultText(llm.calls[1]?.messages ?? [], "q1")) as Record<
      string,
      unknown
    >;
    expect(feedbackResult.automationMode).toBe("auto");
    expect(feedbackResult.pendingUserQuestion).toBeUndefined();
    expect(String(feedbackResult.instruction)).toContain("不要向用户提问");
    expect(feedbackResult.recommendedChoice).toEqual({
      label: "分镜图辅助多参模式",
      value: "storyboard-multi-reference",
    });

    // 后续调用的结果照常进入历史与下一次请求。
    expect(toolResultText(llm.calls[2]?.messages ?? [], "r1")).toContain("ok");
    // 用户可见历史里没有那条从未真正问出口的问题，只有最终结果。
    expect(session.visibleHistory()).toEqual([
      { id: "history-1", role: "user", content: "把这一集全流程做完" },
      { id: "history-2", role: "assistant", content: "已按推荐模式自动完成。" },
    ]);
  });

  it("keeps the existing waiting-input behavior when automation mode is off", async () => {
    const llm = new FakeLlm(feedbackThenContinueScript());
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: emptySkills(),
      state: fakeState(),
      onEvent: (event) => events.push(event),
    });

    await expect(session.send("把这一集全流程做完")).resolves.toBe("");

    // 仍然在第一轮就暂停：后续脚本响应没有被消费。
    expect(llm.calls).toHaveLength(1);
    expect(events.filter((event) => event.type === "user_question")).toEqual([
      {
        type: "user_question",
        question: {
          id: "q1",
          question: "用哪种分镜模式？",
          choices: [
            { label: "分镜图辅助多参模式", value: "storyboard-multi-reference" },
            { label: "纯文本多参模式", value: "text-only-multi-reference" },
          ],
        },
      },
    ]);
    // 非自动模式的系统提示词不含自动执行段。
    expect(llm.calls[0]?.system).not.toContain("AUTOMATION MODE IS ON");
    // 历史里的工具结果保持原样，供宿主渲染待答问题。
    expect(toolResultText(session.history, "q1")).toContain("pendingUserQuestion");
  });

  it("exposes the automation flag to tools through ToolContext", async () => {
    const registry = makeRegistry();
    registry.register({
      name: "probe_automation_flag",
      description: "Report the automation flag visible on the tool context.",
      parameters: z.object({}),
      execute: async (_args, ctx) => ({ automationMode: ctx.automationMode }),
    });
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "p1", name: "probe_automation_flag", arguments: {} }],
        usage: noUsage,
      },
      { text: "probe done", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: registry,
      skills: emptySkills(),
      state: fakeState(),
      automationMode: true,
    });

    await expect(session.send("probe")).resolves.toBe("probe done");
    expect(toolResultText(llm.calls[1]?.messages ?? [], "p1")).toContain('"automationMode":true');
  });
});
