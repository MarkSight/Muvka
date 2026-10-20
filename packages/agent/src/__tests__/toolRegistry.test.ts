/**
 * 工具注册表（`ToolRegistry`）的契约测试：序列化可见性、参数/上下文校验、审批凭证与工作流拦截。
 *
 * 三条契约线：
 *   1. 可见性：`serialize` 的输出顺序稳定（同一输入同一 JSON，是缓存前缀命中的前提）；
 *      `request_user_feedback` 恒可见；`write_storyboard_rows` 这类重型工具只在技能策略显式允许时出现。
 *   2. 执行入口：未知工具、参数不合 schema、上下文不合 schema 都返回 `{ error }` 结构而不抛；
 *      agent 建任务入口还对任务类型（`wrong_entrypoint`/`legacy_task_type`/`disabled_task_type`）
 *      与工作流路由（`workflow_task_wrong_stage`/`workflow_prerequisite_missing`）做前置拦截，
 *      拦截发生时宿主的 `createTask`/`write` 不得被调用。
 *   3. 审批：破坏性动作要求绑定调用上下文的凭证；拒绝、失效、过期、重放、参数被改、签名不符
 *      分别映射到固定的 `approval_*` 错误码，且都不执行副作用。
 * fixture 说明：审批时钟固定在 2026-07-05T00:00:00.000Z；凭证 `expiresAt` 用 1783209900000
 * （2026-07-05T00:05:00Z，未过期）与 1783209599000（前 1 秒，已过期）区分两种情况；
 * 凭证里的参数哈希由 `toolApprovalArgsHash` 现算，保证与调用参数同源。
 * 设计来源：`docs/designs/2026-07-10-项目安全审计与修复规划.md`（D-009 审批）与
 * `docs/fixlog/20260623-agent生成任务类型错误.md`（派生资产任务类型回归）。
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ToolRegistry,
  buildAgentToolRegistry,
  createToolApprovalCredential,
  toolApprovalArgsHash,
} from "../toolRegistry.js";
import type {
  ProjectStateAccess,
  ToolApprovalCredential,
  ToolApprovalCredentialStatus,
  ToolContext,
} from "../types.js";
import { resolveWorkflowIntent } from "../workflowPolicy.js";

/** 最小 `ProjectStateAccess`：各方法返回固定成功值；要观察调用的用例自行覆盖对应方法。 */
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

/** 基础上下文：固定 project/session id，不带动审批字段（走 legacy 路径）。 */
function context(): ToolContext {
  return {
    projectId: "project-1",
    sessionId: "session-1",
    state: state(),
    enqueueInjection: () => {},
    runSubagent: async () => "",
  };
}

/** 两个普通读写工具的最小注册表；序列化顺序就是这里的注册顺序。 */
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

const APPROVAL_SECRET = "test-approval-secret";
const APPROVAL_ARGS = { kind: "story", data: { title: "demo" } };

/** 带审批的上下文：HMAC 密钥固定，`now` 冻结在 2026-07-05T00:00:00.000Z。 */
function approvalContext(): ToolContext {
  return {
    ...context(),
    projectId: "project-1",
    sessionId: "session-1",
    approval: {
      hmacSecret: APPROVAL_SECRET,
      now: () => new Date("2026-07-05T00:00:00.000Z"),
    },
  };
}

/** 造一条已签名凭证：默认 approved 且与 `approvalContext`、`APPROVAL_ARGS` 同上下文。 */
function approvalCredential(
  overrides: Partial<ToolApprovalCredential> & { status?: ToolApprovalCredentialStatus } = {},
): ToolApprovalCredential {
  return createToolApprovalCredential(
    {
      requestId: "approval-1",
      status: "approved",
      projectId: "project-1",
      sessionId: "session-1",
      turnId: "turn-1",
      toolCallId: "call-1",
      toolName: "approved_write",
      toolArgsHash: toolApprovalArgsHash(APPROVAL_ARGS),
      expiresAt: 1783209900000,
      policyVersion: "approval-policy-v1",
      ...overrides,
    },
    APPROVAL_SECRET,
  );
}

