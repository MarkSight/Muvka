import { describe, expect, it } from "vitest";
import { createFlowGuard } from "../flowGuard.js";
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

  it("keeps rewriting instead of aborting after a repair nudge has already been applied", () => {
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

    const decision = guard.assertLlmCallAllowed(baseInput(), {
      userText: "生成分镜表",
      invokedSkills: [],
      appliedRewriteRuleIds: new Set(["agent.storyboard_table"]),
    });

    expect(decision.action).toBe("rewrite");
  });

  it("regression: FlowGuard 缺 skill 硬拦截使用设计错误码（20260623-flowguard-direct-skill-state-and-audit）", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "分镜表" },
          requireAnySkill: ["storyboard-table"],
          onMissing: "block",
          instruction: "Use storyboard-table.",
        },
      ],
    });

    expect(() =>
      guard.assertLlmCallAllowed(baseInput(), {
        userText: "生成分镜表",
        invokedSkills: [],
      }),
    ).toThrow(/flowguard_missing_required_skill/);
  });

  it("regression: FlowGuard 缺 prompt 依赖使用设计错误码（20260623-flowguard-direct-skill-state-and-audit）", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "prompt.asset.character",
          scope: "llm_call",
          when: { purpose: "asset_prompt" },
          requireAllPromptFragments: ["[OUTPUT CONTRACT]"],
          onMissing: "block",
          instruction: "Include the prompt contract.",
        },
      ],
    });

    expect(() => guard.assertLlmCallAllowed(baseInput({ purpose: "asset_prompt" }), {})).toThrow(
      /flowguard_missing_prompt_dependency/,
    );
  });

  it("detects a skill route that does not match the expected project style", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.director_plan",
          scope: "llm_call",
          when: { purpose: "agent_turn", userTextPattern: "导演" },
          requireSkillGroups: [["director-plan"], ["style-realpeople-modern-city"]],
          rejectSkillPatterns: [
            {
              pattern: "^style-",
              allowed: ["style-realpeople-modern-city"],
            },
          ],
          onMissing: "rewrite",
          instruction: "Use the project's configured style skill.",
        },
      ],
    });

    const decision = guard.evaluateLlmCall(
      baseInput({ messages: [{ role: "user", content: "做导演计划" }] }),
      {
        userText: "做导演计划",
        invokedSkills: ["director-plan", "style-realpeople-ancient-chinese"],
      },
    );

    expect(decision.action).toBe("rewrite");
    if (decision.action !== "rewrite") throw new Error("expected rewrite");
    expect(decision.reasons).toContain(
      "wrong skill route: style-realpeople-ancient-chinese; expected one of style-realpeople-modern-city",
    );
  });
});

describe("FlowGuard execution-mode dispatch", () => {
  const legacyDocRule = {
    id: "agent.story_skeleton",
    scope: "llm_call" as const,
    when: { purpose: "agent_turn" as const, userTextPattern: "故事骨架|story skeleton" },
    requireAnySkill: ["story-skeleton"],
    onMissing: "rewrite" as const,
    instruction: "legacy: call the story-skeleton skill first.",
    appliesTo: { executionMode: ["legacy" as const] },
  };

  it("applies legacy-only rules in legacy mode (default)", () => {
    const guard = createFlowGuard({ rules: [legacyDocRule] });
    const decision = guard.evaluateLlmCall(baseInput(), {
      userText: "帮我整理故事骨架",
      invokedSkills: [],
    });
    expect(decision.action).toBe("rewrite");
  });

  it("skips legacy-only rules for production_v1 turns so the original path is not misblocked", () => {
    const guard = createFlowGuard({ rules: [legacyDocRule] });
    const decision = guard.evaluateLlmCall(baseInput(), {
      userText: "帮我整理故事骨架",
      invokedSkills: [],
      executionMode: "production_v1",
    });
    expect(decision.action).toBe("pass");
  });

  it("keeps mode-agnostic rules active in production_v1", () => {
    const guard = createFlowGuard({
      rules: [
        {
          id: "agent.storyboard_table",
          scope: "llm_call" as const,
          when: { purpose: "agent_turn" as const, userTextPattern: "分镜表|storyboard" },
          requireAnySkill: ["storyboard-table"],
          requireAnyTool: ["write_storyboard_rows"],
          onMissing: "rewrite" as const,
          instruction: "call storyboard-table and write structured rows.",
        },
      ],
    });
    const decision = guard.evaluateLlmCall(baseInput(), {
      userText: "生成分镜表",
      invokedSkills: [],
      executionMode: "production_v1",
    });
    expect(decision.action).toBe("rewrite");
  });
});
