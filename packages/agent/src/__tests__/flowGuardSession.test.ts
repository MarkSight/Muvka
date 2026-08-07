import { describe, expect, it } from "vitest";
import { createFlowGuard } from "../flowGuard.js";
import { AgentSession, type SessionEvent } from "../session.js";
import type { Skill, SkillSource } from "../skills.js";
import { FrozenPrompt } from "../systemPrompt.js";
import { ToolRegistry, buildCoreTools } from "../toolRegistry.js";
import type {
  AgentMessage,
  LlmCallInput,
  LlmClient,
  LlmResponse,
  ProjectStateAccess,
} from "../types.js";
import { agentMessageText } from "../types.js";

const noUsage = { promptTokens: 0, completionTokens: 0 };

class FakeLlm implements LlmClient {
  calls: LlmCallInput[] = [];
  private readonly script: LlmResponse[];

  constructor(script: LlmResponse[]) {
    this.script = [...script];
  }

  async call(input: LlmCallInput): Promise<LlmResponse> {
    this.calls.push(input);
    const next = this.script.shift();
    if (!next) throw new Error("FakeLlm script exhausted");
    return next;
  }
}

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

function fakeSkills(skills: Skill[] = []): SkillSource {
  return {
    find: (name) => skills.find((s) => s.name === name),
    index: () =>
      skills.filter((s) => s.enabled).map((s) => ({ name: s.name, description: s.description })),
    readResource: async () => undefined,
  };
}

function makeRegistry() {
  const registry = new ToolRegistry();
  for (const tool of buildCoreTools()) registry.register(tool);
  return registry;
}

function makePrompt() {
  return new FrozenPrompt({
    rolePrompt: "You are the main creative agent.",
    basePrompt: "Follow the rules.",
    skillsIndex: [{ name: "storyboard-table", description: "Build storyboard tables" }],
  });
}

describe("AgentSession FlowGuard integration", () => {
  it("rewrites the provider input before sending when a required skill route is missing", async () => {
    const llm = new FakeLlm([{ text: "ok", toolCalls: [], usage: noUsage }]);
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表" },
          requireAnySkill: ["storyboard-table"],
          onMissing: "rewrite",
          instruction:
            'Call invoke_skill with skill_name="storyboard-table" before producing storyboard rows.',
        },
      ],
    });
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills(),
      state: fakeState(),
      flowGuard: guard,
    });

    await expect(session.send("生成分镜表")).resolves.toBe("ok");

    expect(llm.calls).toHaveLength(1);
    const firstMessage = llm.calls[0]!.messages[0] as AgentMessage;
    expect(firstMessage.systemInjected).toBe(true);
    expect(firstMessage.content).toContain("[FLOWGUARD REQUIRED ROUTING]");
    expect(firstMessage.content).toContain("storyboard-table");
  });

  it("regression: 直接激活 storyboard-table 后 FlowGuard 不再重复要求 invoke_skill（20260623-flowguard-direct-skill-state-and-audit）", async () => {
    const llm = new FakeLlm([{ text: "ok", toolCalls: [], usage: noUsage }]);
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表|storyboard" },
          requireAnySkill: ["storyboard-table"],
          onMissing: "rewrite",
          instruction:
            'Call invoke_skill with skill_name="storyboard-table" before producing storyboard rows.',
        },
      ],
    });
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([
        {
          name: "storyboard-table",
          description: "Build storyboard tables",
          execution: "inject",
          instructions: "Write structured storyboard rows.",
          enabled: true,
          version: 1,
        },
      ]),
      state: fakeState(),
      flowGuard: guard,
    });

    await expect(session.send("/storyboard-table 生成分镜表")).resolves.toBe("ok");

    expect(llm.calls).toHaveLength(1);
    expect(
      llm.calls[0]!.messages.some((message) =>
        agentMessageText(message.content).includes("FLOWGUARD"),
      ),
    ).toBe(false);
  });

  it("regression: FlowGuard rewrite 决策进入 session 事件流（20260623-flowguard-direct-skill-state-and-audit）", async () => {
    const llm = new FakeLlm([{ text: "ok", toolCalls: [], usage: noUsage }]);
    const events: SessionEvent[] = [];
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表" },
          requireAnySkill: ["storyboard-table"],
          onMissing: "rewrite",
          instruction: "Use storyboard-table.",
        },
      ],
    });
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills(),
      state: fakeState(),
      flowGuard: guard,
      onEvent: (event) => {
        if (event.type === "flow_guard") events.push(event);
      },
    });

    await expect(session.send("生成分镜表")).resolves.toBe("ok");

    expect(events).toEqual([
      {
        type: "flow_guard",
        action: "rewrite",
        matchedRules: ["agent.storyboard_table"],
        reasons: ["missing required skill: one of storyboard-table"],
      },
    ]);
  });

  it("regression: FlowGuard 二次补救不再用 rewrite_limit 中断会话（20260623-flowguard-repair-not-abort）", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [{ id: "c1", name: "read_project_state", arguments: { kind: "projects" } }],
        usage: noUsage,
      },
      { text: "继续补齐故事骨架所需信息。", toolCalls: [], usage: noUsage },
    ]);
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.story_skeleton",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "故事骨架|skeleton" },
          requireAnySkill: ["story-skeleton"],
          onMissing: "rewrite",
          instruction: 'Call invoke_skill with skill_name="story-skeleton".',
        },
      ],
    });
    const events: SessionEvent[] = [];
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills(),
      state: fakeState(),
      flowGuard: guard,
      onEvent: (event) => {
        if (event.type === "flow_guard") events.push(event);
      },
    });

    await expect(session.send("生成故事骨架")).resolves.toBe("继续补齐故事骨架所需信息。");

    expect(events.filter((event) => event.type === "flow_guard")).toHaveLength(2);
    expect(events.every((event) => event.type === "flow_guard" && event.action === "rewrite")).toBe(
      true,
    );
  });

  it("passes the active invoked skill metadata to the next provider call", async () => {
    const llm = new FakeLlm([
      {
        text: "",
        toolCalls: [
          {
            id: "call_1",
            name: "invoke_skill",
            arguments: { skill_name: "storyboard-table", task: "生成分镜表" },
          },
        ],
        usage: noUsage,
      },
      { text: "ok", toolCalls: [], usage: noUsage },
    ]);
    const session = new AgentSession({
      sessionId: "s1",
      projectId: "p1",
      prompt: makePrompt(),
      llm,
      tools: makeRegistry(),
      skills: fakeSkills([
        {
          name: "storyboard-table",
          description: "Build storyboard tables",
          execution: "inject",
          instructions: "Write structured storyboard rows.",
          enabled: true,
          version: 1,
          md5: "skill-md5",
          rootDir: "/skills/storyboard-table",
          files: ["SKILL.md"],
        },
      ]),
      state: fakeState(),
    });

    await expect(session.send("生成分镜表")).resolves.toBe("ok");

    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[0]!.activeSkill).toBeUndefined();
    expect(llm.calls[1]!.activeSkill).toMatchObject({
      name: "storyboard-table",
      md5: "skill-md5",
      rootDir: "/skills/storyboard-table",
      files: ["SKILL.md"],
    });
  });
});
