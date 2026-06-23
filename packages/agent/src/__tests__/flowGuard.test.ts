import { describe, expect, it } from "vitest";
import { FlowGuardError, createFlowGuard } from "../flowGuard.js";
import type { LlmCallInput } from "../types.js";

const baseInput = (overrides: Partial<LlmCallInput> = {}): LlmCallInput => ({
  system: "system",
  messages: [{ role: "user", content: "请生成 EP1 分镜表" }],
  tools: [
    {
      name: "invoke_skill",
      description: "Invoke a skill",
      parameters: {},
    },
  ],
  purpose: "agent_turn",
  ...overrides,
});

describe("FlowGuard", () => {
  it("rewrites storyboard-table requests when the required skill/tool route is missing", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表|storyboard" },
          requireAnySkill: ["storyboard-table"],
          requireAnyTool: ["write_storyboard_rows"],
          onMissing: "rewrite",
          instruction:
            'This task must call invoke_skill with skill_name="storyboard-table" before writing storyboard rows.',
        },
      ],
    });

    const decision = guard.evaluateLlmCall(baseInput(), {
      userText: "重新生成 EP1 分镜表",
      invokedSkills: [],
    });

    expect(decision.action).toBe("rewrite");
    if (decision.action !== "rewrite") throw new Error("expected rewrite");
    expect(decision.injectedMessage.content).toContain("[FLOWGUARD REQUIRED ROUTING]");
    expect(decision.injectedMessage.content).toContain("storyboard-table");
  });

  it("passes storyboard-table requests once the skill-scoped write tool is visible", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表|storyboard" },
          requireAnySkill: ["storyboard-table"],
          requireAnyTool: ["write_storyboard_rows"],
          onMissing: "rewrite",
          instruction: "Use storyboard-table.",
        },
      ],
    });

    const decision = guard.evaluateLlmCall(
      baseInput({
        tools: [
          { name: "invoke_skill", description: "Invoke a skill", parameters: {} },
          {
            name: "write_storyboard_rows",
            description: "Write storyboard rows",
            parameters: {},
          },
        ],
      }),
      { userText: "重新生成 EP1 分镜表", invokedSkills: ["storyboard-table"] },
    );

    expect(decision).toEqual({ action: "pass", matchedRules: ["agent.storyboard_table"] });
  });

  it("blocks after a rewrite rule has already been applied once in the same turn", () => {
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

    expect(() =>
      guard.assertLlmCallAllowed(baseInput(), {
        userText: "生成分镜表",
        invokedSkills: [],
        appliedRewriteRuleIds: new Set(["agent.storyboard_table"]),
      }),
    ).toThrow(FlowGuardError);
  });
});
