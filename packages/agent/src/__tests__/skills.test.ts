import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Skill,
  assertSkillToolContract,
  renderSkillPackageInstructions,
  skillToolPolicy,
} from "../skills.js";
import { ToolRegistry } from "../toolRegistry.js";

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