/** 一个声明了审批要求的工具；`calls` 用来证明副作用有没有发生。 */
function approvalRegistry(calls: unknown[]): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register({
    name: "approved_write",
    description: "Write with approval",
    parameters: z.object({
      kind: z.string(),
      data: z.record(z.unknown()),
    }),
    approval: { required: true, policyVersion: "approval-policy-v1" },
    execute: async (args) => {
      calls.push(args);
      return { ok: true };
    },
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
    // 回归：技能允许工具只有 `invoke_skill` 时曾把 request_user_feedback 一起滤掉，
    // 而系统提示又要求模型用它提问，模型于是调用了一个不在序列化集合里的工具，
    // 整轮以「工具不可用」失败收场。
    const names = buildAgentToolRegistry()
      .serialize({ allowed: ["read_project_state"] })
      .map((tool) => tool.name);
    expect(names).toContain("request_user_feedback"); // 恒可见，不受技能策略过滤
    expect(names).toContain("read_project_state"); // 策略显式允许
    expect(names).not.toContain("write_project_state"); // 仍被过滤掉
  });

  it("hides skill-scoped write_storyboard_rows from the base prefix, shows it only when allowed", () => {
    const registry = buildAgentToolRegistry();

    // 基础 agent（无技能策略）：重型结构化写入工具不得进入被缓存的冻结前缀，
    // 否则前缀会随技能策略漂移，缓存命中率掉下来。
    const base = registry.serialize().map((tool) => tool.name);
    expect(base).not.toContain("write_storyboard_rows");
    expect(base).toContain("write_project_state"); // 普通工具照常在列

    // 技能没有允许它：仍然隐藏。
    const otherSkill = registry
      .serialize({ allowed: ["read_project_state"] })
      .map((tool) => tool.name);
    expect(otherSkill).not.toContain("write_storyboard_rows");

    // 分镜技能显式允许它：这时才露面。
    const storyboardSkill = registry
      .serialize({ allowed: ["read_project_state", "write_storyboard_rows"] })
      .map((tool) => tool.name);
    expect(storyboardSkill).toContain("write_storyboard_rows");

    // 它仍在注册表里可执行，也是合法的策略名。
    expect(registry.get("write_storyboard_rows")).toBeDefined();
    expect(registry.validatePolicy({ allowed: ["write_storyboard_rows"] }).valid).toBe(true);
  });

  it("rejects empty storyboard row writes before they can be reported complete", async () => {
    await expect(
      buildAgentToolRegistry().execute(
        "write_storyboard_rows",
        { scriptEpisodeId: "sep_1", rows: [] },
        context(),
        { policy: { allowed: ["write_storyboard_rows"] } },
      ),
    ).resolves.toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        tool: "write_storyboard_rows",
        message: expect.stringContaining('"code": "too_small"'),
      },
    });
  });

  it("repairs object parameters sent as JSON text and still rejects text that is not JSON", async () => {
    const executed: unknown[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "write_state",
      description: "Write state",
      parameters: z.object({ kind: z.string(), data: z.record(z.unknown()) }),
      execute: async (args) => {
        executed.push(args);
        return { ok: true };
      },
    });

    await expect(
      tools.execute("write_state", { kind: "story", data: '{"title": "demo"}' }, context()),
    ).resolves.toEqual({ ok: true });
    expect(executed).toEqual([{ kind: "story", data: { title: "demo" } }]);

    await expect(
      tools.execute("write_state", { kind: "story", data: "not json" }, context()),
    ).resolves.toMatchObject({ error: { code: "invalid_tool_arguments" } });
    await expect(
      tools.execute("write_state", { kind: "story", data: "[1, 2]" }, context()),
    ).resolves.toMatchObject({ error: { code: "invalid_tool_arguments" } });
    expect(executed).toHaveLength(1);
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

  it("rejects task types that are not creatable through the agent task tool", async () => {
    const calls: unknown[] = [];
    const ctx = context();
    ctx.state.createTask = async (input) => {
      calls.push(input);
      return { taskId: "tsk_unexpected" };
    };
    const tools = buildAgentToolRegistry();

    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "prompt_generation",
          relatedObject: { kind: "storyboard", id: "sb_1" },
          model: null,
          description: "wrong entrypoint",
          payload: {},
        },
        ctx,
      ),
    ).resolves.toEqual({
      error: {
        code: "wrong_entrypoint",
        type: "prompt_generation",
        expected: ["standard_prompt_service"],
      },
    });

    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "video_prompt_generation",
          relatedObject: { kind: "video_track", id: "trk_1" },
          model: null,
          description: "legacy task",
          payload: {},
        },
        ctx,
      ),
    ).resolves.toEqual({
      error: {
        code: "legacy_task_type",
        type: "video_prompt_generation",
        replacement: "generate_object_prompt",
      },
    });

    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "export",
          relatedObject: null,
          model: null,
          description: "disabled task",
          payload: {},
        },
        ctx,
      ),
    ).resolves.toMatchObject({
      // `export` 已改为公开的页面入口任务（成片装配入口 D-513）：Agent 工具不可创建，按入口不符拒绝。
      error: {
        code: "wrong_entrypoint",
        type: "export",
      },
    });

    expect(calls).toEqual([]);
  });

  it("rejects route-incompatible tasks and missing-prerequisite writes before host side effects", async () => {
    const calls: unknown[] = [];
    const ctx = context();
    ctx.state.createTask = async (input) => {
      calls.push(input);
      return { taskId: "unexpected" };
    };
    ctx.state.write = async (...args) => {
      calls.push(args);
      return { ok: true };
    };
    const tools = buildAgentToolRegistry();

    ctx.workflowRoute = resolveWorkflowIntent({
      text: "规划本集制作",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    await expect(
      tools.execute(
        "create_generation_task",
        {
          type: "video_generation",
          relatedObject: { kind: "video_track", id: "trk_1" },
          model: null,
          description: "wrong stage",
          payload: {},
        },
        ctx,
      ),
    ).resolves.toMatchObject({ error: { code: "workflow_task_wrong_stage" } });

    ctx.workflowRoute = resolveWorkflowIntent({ text: "生成分镜", surface: "production" });
    await expect(
      tools.execute(
        "write_project_state",
        { kind: "storyboards", action: "upsert", data: { rows: [] } },
        ctx,
      ),
    ).resolves.toMatchObject({ error: { code: "workflow_prerequisite_missing" } });

    ctx.workflowRoute = resolveWorkflowIntent({
      text: "规划本集制作",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    await expect(
      tools.execute(
        "generate_object_prompt",
        {
          target: { kind: "video_track", id: "trk_1" },
          mode: "generate",
          expectedPromptFingerprint: null,
          authoringModel: null,
        },
        ctx,
      ),
    ).resolves.toMatchObject({ error: { code: "workflow_task_wrong_stage" } });
    expect(calls).toEqual([]);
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

  it("executes tools without approval metadata on the legacy path", async () => {
    await expect(
      registry().execute("write_state", { kind: "notes", data: { value: 1 } }, context()),
    ).resolves.toEqual({ ok: true });
  });

  it("requires approval only for destructive core actions", async () => {
    const tools = buildAgentToolRegistry();
    await expect(
      tools.execute(
        "write_project_state",
        { kind: "assets", action: "update", data: { id: "ast_1" } },
        context(),
      ),
    ).resolves.not.toMatchObject({ error: { code: "approval_required" } });
    for (const action of ["delete", "replace", "unlink"] as const) {
      await expect(
        tools.execute(
          "write_project_state",
          { kind: "assets", action, data: { ids: ["ast_1"] } },
          context(),
        ),
      ).resolves.toEqual({
        error: { code: "approval_required", tool: "write_project_state" },
      });
    }
    await expect(tools.execute("cancel_all_tasks", {}, context())).resolves.toEqual({
      error: { code: "approval_required", tool: "cancel_all_tasks" },
    });
    // D-007：专用整集写入也必须评估宿主的实际破坏效果，不再豁免审批。
    expect(tools.get("write_storyboard_rows")?.approval).toBeDefined();
  });

  it("executes an approval-required tool only with a matching approved credential", async () => {
    const calls: unknown[] = [];

    await expect(
      approvalRegistry(calls).execute("approved_write", APPROVAL_ARGS, approvalContext(), {
        toolCallId: "call-1",
        turnId: "turn-1",
        approvalCredential: approvalCredential(),
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toEqual([APPROVAL_ARGS]);
  });

  it("creates a bound pending approval without executing side effects", async () => {
    const calls: unknown[] = [];
    const requested: unknown[] = [];
    const ctx: ToolContext = {
      ...approvalContext(),
      approval: {
        hmacSecret: APPROVAL_SECRET,
        request: async (input) => {
          requested.push(input);
          return {
            requestId: "approval-pending",
            status: "requested",
            projectId: input.projectId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: input.toolCallId,
            toolName: input.toolName,
          };
        },
      },
    };

    await expect(
      approvalRegistry(calls).execute("approved_write", APPROVAL_ARGS, ctx, {
        toolCallId: "call-1",
        turnId: "turn-1",
      }),
    ).resolves.toMatchObject({
      error: { code: "approval_required" },
      approval: { requestId: "approval-pending", status: "requested" },
    });
    expect(calls).toEqual([]);
    expect(requested).toHaveLength(1);
  });

  it("rejects denied and invalidated approval credentials before executing", async () => {
    for (const [status, code] of [
      ["denied", "approval_denied"],
      ["invalidated", "approval_invalidated"],
    ] as const) {
      const calls: unknown[] = [];

      await expect(
        approvalRegistry(calls).execute("approved_write", APPROVAL_ARGS, approvalContext(), {
          toolCallId: "call-1",
          turnId: "turn-1",
          approvalCredential: approvalCredential({ status }),
        }),
      ).resolves.toEqual({ error: { code, tool: "approved_write" } });
      expect(calls).toEqual([]);
    }
  });

  it("rejects expired approval credentials before executing", async () => {
    for (const credential of [
      approvalCredential({ status: "expired" }),
      approvalCredential({ expiresAt: 1783209599000 }),
    ]) {
      const calls: unknown[] = [];

      await expect(
        approvalRegistry(calls).execute("approved_write", APPROVAL_ARGS, approvalContext(), {
          toolCallId: "call-1",
          turnId: "turn-1",
          approvalCredential: credential,
        }),
      ).resolves.toEqual({ error: { code: "approval_expired", tool: "approved_write" } });
      expect(calls).toEqual([]);
    }
  });

  it("rejects replayed approval credentials bound to another call context", async () => {
    const calls: unknown[] = [];

    await expect(
      approvalRegistry(calls).execute("approved_write", APPROVAL_ARGS, approvalContext(), {
        toolCallId: "call-2",
        turnId: "turn-1",
        approvalCredential: approvalCredential(),
      }),
    ).resolves.toEqual({ error: { code: "approval_replay", tool: "approved_write" } });
    expect(calls).toEqual([]);
  });

  it("rejects tampered arguments and signature mismatches before executing", async () => {
    const tamperedArgsCalls: unknown[] = [];
    await expect(
      approvalRegistry(tamperedArgsCalls).execute(
        "approved_write",
        { kind: "story", data: { title: "changed" } },
        approvalContext(),
        {
          toolCallId: "call-1",
          turnId: "turn-1",
          approvalCredential: approvalCredential(),
        },
      ),
    ).resolves.toEqual({
      error: { code: "approval_signature_mismatch", tool: "approved_write" },
    });
    expect(tamperedArgsCalls).toEqual([]);

    const badSignatureCalls: unknown[] = [];
    await expect(
      approvalRegistry(badSignatureCalls).execute(
        "approved_write",
        APPROVAL_ARGS,
        approvalContext(),
        {
          toolCallId: "call-1",
          turnId: "turn-1",
          approvalCredential: { ...approvalCredential(), signature: "bad-signature" },
        },
      ),
    ).resolves.toEqual({
      error: { code: "approval_signature_mismatch", tool: "approved_write" },
    });
    expect(badSignatureCalls).toEqual([]);
  });
});

describe("ToolRegistry contextSchema minimization", () => {
  function registryWithContextSchema(): {
    registry: ToolRegistry;
    seen: ToolContext[];
  } {
    const seen: ToolContext[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "read_only",
      description: "Read-only tool declaring a minimal context",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string().min(1),
        sessionId: z.string().min(1),
        state: z.object({}).passthrough(),
      }),
      execute: async (_args, ctx) => {
        seen.push(ctx);
        return {
          hasProjectId: typeof ctx.projectId === "string",
          hasSessionId: typeof ctx.sessionId === "string",
          hasState: !!ctx.state,
          hasApproval: !!ctx.approval,
          hasRunSubagent: typeof ctx.runSubagent === "function",
          hasRunSkillShellCommand: typeof ctx.runSkillShellCommand === "function",
          hasEnqueueInjection: typeof ctx.enqueueInjection === "function",
        };
      },
    });
    return { registry, seen };
  }

  it("passes minimized context when contextSchema is declared (越权字段不可访问)", async () => {
    const { registry, seen } = registryWithContextSchema();
    const result = await registry.execute("read_only", {}, context());

    expect(result).toEqual({
      hasProjectId: true,
      hasSessionId: true,
      hasState: true,
      hasApproval: false,
      hasRunSubagent: false,
      hasRunSkillShellCommand: false,
      hasEnqueueInjection: false,
    });
    expect(seen).toHaveLength(1);
    const ctx = seen[0];
    expect(ctx).toBeDefined();
    expect(Object.keys(ctx as ToolContext).sort()).toEqual(["projectId", "sessionId", "state"]);
  });

  it("fails fast with invalid_tool_context when required project/session is missing", async () => {
    const { registry, seen } = registryWithContextSchema();
    const incomplete: ToolContext = {
      ...context(),
      projectId: "",
      sessionId: "",
    };

    await expect(registry.execute("read_only", {}, incomplete)).resolves.toMatchObject({
      error: {
        code: "invalid_tool_context",
        tool: "read_only",
        violations: expect.arrayContaining([
          expect.objectContaining({ path: "projectId" }),
          expect.objectContaining({ path: "sessionId" }),
        ]),
      },
    });
    expect(seen).toEqual([]);
  });

  it("fails fast with invalid_tool_context when contextSchema receives wrong shape", async () => {
    const seen: ToolContext[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "needs_state_read",
      description: "Tool requiring state.read method",
      parameters: z.object({}),
      contextSchema: z.object({
        projectId: z.string(),
        state: z.object({
          read: z.function(),
        }),
      }),
      execute: async (_args, ctx) => {
        seen.push(ctx);
        return { ok: true };
      },
    });

    // ctx.state 缺 read 方法 -> schema invalid
    const wrongCtx: ToolContext = {
      projectId: "p1",
      sessionId: "s1",
      state: {
        read: undefined as unknown as ProjectStateAccess["read"],
        write: async () => null,
        searchMemory: async () => [],
        createTask: async () => null,
        cancelTask: async () => null,
        cancelAllTasks: async () => null,
      },
      enqueueInjection: () => {},
      runSubagent: async () => "",
    };

    await expect(registry.execute("needs_state_read", {}, wrongCtx)).resolves.toMatchObject({
      error: {
        code: "invalid_tool_context",
        tool: "needs_state_read",
        violations: expect.arrayContaining([
          expect.objectContaining({ path: expect.stringContaining("state") }),
        ]),
      },
    });
    expect(seen).toEqual([]);
  });

  it("legacy tools without contextSchema receive the full ToolContext", async () => {
    const seen: ToolContext[] = [];
    const registry = new ToolRegistry();
    registry.register({
      name: "legacy_tool",
      description: "No contextSchema",
      parameters: z.object({}),
      execute: async (_args, ctx) => {
        seen.push(ctx);
        return {
          hasProjectId: typeof ctx.projectId === "string",
          hasApproval: !!ctx.approval,
          hasRunSubagent: typeof ctx.runSubagent === "function",
          hasEnqueueInjection: typeof ctx.enqueueInjection === "function",
        };
      },
    });

    await expect(registry.execute("legacy_tool", {}, context())).resolves.toEqual({
      hasProjectId: true,
      hasApproval: false,
      hasRunSubagent: true,
      hasEnqueueInjection: true,
    });
    expect(seen).toHaveLength(1);
    // Legacy: 全部字段保留（含 runSubagent/enqueueInjection）
    const ctx = seen[0];
    expect(ctx).toBeDefined();
    expect(typeof (ctx as ToolContext).runSubagent).toBe("function");
    expect(typeof (ctx as ToolContext).enqueueInjection).toBe("function");
  });
});

describe("regression: 对象服务委托保留准入边界（2026-10-20）", () => {
  // 复盘：docs/fixlog/2026-10-20-agent-server-prompt-delegation.md。
  it.each(["asset", "derived_asset", "storyboard", "video_track"])(
    "明确 %s 目标可以从小说页委托标准服务",
    async (kind) => {
      const ctx = context();
      ctx.workflowRoute = resolveWorkflowIntent({ text: "继续", surface: "novel" });
      ctx.resolveObjectWorkflowRoute = (input) =>
        resolveWorkflowIntent({ ...input, text: "生成提示词", surface: "novel" });
      await expect(
        buildAgentToolRegistry().execute(
          "generate_object_prompt",
          { target: { kind, id: "target-1" }, mode: "regenerate" },
          ctx,
        ),
      ).resolves.toMatchObject({
        taskId: "tsk_prompt",
        input: { target: { kind, id: "target-1" } },
      });
      expect(ctx.workflowRoute.stage).toBe("novel");
    },
  );
  it.each(["generate_object_prompt", "create_generation_task"])(
    "%s 拒绝空白目标且不进入宿主",
    async (tool) => {
      let called = false;
      const ctx = context();
      ctx.resolveObjectWorkflowRoute = () => {
        called = true;
        return resolveWorkflowIntent({ text: "继续" });
      };
      ctx.state.generateObjectPrompt = async () => {
        called = true;
        return {};
      };
      ctx.state.createTask = async () => {
        called = true;
        return {};
      };
      const args =
        tool === "generate_object_prompt"
          ? { target: { kind: "asset", id: "  " } }
          : { type: "asset_image_generation", relatedObject: { kind: "asset", id: "  " } };
      await expect(buildAgentToolRegistry().execute(tool, args, ctx)).resolves.toMatchObject({
        error: { code: "invalid_tool_arguments" },
      });
      expect(called).toBe(false);
    },
  );
  it("没有目标不重路由，仍拒绝当前阶段不允许的媒体任务", async () => {
    let called = false;
    const ctx = context();
    ctx.workflowRoute = resolveWorkflowIntent({ text: "继续", surface: "novel" });
    ctx.resolveObjectWorkflowRoute = () => {
      called = true;
      return resolveWorkflowIntent({ text: "生成图片" });
    };
    await expect(
      buildAgentToolRegistry().execute(
        "create_generation_task",
        { type: "asset_image_generation" },
        ctx,
      ),
    ).resolves.toMatchObject({ error: { code: "workflow_task_wrong_stage" } });
    expect(called).toBe(false);
  });
  it("缺文本模型继续拒绝，服务端失败原样回传", async () => {
    let called = false;
    const ctx = context();
    ctx.resolveObjectWorkflowRoute = (input) =>
      resolveWorkflowIntent({
        ...input,
        text: "生成提示词",
        capabilities: { textModelAvailable: false },
      });
    ctx.state.generateObjectPrompt = async () => {
      called = true;
      return { error: "target_not_found" };
    };
    const args = { target: { kind: "asset", id: "missing" }, mode: "regenerate" };
    await expect(
      buildAgentToolRegistry().execute("generate_object_prompt", args, ctx),
    ).resolves.toMatchObject({
      error: { code: "workflow_prerequisite_missing", missing: ["text_model"] },
    });
    expect(called).toBe(false);
    ctx.resolveObjectWorkflowRoute = (input) =>
      resolveWorkflowIntent({ ...input, text: "生成提示词" });
    await expect(
      buildAgentToolRegistry().execute("generate_object_prompt", args, ctx),
    ).resolves.toEqual({ error: "target_not_found" });
  });
  it("对象路由不能越过技能工具白名单", async () => {
    let called = false;
    const ctx = context();
    ctx.resolveObjectWorkflowRoute = () => {
      called = true;
      return resolveWorkflowIntent({ text: "生成图片" });
    };
    await expect(
      buildAgentToolRegistry().execute(
        "generate_object_prompt",
        { target: { kind: "asset", id: "a" } },
        ctx,
        { policy: { allowed: ["read_project_state"] } },
      ),
    ).resolves.toMatchObject({ error: { code: "forbidden_tool" } });
    expect(called).toBe(false);
  });
});
