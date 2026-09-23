import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  StoryboardRowInputSchema,
  TaskType,
  assertTaskCreatable,
  stableStringify,
} from "@markartland/shared";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { type SkillSource, buildInvokeSkillTool, buildReadSkillResourceTool } from "./skills.js";
import type {
  InvalidToolContextResult,
  SerializedTool,
  ToolApprovalCredential,
  ToolCatalogEntry,
  ToolContext,
  ToolDef,
  ToolExecutionOptions,
  ToolPolicyValidation,
  ToolVisibilityPolicy,
} from "./types.js";
import { assertWorkflowSideEffect } from "./workflowPolicy.js";

/**
 * Minimal core toolset. Tool count is deliberately small: comic-drama
 * capabilities live in skills behind the invoke_skill meta-tool, so the
 * serialized tool schemas — part of the cached prefix — stay tiny and stable.
 */
export class ToolRegistry {
  private tools = new Map<string, ToolDef<any>>();

  register(tool: ToolDef<any>): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDef<any> | undefined {
    return this.tools.get(name);
  }

  list(): ToolDef<any>[] {
    return [...this.tools.values()];
  }

  catalog(): ToolCatalogEntry[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: zodToJsonSchema(tool.parameters, { $refStrategy: "none" }) as Record<
        string,
        unknown
      >,
      executable: typeof tool.execute === "function",
    }));
  }

  validatePolicy(policy?: ToolVisibilityPolicy): ToolPolicyValidation {
    if (!policy) return { valid: true, unknown: [], conflicts: [] };
    const names = new Set(this.tools.keys());
    const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
    const disallowed = new Set(policy.disallowed ?? []);
    const mentioned = new Set([...allowed, ...disallowed]);
    const unknown = [...mentioned].filter((name) => !names.has(name)).sort();
    const conflicts = [...allowed].filter((name) => disallowed.has(name)).sort();
    return {
      valid: unknown.length === 0 && conflicts.length === 0,
      unknown,
      conflicts,
    };
  }

  /** Stable serialization — same input always yields the same JSON (cache!). */
  serialize(policy?: ToolVisibilityPolicy): SerializedTool[] {
    return this.catalog()
      .filter(
        (tool) =>
          ALWAYS_AVAILABLE_TOOLS.has(tool.name) ||
          (isToolVisible(tool.name, policy) && !isSkillScopedHidden(tool.name, policy)),
      )
      .map(({ executable: _executable, ...tool }) => tool);
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    options: ToolExecutionOptions = {},
  ): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        error: {
          code: "unknown_tool",
          tool: name,
          available: this.list().map((candidate) => candidate.name),
        },
      };
    }
    const parsed = tool.parameters.safeParse(args);
    if (!parsed.success) return invalidToolArgumentsResult(name, args, parsed.error, tool);
    const approvalError = await validateApprovalBeforeExecute(tool, parsed.data, ctx, options);
    if (approvalError) return approvalError;
    const minimizedCtx = minimizeToolContext(tool, ctx);
    if ("error" in minimizedCtx) return minimizedCtx;
    try {
      return await tool.execute(parsed.data, minimizedCtx.ctx);
    } catch (err) {
      if (isRuntimeAbort(err)) throw err;
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

const APPROVAL_ERROR_CODES = {
  required: "approval_required",
  denied: "approval_denied",
  expired: "approval_expired",
  invalidated: "approval_invalidated",
  replay: "approval_replay",
  signatureMismatch: "approval_signature_mismatch",
} as const;

export function toolApprovalArgsHash(args: unknown): string {
  return createHash("sha256").update(stableStringify(args)).digest("hex");
}

export function createToolApprovalCredential(
  input: Omit<ToolApprovalCredential, "signature">,
  hmacSecret: string,
): ToolApprovalCredential {
  return {
    ...input,
    signature: signToolApprovalCredential(input, hmacSecret),
  };
}

async function validateApprovalBeforeExecute(
  tool: ToolDef<any>,
  parsedArgs: unknown,
  ctx: ToolContext,
  options: ToolExecutionOptions,
): Promise<unknown | undefined> {
  if (!tool.approval) return undefined;
  const approvalRequired =
    typeof tool.approval.required === "function"
      ? tool.approval.required(parsedArgs)
      : tool.approval.required;
  if (!approvalRequired) return undefined;
  const credential = options.approvalCredential ?? ctx.approval?.credential;
  const hmacSecret = ctx.approval?.hmacSecret;
  const toolCallId = options.toolCallId;
  const turnId = options.turnId ?? credential?.turnId;
  const argsHash = toolApprovalArgsHash(parsedArgs);

  if (!credential || !hmacSecret || !toolCallId || !turnId) {
    if (ctx.approval?.request && toolCallId && turnId) {
      const approval = await ctx.approval.request({
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        turnId,
        toolCallId,
        toolName: tool.name,
        toolArgs: parsedArgs as Record<string, unknown>,
        toolArgsHash: argsHash,
        policyVersion: tool.approval.policyVersion,
      });
      return { ...approvalError(APPROVAL_ERROR_CODES.required, tool.name), approval };
    }
    return approvalError(APPROVAL_ERROR_CODES.required, tool.name);
  }
  if (credential.status === "denied") return approvalError(APPROVAL_ERROR_CODES.denied, tool.name);
  if (credential.status === "expired")
    return approvalError(APPROVAL_ERROR_CODES.expired, tool.name);
  if (credential.status === "invalidated") {
    return approvalError(APPROVAL_ERROR_CODES.invalidated, tool.name);
  }
  if (credential.status !== "approved")
    return approvalError(APPROVAL_ERROR_CODES.required, tool.name);

  const bindingMatches =
    credential.projectId === ctx.projectId &&
    credential.sessionId === ctx.sessionId &&
    credential.turnId === turnId &&
    credential.toolCallId === toolCallId &&
    credential.toolName === tool.name &&
    credential.policyVersion === tool.approval.policyVersion;
  if (!bindingMatches) return approvalError(APPROVAL_ERROR_CODES.replay, tool.name);

  if (credential.toolArgsHash !== argsHash) {
    return approvalError(APPROVAL_ERROR_CODES.signatureMismatch, tool.name);
  }
  const expiresAt = credential.expiresAt;
  const now = (ctx.approval?.now?.() ?? new Date()).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return approvalError(APPROVAL_ERROR_CODES.expired, tool.name);
  }

  const expectedSignature = signToolApprovalCredential(
    {
      requestId: credential.requestId,
      status: credential.status,
      projectId: credential.projectId,
      sessionId: credential.sessionId,
      turnId: credential.turnId,
      toolCallId: credential.toolCallId,
      toolName: credential.toolName,
      toolArgsHash: credential.toolArgsHash,
      expiresAt: credential.expiresAt,
      policyVersion: credential.policyVersion,
    },
    hmacSecret,
  );
  if (!constantTimeEqual(credential.signature, expectedSignature)) {
    return approvalError(APPROVAL_ERROR_CODES.signatureMismatch, tool.name);
  }
  return undefined;
}

