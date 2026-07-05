import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "../toolRegistry.js";
import type { ProjectStateAccess, ToolContext } from "../types.js";

function fullState(): ProjectStateAccess {
  return {
    read: async () => ({ ok: true }),
    write: async () => ({ ok: true }),
    searchMemory: async () => [],
    createTask: async () => ({ taskId: "tsk_1" }),
    generateObjectPrompt: async () => ({ taskId: "tsk_prompt" }),
    cancelTask: async () => ({ cancelled: true }),
    cancelAllTasks: async () => ({ cancelled: 2 }),
  };
}

function fullCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    projectId: "p1",
    sessionId: "s1",
    state: fullState(),
    enqueueInjection: () => {},
    runSubagent: async () => "subagent-result",
    runSkillShellCommand: async () => "shell-result",
    approval: {
      hmacSecret: "secret",
    },
    ...overrides,
  };
}

function captureCtx(): { ctx: () => ToolContext; capture: (ctx: ToolContext) => void } {
  let captured: ToolContext | undefined;
  return {
    ctx: () => {
      if (!captured) throw new Error("tool was not called");
      return captured;
    },
    capture: (c: ToolContext) => {
      captured = c;
    },
  };
}

describe("contextSchema state scoping", () => {
  it("tool declaring only state.read sees state but not approval/runSubagent/shell", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "read_only",
      description: "Read-only tool",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        state: z.object({}).passthrough(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { ok: true };
      },
    });

    await registry.execute("read_only", {}, fullCtx());

    expect(typeof ctx().state.read).toBe("function");
    expect(ctx().approval).toBeUndefined();
    expect(ctx().runSubagent).toBeUndefined();
    expect(ctx().runSkillShellCommand).toBeUndefined();
    expect(ctx().enqueueInjection).toBeUndefined();
  });

  it("tool declaring no state field cannot access state (越权 state 字段不可访问)", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "no_state",
      description: "Tool that should not see state",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { ok: true };
      },
    });

    await registry.execute("no_state", {}, fullCtx());

    expect(ctx().state).toBeUndefined();
    expect(ctx().approval).toBeUndefined();
    expect(ctx().runSubagent).toBeUndefined();
  });
});

describe("contextSchema approval handle", () => {
  it("tool declaring approval sees approval handle when present", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "high_risk",
      description: "High-risk tool requiring approval",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
        approval: z.object({}).passthrough(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { hasHmacSecret: typeof c.approval?.hmacSecret === "string" };
      },
    });

    const result = await registry.execute("high_risk", {}, fullCtx());
    expect(result).toEqual({ hasHmacSecret: true });
    expect(ctx().approval).toBeDefined();
    expect(ctx().approval?.hmacSecret).toBe("secret");
  });

  it("tool requiring approval fails fast when ctx has no approval", async () => {
    const seen: ToolContext[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "needs_approval",
      description: "Tool requiring approval handle",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        approval: z.object({}).passthrough(),
      }),
      execute: async (_args, c) => {
        seen.push(c);
        return { ok: true };
      },
    });

    // ctx 不含 approval -> schema invalid
    const ctxWithoutApproval: ToolContext = {
      projectId: "p1",
      sessionId: "s1",
      state: fullState(),
      enqueueInjection: () => {},
      runSubagent: async () => "",
    };

    await expect(registry.execute("needs_approval", {}, ctxWithoutApproval)).resolves.toMatchObject(
      {
        error: {
          code: "invalid_tool_context",
          tool: "needs_approval",
          violations: expect.arrayContaining([expect.objectContaining({ path: "approval" })]),
        },
      },
    );
    expect(seen).toEqual([]);
  });

  it("tool not declaring approval cannot access hmacSecret", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "low_risk",
      description: "Low-risk tool",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { hasApproval: !!c.approval };
      },
    });

    const result = await registry.execute("low_risk", {}, fullCtx());
    expect(result).toEqual({ hasApproval: false });
    expect(ctx().approval).toBeUndefined();
  });
});

