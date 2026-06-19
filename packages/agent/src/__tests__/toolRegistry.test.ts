import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolRegistry, buildAgentToolRegistry } from "../toolRegistry.js";
import type { ProjectStateAccess, ToolContext } from "../types.js";

function state(): ProjectStateAccess {
  return {
    read: async () => null,
    write: async () => null,
    searchMemory: async () => [],
    createTask: async () => null,
    cancelTask: async () => null,
    cancelAllTasks: async () => null,
  };
}

function context(): ToolContext {
  return {
    projectId: "project-1",
    sessionId: "session-1",
    state: state(),
    enqueueInjection: () => {},
    runSubagent: async () => "",
  };
}

function registry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "read_state",
    description: "Read state",
    parameters: z.object({ kind: z.string() }),
    execute: async () => ({ ok: true }),
  });
  registry.register({
    name: "write_state",
    description: "Write state",
    parameters: z.object({ kind: z.string(), data: z.record(z.unknown()) }),
    execute: async () => ({ ok: true }),
  });
  return registry;
}

describe("ToolRegistry catalog", () => {
  it("exposes canonical serialized schemas and executable handlers", () => {
    const catalog = registry().catalog();

    expect(catalog.map((tool) => tool.name)).toEqual(["read_state", "write_state"]);
    expect(catalog[0]?.description).toBe("Read state");
    expect(catalog[0]?.parameters.type).toBe("object");
    expect(catalog[0]?.executable).toBe(true);
  });

  it("reports unknown and conflicting tool policy names", () => {
    expect(
      registry().validatePolicy({
        allowed: ["read_state", "missing_tool"],
        disallowed: ["read_state"],
      }),
    ).toEqual({
      valid: false,
      unknown: ["missing_tool"],
      conflicts: ["read_state"],
    });
  });

  it("keeps request_user_feedback available under a restrictive skill policy", () => {
    // Regression: a skill with allowed-tools [invoke_skill] used to strip
    // request_user_feedback, so the agent (told to ask via it) called an
    // unavailable tool and the turn died with "unavailable tool".
    const names = buildAgentToolRegistry()
      .serialize({ allowed: ["read_project_state"] })
      .map((tool) => tool.name);
    expect(names).toContain("request_user_feedback"); // always available
    expect(names).toContain("read_project_state"); // explicitly allowed
    expect(names).not.toContain("write_project_state"); // still filtered out
  });

  it("returns a structured unknown-tool result with the available names", async () => {
    await expect(registry().execute("missing_tool", {}, context())).resolves.toEqual({
      error: {
        code: "unknown_tool",
        tool: "missing_tool",
        available: ["read_state", "write_state"],
      },
    });
  });
});