function approvalError(
  code: (typeof APPROVAL_ERROR_CODES)[keyof typeof APPROVAL_ERROR_CODES],
  tool: string,
): { error: { code: string; tool: string } } {
  return { error: { code, tool } };
}

function signToolApprovalCredential(
  input: Omit<ToolApprovalCredential, "signature">,
  hmacSecret: string,
): string {
  return createHmac("sha256", hmacSecret).update(stableStringify(input)).digest("hex");
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function invalidToolArgumentsResult(
  name: string,
  received: Record<string, unknown>,
  error: z.ZodError,
  tool: ToolDef<any>,
): unknown {
  return {
    error: {
      code: "invalid_tool_arguments",
      tool: name,
      message: `Invalid arguments for ${name}: ${error.message}`,
      received,
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
      expectedSchema: zodToJsonSchema(tool.parameters, { $refStrategy: "none" }),
      retry: toolArgumentRetryHint(name),
    },
  };
}

/**
 * If the tool declares a `contextSchema`, validate `ctx` against it and return
 * only the declared top-level fields. Missing required fields or schema
 * violations fail fast with `invalid_tool_context` — the tool never executes.
 * Tools without `contextSchema` receive the full `ToolContext` (legacy path).
 */
function minimizeToolContext(
  tool: ToolDef<any>,
  ctx: ToolContext,
): { ctx: ToolContext } | InvalidToolContextResult {
  if (!tool.contextSchema) return { ctx };
  const result = tool.contextSchema.safeParse(ctx);
  if (!result.success) {
    return {
      error: {
        code: "invalid_tool_context",
        tool: tool.name,
        violations: result.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    };
  }
  const shape =
    tool.contextSchema instanceof z.ZodObject
      ? tool.contextSchema.shape
      : isZodObjectLike(tool.contextSchema)
        ? (tool.contextSchema as { shape: Record<string, unknown> }).shape
        : null;
  if (!shape) return { ctx: result.data as ToolContext };
  const minimized: Record<string, unknown> = {};
  const source = ctx as unknown as Record<string, unknown>;
  for (const key of Object.keys(shape)) {
    if (key in source) minimized[key] = source[key];
  }
  return { ctx: minimized as unknown as ToolContext };
}

function isZodObjectLike(schema: unknown): schema is { shape: Record<string, unknown> } {
  return (
    !!schema &&
    typeof schema === "object" &&
    typeof (schema as { shape?: unknown }).shape === "object" &&
    (schema as { shape: unknown }).shape !== null
  );
}

function toolArgumentRetryHint(name: string): string {
  if (name === "read_project_state") {
    return 'Retry with a JSON object like {"kind":"script_workspace","query":{"kind":"strategy"}} or {"kind":"assets"}. The "kind" field is required.';
  }
  if (name === "write_project_state") {
    return 'Retry with a JSON object like {"kind":"script_workspace","action":"upsert","data":{"kind":"strategy","content":"..."}}. The "kind" and "data" fields are required.';
  }
  if (name === "invoke_skill") {
    return 'Retry with {"skill_name":"<skill name>","task":"<concrete task>","arguments":"<optional string>"}.';
  }
  if (name === "create_generation_task") {
    return 'Retry with a task type from expectedSchema. For a derived asset image use {"type":"derived_asset_generation","relatedObject":{"kind":"derived_asset","id":"<derived asset id>"},"model":null,"description":"Generate derived image","payload":{}}. Do not use "image" as the task type.';
  }
  if (name === "write_storyboard_rows") {
    return "Repair each field named in error.issues[].path (for example rows.0.characterBindings.0.characterAssetId), then retry the complete episode row set.";
  }
  return "Retry with a JSON object that satisfies expectedSchema.";
}

/**
 * Tools that stay visible no matter what an active skill's tool policy allows.
 * Pausing to ask the user (request_user_feedback) is a cross-cutting capability:
 * a skill restricting tools to e.g. [invoke_skill] must not strip the agent's
 * ability to ask a question, or the model — told to use it — calls a tool that
 * isn't in the serialized set and the whole turn dies with "unavailable tool".
 */
const ALWAYS_AVAILABLE_TOOLS = new Set(["request_user_feedback"]);

/**
 * Heavy, schema-rich structured-write tools that must NOT bloat the frozen base
 * tool prefix (the cached prompt). They are surfaced only when a skill's tool
 * policy explicitly allows them — i.e. while that production stage is active.
 * Phase 2 of the structured-output migration introduces `write_storyboard_rows`.
 */
const SKILL_SCOPED_TOOLS = new Set(["write_storyboard_rows"]);

/** A skill-scoped tool is hidden unless the active policy explicitly allows it. */
function isSkillScopedHidden(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!SKILL_SCOPED_TOOLS.has(name)) return false;
  const allowed = new Set([...(policy?.allowed ?? []), ...(policy?.always ?? [])]);
  return !allowed.has(name);
}

function isToolVisible(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!policy) return true;
  const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
  const disallowed = new Set(policy.disallowed ?? []);
  if (allowed.size > 0 && !allowed.has(name)) return false;
  return !disallowed.has(name);
}