describe("contextSchema subagent isolation", () => {
  it("tool not declaring runSubagent cannot invoke it (越权 subagent 不可访问)", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "no_subagent",
      description: "Tool that must not spawn subagents",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { canRunSubagent: typeof c.runSubagent === "function" };
      },
    });

    const result = await registry.execute("no_subagent", {}, fullCtx());
    expect(result).toEqual({ canRunSubagent: false });
    expect(ctx().runSubagent).toBeUndefined();
  });

  it("tool declaring runSubagent can invoke it", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "with_subagent",
      description: "Tool allowed to spawn subagents",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
        runSubagent: z.function(),
      }),
      execute: async (_args, c) => {
        capture(c);
        const subResult = await c.runSubagent("sys", "task");
        return { subResult };
      },
    });

    const result = await registry.execute("with_subagent", {}, fullCtx());
    expect(result).toEqual({ subResult: "subagent-result" });
    expect(typeof ctx().runSubagent).toBe("function");
  });

  it("tool not declaring runSkillShellCommand cannot invoke shell (越权 shell 不可访问)", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "no_shell",
      description: "Tool that must not run shell commands",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { canRunShell: typeof c.runSkillShellCommand === "function" };
      },
    });

    const result = await registry.execute("no_shell", {}, fullCtx());
    expect(result).toEqual({ canRunShell: false });
    expect(ctx().runSkillShellCommand).toBeUndefined();
  });
});

describe("contextSchema enqueueInjection isolation", () => {
  it("tool not declaring enqueueInjection cannot queue injections", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "no_inject",
      description: "Tool that must not enqueue injections",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string(),
      }),
      execute: async (_args, c) => {
        capture(c);
        return { canInject: typeof c.enqueueInjection === "function" };
      },
    });

    const result = await registry.execute("no_inject", {}, fullCtx());
    expect(result).toEqual({ canInject: false });
    expect(ctx().enqueueInjection).toBeUndefined();
  });
});

describe("contextSchema optional fields", () => {
  it("tool with optional sessionId passes when sessionId is missing", async () => {
    const seen: ToolContext[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "optional_session",
      description: "Tool with optional sessionId",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        sessionId: z.string().optional(),
      }),
      execute: async (_args, c) => {
        seen.push(c);
        return { hasSession: typeof c.sessionId === "string" };
      },
    });

    const ctxWithoutSession: ToolContext = {
      projectId: "p1",
      sessionId: "",
      state: fullState(),
      enqueueInjection: () => {},
      runSubagent: async () => "",
    };

    // sessionId 为空字符串 -> .optional() 仍要求 string，空字符串通过
    const result = await registry.execute("optional_session", {}, ctxWithoutSession);
    expect(result).toEqual({ hasSession: true });
    expect(seen).toHaveLength(1);
  });
});

describe("contextSchema regression: legacy tools unchanged", () => {
  it("tool without contextSchema receives full ToolContext with all capabilities", async () => {
    const { ctx, capture } = captureCtx();
    const registry = new ToolRegistry();
    registry.register({
      name: "legacy",
      description: "Legacy tool without contextSchema",
      parameters: z.object({}),
      execute: async (_args, c) => {
        capture(c);
        return {
          hasState: !!c.state,
          hasApproval: !!c.approval,
          hasRunSubagent: typeof c.runSubagent === "function",
          hasRunSkillShellCommand: typeof c.runSkillShellCommand === "function",
          hasEnqueueInjection: typeof c.enqueueInjection === "function",
        };
      },
    });

    const result = await registry.execute("legacy", {}, fullCtx());
    expect(result).toEqual({
      hasState: true,
      hasApproval: true,
      hasRunSubagent: true,
      hasRunSkillShellCommand: true,
      hasEnqueueInjection: true,
    });
    // 旧行为：全部字段保留
    expect(ctx().state).toBeDefined();
    expect(ctx().approval).toBeDefined();
    expect(typeof ctx().runSubagent).toBe("function");
  });
});
