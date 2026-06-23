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
    generateObjectPrompt: async (input) => ({ taskId: "tsk_prompt", input }),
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

  it("hides skill-scoped write_storyboard_rows from the base prefix, shows it only when allowed", () => {
    const registry = buildAgentToolRegistry();

    // Base agent (no skill policy): the heavy structured-write tool must NOT
    // enter the cached frozen prefix.
    const base = registry.serialize().map((tool) => tool.name);
    expect(base).not.toContain("write_storyboard_rows");
    expect(base).toContain("write_project_state"); // ordinary tools still present

    // A skill that does not allow it: still hidden.
    const otherSkill = registry
      .serialize({ allowed: ["read_project_state"] })
      .map((tool) => tool.name);
    expect(otherSkill).not.toContain("write_storyboard_rows");

    // The storyboard skill explicitly allows it: now surfaced.
    const storyboardSkill = registry
      .serialize({ allowed: ["read_project_state", "write_storyboard_rows"] })
      .map((tool) => tool.name);
    expect(storyboardSkill).toContain("write_storyboard_rows");

    // It is still registered/executable and a valid policy name.
    expect(registry.get("write_storyboard_rows")).toBeDefined();
    expect(registry.validatePolicy({ allowed: ["write_storyboard_rows"] }).valid).toBe(true);
  });

  it("rejects empty storyboard row writes before they can be reported complete", async () => {
    await expect(
      buildAgentToolRegistry().execute(
        "write_storyboard_rows",
        { scriptEpisodeId: "sep_1", rows: [] },
        context(),
      ),
    ).resolves.toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        tool: "write_storyboard_rows",
        message: expect.stringContaining('"code": "too_small"'),
      },
    });
  });

  it("returns a structured repair hint when read_project_state receives empty arguments", async () => {
    await expect(
      buildAgentToolRegistry().execute("read_project_state", {}, context()),
    ).resolves.toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        tool: "read_project_state",
        received: {},
        retry: expect.stringContaining('"kind":"script_workspace"'),
      },
    });
  });

  it("generate_object_prompt accepts exactly one typed target and delegates to the host contract", async () => {
    await expect(
      buildAgentToolRegistry().execute(
        "generate_object_prompt",
        {
          target: { kind: "storyboard", id: "sb_1" },
          mode: "regenerate",
          expectedPromptFingerprint: "abc",
          authoringModel: null,
        },
        context(),
      ),
    ).resolves.toMatchObject({
      taskId: "tsk_prompt",
      input: {
        target: { kind: "storyboard", id: "sb_1" },
        mode: "regenerate",
      },
    });

    await expect(
      buildAgentToolRegistry().execute(
        "generate_object_prompt",
        {
          target: [
            { kind: "asset", id: "a1" },
            { kind: "asset", id: "a2" },
          ],
        },
        context(),
      ),
    ).resolves.toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        tool: "generate_object_prompt",
        message: expect.stringContaining("Invalid arguments"),
      },
    });
  });

  it("regression: Agent cannot persist generic image tasks for derived assets (20260623-agent生成任务类型错误.md)", async () => {
    const calls: unknown[] = [];
    const ctx = context();
    ctx.state.createTask = async (input) => {
      calls.push(input);
      return { taskId: "tsk_derived" };
    };
    const tools = buildAgentToolRegistry();

    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "image",
          description: "生成衍生资产：白色无菌室·送餐口视角",
        },
        ctx,
      ),
    ).resolves.toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        tool: "create_generation_task",
        retry: expect.stringContaining('"derived_asset_generation"'),
      },
    });
    expect(calls).toEqual([]);

    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "derived_asset_generation",
          relatedObject: { kind: "derived_asset", id: "drv_1" },
          model: null,
          description: "生成衍生资产：白色无菌室·送餐口视角",
          payload: {},
        },
        ctx,
      ),
    ).resolves.toEqual({ taskId: "tsk_derived" });
    expect(calls).toEqual([
      {
        type: "derived_asset_generation",
        relatedObject: { kind: "derived_asset", id: "drv_1" },
        model: null,
        description: "生成衍生资产：白色无菌室·送餐口视角",
        payload: {},
      },
    ]);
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