function isRuntimeAbort(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  return err instanceof Error && /abort|timed out/i.test(`${err.name} ${err.message}`);
}

/** The state kinds readable/writable through project-state tools. */
const StateKind = z.enum([
  "novels",
  "story_bible",
  "novel_memory",
  "script_workspace",
  "script_episode",
  "script_episodes",
  // alias of episode_production_workspace — kept for older skill text;
  // both require a scriptEpisodeId
  "production_workspace",
  "episode_production_workspace",
  "script_episode_assets",
  "chapter_events",
  "chapters",
  "character_bios",
  "worldbuilding",
  "episode_outlines",
  "assets",
  "derived_assets",
  "storyboards",
  "storyboard_assets",
  "video_tracks",
  "video_track_storyboards",
  "video_track_references",
  "director_style",
  "genre_strategy",
  "creative_memory",
  // 视听创作方案 state kinds (T-E06-F01-040)
  "creative_plan",
  "operation_graph",
  "production_operations",
  "production_materials",
  "production_gates",
  "production_groups",
  "native_av_operations",
  "tasks",
]);

const StateAction = z.enum([
  "upsert",
  "create",
  "update",
  "replace",
  "delete",
  "link",
  "unlink",
  "reorder",
]);

export function buildCoreTools(): ToolDef<any>[] {
  return [
    {
      name: "read_project_state",
      description:
        "Read structured project state (script episodes, planning workspaces, events, assets, storyboards, tracks, memory…). Production state (episode_production_workspace, storyboards, video_tracks) is scoped to one script episode — pass { scriptEpisodeId } in query. Use this instead of asking the user to paste content.",
      parameters: z.object({
        kind: StateKind,
        query: z
          .record(z.unknown())
          .optional()
          .describe("Filter, e.g. { ids: [...], episode: 3, scriptEpisodeId: 'sep_…' }"),
      }),
      execute: (args, ctx) => ctx.state.read(args.kind, args.query),
    },
    {
      name: "write_project_state",
      description:
        "Create, update, replace, delete, link, unlink, or reorder structured project state. Omit action for legacy upsert behavior. Chapter events require chapterId; order is a zero-based in-chapter insertion position and omission appends. Supports novels, chapters, script episodes, episode production workspaces, assets, derived assets, storyboards, video tracks, joins, memories, and production documents.",
      parameters: z.object({
        kind: StateKind,
        action: StateAction.optional().default("upsert"),
        data: z.record(z.unknown()),
      }),
      approval: {
        required: (args) => {
          const action = (args as { action?: unknown }).action;
          return action === "replace" || action === "delete" || action === "unlink";
        },
        policyVersion: "security-dangerous-v1",
      },
      execute: (args, ctx) =>
        executeGuardedStateWrite(
          ctx,
          () => ctx.state.write(args.kind, args.data, args.action),
          stateWriteSatisfiedPrerequisites(args.data),
        ),
    },
    {
      name: "write_storyboard_rows",
      description:
        "Write an episode's full storyboard shot set as structured, validated rows (replaces authoring a Markdown <storyboardTable>). Each row carries typed sceneAssetId, characterBindings, propAssetIds, blocking and continuityState. Validation failures return row/field issue paths for repair. This REPLACES the episode's existing shots atomically — no leftover from a previous extraction. Pass scriptEpisodeId explicitly.",
      parameters: z.object({
        scriptEpisodeId: z.string(),
        rows: z.array(StoryboardRowInputSchema).min(1),
      }),
      execute: (args, ctx) =>
        executeGuardedStateWrite(
          ctx,
          () =>
            ctx.state.write(
              "storyboards",
              {
                scriptEpisodeId: args.scriptEpisodeId,
                storyboardSchemaVersion: 1,
                // Preserve the complete validated schema across the tool/host
                // boundary. The DB host owns the sole projection into its
                // loose write shape and all transactional relation checks.
                rows: args.rows,
              },
              "replace",
            ),
          ["scriptEpisodeId"],
        ),
    },
    {
      name: "search_creative_memory",
      description:
        "Search project-level creative memory: user preferences, character consistency rules, style locks, model habits, revision feedback.",
      parameters: z.object({ query: z.string() }),
      execute: (args, ctx) => ctx.state.searchMemory(args.query),
    },
    {
      name: "search_agent_archive",
      description:
        "Search archived conversation chunks by session, topic, title, or content. Returns a paginated, length-bounded preview with its source session and chunk; unavailable legacy or missing chunks remain explicit.",
      parameters: z.object({
        query: z.string().trim().min(1).max(256),
        offset: z.number().int().nonnegative().default(0),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      execute: (args, ctx) => ctx.state.read("agent_archive_search", args),
    },
    {
      name: "read_agent_archive_chunk",
      description:
        "Read one archived conversation chunk by its source session and chunk index. Content is length-bounded and unavailable legacy or missing chunks remain explicit.",
      parameters: z.object({
        sessionId: z.string().min(1),
        chunkIndex: z.number().int().nonnegative(),
        maxChars: z.number().int().positive().max(24_000).optional(),
      }),
      execute: (args, ctx) => ctx.state.read("agent_archive_read", args),
    },
    {
      name: "generate_object_prompt",
      description:
        "Generate or regenerate the prompt for exactly one existing asset, derived asset, storyboard, or video track through the standard dependency-checked task service.",
      parameters: z.object({
        target: z.object({
          kind: z.enum(["asset", "derived_asset", "storyboard", "video_track"]),
          id: z.string(),
        }),
        mode: z.enum(["generate", "regenerate"]).default("generate"),
        expectedPromptFingerprint: z.string().nullable().default(null),
        authoringModel: z.string().nullable().default(null),
      }),
      execute: async (args, ctx) => {
        if (ctx.workflowRoute) {
          const routePolicy = assertWorkflowSideEffect(ctx.workflowRoute, {
            kind: "object_prompt",
            targetStage:
              args.target.kind === "storyboard"
                ? "storyboard"
                : args.target.kind === "video_track"
                  ? "video"
                  : "asset",
            satisfies: args.target.kind === "storyboard" ? ["scriptEpisodeId"] : [],
          });
          if (!routePolicy.ok) return { error: routePolicy.error };
        }
        if (!ctx.state.generateObjectPrompt) {
          return { error: "generate_object_prompt is unavailable in this host" };
        }
        return ctx.state.generateObjectPrompt(args);
      },
    },
    {
      name: "create_generation_task",
      description:
        "Enqueue an asynchronous media generation task (asset image, derived asset image, storyboard image, image flow, video, voice binding, export). Prompt authoring must use generate_object_prompt. Returns the task id; poll via read_project_state kind=tasks. Note: tts_generation, video_lipsync, and standalone voice_binding task types are legacy-only — new 视听创作方案 graphs must use create_native_av_task instead.",
      parameters: z.object({
        type: TaskType,
        relatedObject: z.object({ kind: z.string(), id: z.string() }).nullable().default(null),
        model: z.string().nullable().default(null),
        description: z.string().default(""),
        payload: z.record(z.unknown()).default({}),
      }),
      execute: async (args, ctx) => {
        if (ctx.workflowRoute) {
          const routePolicy = assertWorkflowSideEffect(ctx.workflowRoute, {
            kind: "task_enqueue",
            taskType: args.type,
            satisfies: taskSatisfiedPrerequisites(args.relatedObject, args.payload),
          });
          if (!routePolicy.ok) return { error: routePolicy.error };
        }
        const policy = assertTaskCreatable({ type: args.type, entrypoint: "agent_tool" });
        if (!policy.ok) return { error: policy.error };
        return ctx.state.createTask(args);
      },
    },
    {
      name: "cancel_task",
      description:
        "Cancel a single asynchronous task by id. This stops pending or running tasks; completed, failed, or already-cancelled tasks are left unchanged.",
      parameters: z.object({
        taskId: z.string(),
      }),
      execute: (args, ctx) => ctx.state.cancelTask(args.taskId),
    },
    {
      name: "create_native_av_task",
      description:
        "[视听创作方案] Enqueue a native audio+video generation task for an operation node. Supports H3 FL2VA/Ref2VA and Seedance 2.5 (text/reference/edit/extend) modes. Use instead of create_generation_task for native AV operations. Legacy TTS/lipsync tools should not be created for new graphs.",
      parameters: z.object({
        operationId: z.string().describe("The operation node id in the operation graph"),
        mode: z
          .enum([
            "h3_fl2va",
            "h3_ref2va",
            "seedance_text",
            "seedance_reference",
            "seedance_edit",
            "seedance_extend",
          ])
          .describe("Native audio+video generation mode"),
        deploymentId: z.string().describe("Deployment binding id (e.g. h3.local.comfy.fl2va)"),
        description: z.string().default(""),
        payload: z.record(z.unknown()).default({}),
      }),
      execute: async (args, ctx) => {
        if (ctx.workflowRoute) {
          const routePolicy = assertWorkflowSideEffect(ctx.workflowRoute, {
            kind: "task_enqueue",
            taskType: "native_av_generation",
            satisfies: ["operationId"],
          });
          if (!routePolicy.ok) return { error: routePolicy.error };
        }
        return ctx.state.createTask({
          type: "native_av_generation",
          relatedObject: { kind: "production_operation", id: args.operationId },
          model: args.deploymentId,
          description: args.description,
          payload: { ...args.payload, mode: args.mode, deploymentId: args.deploymentId },
        });
      },
    },
    {
      name: "cancel_all_tasks",
      description:
        "Cancel all unfinished asynchronous tasks in the current project. Unfinished means pending or running; completed, failed, and already-cancelled tasks are left unchanged.",
      parameters: z.object({}),
      approval: { required: true, policyVersion: "security-dangerous-v1" },
      execute: (_args, ctx) => ctx.state.cancelAllTasks(),
    },
    {
      name: "manage_todos",
      description: "Maintain the working todo list for the current creative goal.",
      parameters: z.object({
        action: z.enum(["set", "check", "clear", "list"]),
        items: z.array(z.string()).default([]),
      }),
      execute: async (args, ctx) =>
        ctx.state.write("creative_memory", {
          kind: "todo",
          action: args.action,
          items: args.items,
        }),
    },
    {
      name: "request_user_feedback",
      description:
        "Ask the user a clarifying question when a creative decision is genuinely theirs. Provide short choices so the UI can render clickable options.",
      parameters: z.object({
        question: z.string(),
        choices: z
          .array(
            z.object({
              label: z.string(),
              value: z.string(),
            }),
          )
          .default([]),
      }),
      execute: async (args) => ({
        pendingUserQuestion: {
          question: args.question,
          choices: args.choices,
        },
      }),
    },
  ];
}

async function executeGuardedStateWrite(
  ctx: ToolContext,
  write: () => Promise<unknown>,
  satisfies: readonly string[] = [],
): Promise<unknown> {
  if (ctx.workflowRoute) {
    const policy = assertWorkflowSideEffect(ctx.workflowRoute, { kind: "state_write", satisfies });
    if (!policy.ok) return { error: policy.error };
  }
  return await write();
}

function stateWriteSatisfiedPrerequisites(data: Record<string, unknown>): string[] {
  return typeof data.scriptEpisodeId === "string" && data.scriptEpisodeId
    ? ["scriptEpisodeId"]
    : [];
}

function taskSatisfiedPrerequisites(
  relatedObject: { kind: string; id: string } | null,
  payload: Record<string, unknown>,
): string[] {
  const satisfied: string[] = [];
  if (typeof payload.scriptEpisodeId === "string" && payload.scriptEpisodeId) {
    satisfied.push("scriptEpisodeId");
  }
  if (relatedObject?.id) {
    if (relatedObject.kind === "video_track") satisfied.push("video_track");
    if (relatedObject.kind === "audio_binding" || relatedObject.kind === "storyboard") {
      satisfied.push("audio_binding");
    }
    // 视听创作方案 operation types (T-E06-F01-040)
    if (relatedObject.kind === "production_operation") satisfied.push("production_operation");
    if (relatedObject.kind === "production_material") satisfied.push("production_material");
    if (relatedObject.kind === "production_gate") satisfied.push("production_gate");
  }
  return satisfied;
}

export function buildAgentToolRegistry(skills?: SkillSource): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of buildCoreTools()) registry.register(tool);
  if (skills?.index().length) {
    registry.register(buildInvokeSkillTool(skills, registry));
    registry.register(buildReadSkillResourceTool(skills));
  }
  return registry;
}
