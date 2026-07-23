import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Skill,
  type SkillSource,
  assertSkillToolContract,
  buildReadSkillResourceTool,
  renderSkillPackageInstructions,
  skillToolPolicy,
} from "../skills.js";
import { ToolRegistry } from "../toolRegistry.js";
import type { ToolContext } from "../types.js";
import { type WorkflowRoute, resolveWorkflowIntent } from "../workflowPolicy.js";

function registry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "read_project_state",
    description: "Read structured project state.",
    parameters: z.object({ kind: z.string(), query: z.record(z.unknown()).optional() }),
    execute: async () => null,
  });
  registry.register({
    name: "write_project_state",
    description: "Write structured project state.",
    parameters: z.object({ kind: z.string(), data: z.record(z.unknown()) }),
    execute: async () => null,
  });
  registry.register({
    name: "invoke_skill",
    description: "Invoke a skill.",
    parameters: z.object({ skill_name: z.string(), task: z.string() }),
    execute: async () => null,
  });
  registry.register({
    name: "read_skill_resource",
    description: "Read a skill resource.",
    parameters: z.object({ skill_name: z.string(), path: z.string() }),
    execute: async () => null,
  });
  return registry;
}

function skill(overrides: Partial<Skill> = {}): Skill {
  return {
    name: "state-reader",
    description: "Read project state",
    execution: "inject",
    instructions: "Read the requested state.",
    allowedTools: ["read_project_state"],
    enabled: true,
    version: 1,
    ...overrides,
  };
}

describe("skill tool contracts", () => {
  it("normalizes declared tools and mandatory skill gateways", () => {
    expect(
      skillToolPolicy(
        skill({
          allowedTools: ["read_project_state", "write_project_state"],
          disallowedTools: ["write_project_state"],
        }),
      ),
    ).toEqual({
      allowed: ["read_project_state", "write_project_state"],
      disallowed: ["write_project_state"],
      always: ["invoke_skill"],
    });
  });

  it("keeps resource access available for a skill package", () => {
    expect(
      skillToolPolicy(
        skill({
          resources: {
            scripts: [],
            references: ["references/schema.md"],
            assets: [],
          },
        }),
      )?.always,
    ).toEqual(["invoke_skill", "read_skill_resource"]);
  });

  it("renders only the available runtime tools with their schemas", () => {
    const rendered = renderSkillPackageInstructions(skill(), undefined, registry().catalog());

    expect(rendered).toContain("## Available Tools");
    expect(rendered).toContain("`read_project_state`");
    expect(rendered).toContain('"kind"');
    expect(rendered).toContain("Only call tools listed in this section.");
    expect(rendered).not.toContain("`write_project_state`");
  });

  it("rejects unavailable declared tools before activation", () => {
    expect(() =>
      assertSkillToolContract(
        skill({ allowedTools: ["read_project_state", "missing_tool"] }),
        registry(),
      ),
    ).toThrow(/invalid_skill_tool_contract:state-reader.*missing_tool/i);
  });
});

describe("read_skill_resource stage guard", () => {
  const styleSkill: Skill = {
    name: "style-2-d-flat-design",
    description: "Director art style pack for 2D flat design.",
    execution: "inject",
    instructions: "",
    markartland: {
      stages: ["production", "asset", "storyboard"],
      skillKind: "constraint",
    },
    allowedTools: ["read_skill_resource"],
    enabled: true,
    version: 1,
  };

  const novelSkill: Skill = {
    name: "novel-chapter-writing",
    description: "Write the next novel chapter.",
    execution: "inject",
    instructions: "",
    markartland: {
      stage: "novel",
      roles: ["planner", "executor"],
      skillKind: "executor",
    },
    allowedTools: ["write_project_state"],
    enabled: true,
    version: 1,
  };

  function mockSource(skills: Skill[]): SkillSource {
    const map = new Map(skills.map((s) => [s.name, s]));
    return {
      find: (name) => map.get(name),
      index: () => [],
      readResource: async (name, path) =>
        map.has(name)
          ? { skill: name, path, content: `content of ${name}/${path}` }
          : undefined,
    };
  }

  function ctxWithRoute(route?: WorkflowRoute): ToolContext {
    return {
      projectId: "p1",
      sessionId: "s1",
      state: {
        read: async () => null,
        write: async () => null,
        searchMemory: async () => null,
        createTask: async () => null,
        cancelTask: async () => null,
        cancelAllTasks: async () => null,
      },
      enqueueInjection: () => {},
      runSubagent: async () => "",
      workflowRoute: route,
    };
  }

  it("blocks reading art-style resources during novel stage", async () => {
    const tool = buildReadSkillResourceTool(mockSource([styleSkill, novelSkill]));
    const route = resolveWorkflowIntent({ text: "帮我编写小说的第四个章节", surface: "novel" });
    const result = await tool.execute(
      { skill_name: "style-2-d-flat-design", path: "references/prompts.md" },
      ctxWithRoute(route),
    );
    expect(result).toEqual({
      error: { code: "wrong_stage", skillName: "style-2-d-flat-design" },
    });
  });

  it("allows reading art-style resources during production stage", async () => {
    const tool = buildReadSkillResourceTool(mockSource([styleSkill, novelSkill]));
    const route = resolveWorkflowIntent({
      text: "生成这一集的资产",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    const result = await tool.execute(
      { skill_name: "style-2-d-flat-design", path: "references/prompts.md" },
      ctxWithRoute(route),
    );
    expect(result).toMatchObject({ skill: "style-2-d-flat-design" });
  });

  it("allows reading resources when no workflow route is present", async () => {
    const tool = buildReadSkillResourceTool(mockSource([styleSkill]));
    const result = await tool.execute(
      { skill_name: "style-2-d-flat-design", path: "references/prompts.md" },
      ctxWithRoute(undefined),
    );
    expect(result).toMatchObject({ skill: "style-2-d-flat-design" });
  });
});
