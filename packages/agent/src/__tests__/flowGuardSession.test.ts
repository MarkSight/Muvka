import { describe, expect, it } from "vitest";
import { createFlowGuard } from "../flowGuard.js";
import { AgentSession } from "../session.js";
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
});
