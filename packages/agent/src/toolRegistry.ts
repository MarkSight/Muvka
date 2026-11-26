/**
 * 工具注册表与核心工具集：注册工具、按可见性策略序列化给模型、执行前依次做参数校验、
 * 审批校验和上下文裁剪。
 *
 * 设计取舍：核心工具刻意少。漫画短剧的能力都挂在 `invoke_skill` 后面的技能里，序列化出去
 * 的工具表是缓存前缀的一部分，越少越稳定（新增核心工具 = 让所有会话的前缀失效）。
 *
 * 执行次序（`ToolRegistry.execute`）：未知工具 → zod 参数校验 → 审批 → `contextSchema`
 * 裁剪 → 执行。任一步失败都返回 `{ error }` 结果给模型，模型据此修正后重试；但运行时的
 * abort 会继续抛出，交给会话取消整轮，不当作可重试的工具错误。
 *
 * 安全边界：审批凭证是 HMAC 签名的，绑定 project/session/turn/toolCall/工具名/参数 hash/
 * 策略版本/过期时间，逐项核对后用常量时间比较——任何一项不符都拒绝执行。
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  StoryboardRowInputSchema,
  TaskType,
  assertTaskCreatable,
  stableStringify,
} from "@muvka/shared";
import { z } from "zod";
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
 * 极简核心工具集。工具数量刻意压小：漫画短剧的能力都在 `invoke_skill` 后面的技能里，
 * 序列化出去的工具 schema 是缓存前缀的一部分，越小越稳定。
/**
 * 把工具参数 schema 转成 JSON Schema。
 *
 * 用 zod 4 自带的 `z.toJSONSchema`：它直接内联展开定义，不需要 `$ref` 解引用。第三方
 * `zod-to-json-schema` 只认 zod 3 的内部结构，遇到 zod 4 schema 会静默产出只有 `$schema`
 * 的空对象，模型因此看不到任何参数（见 2026-11 zod 4 迁移记录）。
 *
 * `io: "input"` 是必须的：工具参数描述的是模型要提交的入参，且不少 schema 带 `.transform()`
 * 或 `.default()`，按输出侧序列化会直接抛 `Transforms cannot be represented in JSON Schema`。
 */
function toolParametersJsonSchema(parameters: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(parameters, { io: "input" }) as Record<string, unknown>;
}

/** 工具注册表：按名字保存工具定义，并负责目录序列化与可见性策略校验。 */
export class ToolRegistry {
  private tools = new Map<string, ToolDef<any>>();

  /** 注册一个工具；同名重复注册直接抛错，避免两个模块悄悄互相覆盖。 */
  register(tool: ToolDef<any>): void {
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  /** 按名字取工具定义；未注册返回 `undefined`。 */
  get(name: string): ToolDef<any> | undefined {
    return this.tools.get(name);
  }

  /** 按注册顺序列出全部工具。 */
  list(): ToolDef<any>[] {
    return [...this.tools.values()];
  }

  /**
   * 生成工具目录：把 zod 参数转成 JSON Schema（`z.toJSONSchema` 直接内联展开，定义不需要
   * 解引用），并标出可执行性。技能渲染工具清单和序列化给模型都走这里。
   */
  catalog(): ToolCatalogEntry[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: toolParametersJsonSchema(tool.parameters),
      executable: typeof tool.execute === "function",
    }));
  }

  /**
   * 校验一份工具可见性策略：工具名都得在注册表里，且不能同时出现在允许集合和
   * `disallowed` 里。技能声明的工具名打错字会在这里被抓住，而不是等到运行时报
   * `unknown_tool`。
   */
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

  /**
   * 序列化成发给模型的工具表。顺序 = 注册顺序，输出必须稳定：同一输入永远得到同一 JSON，
   * 这是缓存命中的前提。
   *
   * 过滤规则：`ALWAYS_AVAILABLE_TOOLS` 恒在；技能专属重工具只在该策略显式允许时出现；
   * `executable` 字段剥掉，模型不需要知道。
   */
  serialize(policy?: ToolVisibilityPolicy): SerializedTool[] {
    return this.catalog()
      .filter((tool) => isToolAllowed(tool.name, policy))
      .map(({ executable: _executable, ...tool }) => tool);
  }

  /**
   * 执行一次工具调用，把失败统一转成 `{ error }` 结果返回（不抛给循环）。
   *
   * 失败码：`unknown_tool`（没注册）、`invalid_tool_arguments`（参数不合 schema，附带期望
   * schema 与重试提示）、`invalid_tool_context`（工具声明的上下文 schema 不满足）、
   * 以及审批相关的 `approval_*`。工具自身抛错时取其 message 作为错误文本。
   * 运行时 abort 例外：继续向上抛，让会话取消而不是进入模型的重试循环。
   */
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
    if (
      !isToolAllowed(name, options.policy) ||
      (options.toolNames && !options.toolNames.includes(name) && !ALWAYS_AVAILABLE_TOOLS.has(name))
    ) {
      return { error: { code: "forbidden_tool", tool: name } };
    }
    let parsed = tool.parameters.safeParse(args);
    if (!parsed.success) {
      // 本地模型常把对象 / 数组参数写成 JSON 文本：能解析就改写后重验一次，解析不了仍按原参数报错。
      const repaired = repairJsonTextArguments(args, parsed.error);
      if (repaired) {
        const retried = tool.parameters.safeParse(repaired);
        if (retried.success) parsed = retried;
      }
    }
    if (!parsed.success) return invalidToolArgumentsResult(name, args, parsed.error, tool);
    const executionCtx = { ...ctx, writeApprovalVersion: undefined };
    const approvalError = await validateApprovalBeforeExecute(
      tool,
      parsed.data,
      executionCtx,
      options,
    );
    if (approvalError) return approvalError;
    const minimizedCtx = minimizeToolContext(tool, executionCtx);
    if ("error" in minimizedCtx) return minimizedCtx;
    try {
      return await tool.execute(parsed.data, minimizedCtx.ctx);
    } catch (err) {
      if (isRuntimeAbort(err)) throw err;
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
}

/**
 * 把「期望对象 / 数组却收到字符串」的顶层参数按 JSON 解析；没有可改的参数、或解析结果类型不对时返回 null。
 * 只看顶层键：嵌套位置的类型错误保持原样，交给模型按错误提示自己改。
 */
function repairJsonTextArguments(
  args: Record<string, unknown>,
  error: z.ZodError,
): Record<string, unknown> | null {
  let repaired: Record<string, unknown> | null = null;
  for (const issue of error.issues) {
    // zod 4 的公开 issue 只带 `expected`/`code`/`path`/`message`，不再有 v3 的 `received`；
    // 「实参是字符串」由下面 `typeof value !== "string"` 直接从原始参数判定。
    if (issue.code !== "invalid_type" || issue.path.length !== 1) {
      continue;
    }
    const key = issue.path[0];
    if (typeof key !== "string") continue;
    const value = args[key];
    if (typeof value !== "string") continue;
    try {
      const parsedValue: unknown = JSON.parse(value.trim());
      const isObject = typeof parsedValue === "object" && parsedValue !== null;
      if (!isObject || Array.isArray(parsedValue) !== (issue.expected === "array")) continue;
      repaired = { ...(repaired ?? args), [key]: parsedValue };
    } catch {
      // 不是合法 JSON 文本：保持原样
    }
  }
  return repaired;
}

/**
 * 审批失败的稳定错误码。前五个对应凭证状态与绑定不符，`signatureMismatch` 同时表示
 * 「参数被改过」和「签名伪造」——对模型来说处理方式一样：重新发起审批。
 * `required` 也用于「凭证没到、但审批请求已发出」的第一次调用。
 */
const APPROVAL_ERROR_CODES = {
  required: "approval_required",
  denied: "approval_denied",
  expired: "approval_expired",
  invalidated: "approval_invalidated",
  replay: "approval_replay",
  signatureMismatch: "approval_signature_mismatch",
} as const;

/**
 * 工具参数的指纹：稳定序列化（键序无关）后取 sha256 hex。
 * 审批凭证把它和具体参数绑在一起，参数改一个字符指纹就变，旧凭证作废。
 */
export function toolApprovalArgsHash(args: unknown): string {
  return createHash("sha256").update(stableStringify(args)).digest("hex");
}

/**
 * 给审批凭证补上 HMAC-SHA256 签名（hex）。签名覆盖除 `signature` 外的所有字段，
 * 因此宿主只能签自己构造的凭证；客户端伪造 binding 字段会验签失败。
 */
export function createToolApprovalCredential(
  input: Omit<ToolApprovalCredential, "signature">,
  hmacSecret: string,
): ToolApprovalCredential {
  return {
    ...input,
    signature: signToolApprovalCredential(input, hmacSecret),
  };
}

/**
 * 工具执行前的审批判定。返回 `undefined` 表示放行，否则返回给模型的 `{ error }` 结果。
 *
 * 判定顺序：
 *   1. 工具不需要审批（或按参数判断不需要）→ 放行；
 *   2. 缺凭证、密钥、toolCallId 或 turnId → 走审批流程：有 `request` 钩子就发起审批，
 *      把审批事件一并返回给界面；没有就只报 `approval_required`；
 *   3. 凭证状态 denied/expired/invalidated 拒绝；其余非 approved 状态按待审批处理；
 *   4. 绑定字段（project/session/turn/toolCall/工具名/策略版本）任一不符 →
 *      `approval_replay`：这张凭证不是给这次调用的；
 *   5. 参数 hash 不符 → `approval_signature_mismatch`；
 *   6. 过期时刻缺失或已过 → `approval_expired`（时钟从 `ctx.approval.now` 取，便于测试）；
 *   7. 重算 HMAC 并常量时间比较签名，不符 → `approval_signature_mismatch`。
 */
async function validateApprovalBeforeExecute(
  tool: ToolDef<any>,
  parsedArgs: unknown,
  ctx: ToolContext,
  options: ToolExecutionOptions,
): Promise<unknown | undefined> {
  if (!tool.approval) return undefined;
  let resolved: import("./types.js").StateWriteApproval | undefined;
  try {
    resolved = await tool.approval.resolve?.(parsedArgs, ctx);
  } catch {
    return { error: { code: "approval_assessment_failed", tool: tool.name } };
  }
  const approvalRequired =
    resolved?.required ??
    (typeof tool.approval.required === "function"
      ? tool.approval.required(parsedArgs)
      : tool.approval.required);
  const policyVersion = resolved?.policyVersion ?? tool.approval.policyVersion;
  ctx.writeApprovalVersion = resolved?.stateVersion;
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
        policyVersion,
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
    credential.policyVersion === policyVersion;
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

/** 统一构造审批错误结果：只暴露错误码和工具名，不回显凭证细节。 */
function approvalError(
  code: (typeof APPROVAL_ERROR_CODES)[keyof typeof APPROVAL_ERROR_CODES],
  tool: string,
): { error: { code: string; tool: string } } {
  return { error: { code, tool } };
}

/** 对除 `signature` 外的凭证字段做 HMAC-SHA256；键序由 `stableStringify` 固定。 */
function signToolApprovalCredential(
  input: Omit<ToolApprovalCredential, "signature">,
  hmacSecret: string,
): string {
  return createHmac("sha256", hmacSecret).update(stableStringify(input)).digest("hex");
}

/**
 * 常量时间比较两个 hex 签名，避免用比较耗时侧信道猜签名。
 * 先比长度：`timingSafeEqual` 长度不等会抛，而且长度本身不是秘密。
 */
function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * 参数不合 schema 时的结果。除了逐条 issue 的路径与消息，还带上期望 schema 和一段
 * 针对该工具的重试示例，让模型能照抄改参。`received` 一并回显，便于排查是模型编造
 * 字段还是 schema 变了。
 */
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
      expectedSchema: toolParametersJsonSchema(tool.parameters),
      retry: toolArgumentRetryHint(name),
    },
  };
}

/**
 * 工具声明了 `contextSchema` 时，按它校验 `ctx` 并只回传声明过的顶层字段：工具拿不到
 * 未声明的上下文（如 `approval`、`runSubagent`），减少误用面。校验失败快速失败并回
 * `invalid_tool_context`，工具不执行；没声明 `contextSchema` 的工具拿到完整
 * `ToolContext`（兼容老路径）。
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
  // projectId/sessionId 是 ToolContext 的必填隔离键：即使 schema 未声明也必须保留，
  // 否则裁剪结果真的缺这两个键，下面的断言会把缺键风险掩盖掉。
  for (const key of ["projectId", "sessionId"] as const) {
    minimized[key] = source[key];
  }
  for (const key of Object.keys(shape)) {
    if (key in source) minimized[key] = source[key];
  }
  return { ctx: minimized as unknown as ToolContext };
}

/**
 * `instanceof z.ZodObject` 不成立时的兜底：按有没有 `shape` 属性判断是不是对象 schema。
 * 跨 zod 副本加载的 schema 过不了 `instanceof`，只靠它会把所有字段都当成声明过的传下去。
 * 两种判断都拿不到 shape 时，退回「整份校验后的 ctx 原样传给工具」。
 */
function isZodObjectLike(schema: unknown): schema is { shape: Record<string, unknown> } {
  return (
    !!schema &&
    typeof schema === "object" &&
    typeof (schema as { shape?: unknown }).shape === "object" &&
    (schema as { shape: unknown }).shape !== null
  );
}

/**
 * 给几个高频工具的重试提示，内容是可照抄的 JSON 示例。写死的字符串是为了让模型一眼
 * 看出参数结构；`create_generation_task` 那条专门强调派生图任务类型不叫 `"image"`，
 * 因为 `TaskType` 枚举里没有这个值（只有 `derived_asset_generation` 等全名）。
 */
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
 * 不受技能工具策略限制、始终可见的工具。
 *
 * 向用户提问（`request_user_feedback`）是跨能力的动作：技能把工具限定成 `[invoke_skill]`
 * 时，如果不放行它，而提示词又要求模型「给选项就调这个工具」，模型就会调用一个不在
 * 序列化集合里的工具，整轮以「工具不可用」失败。
 */
const ALWAYS_AVAILABLE_TOOLS = new Set(["request_user_feedback"]);

/**
 * 结构复杂、schema 很大的结构化写入工具，不能塞进冻结的基础工具前缀（缓存前缀）。
 * 只有在技能的可见性策略显式允许时才露面，也就是对应生产阶段正在跑的时候。
 * `write_storyboard_rows` 是结构化输出迁移时引入的重工具。
 */
const SKILL_SCOPED_TOOLS = new Set(["write_storyboard_rows"]);

/** 下发与执行共用判据；唯一基础例外是无写入副作用的用户提问。 */
function isToolAllowed(name: string, policy?: ToolVisibilityPolicy): boolean {
  return (
    ALWAYS_AVAILABLE_TOOLS.has(name) ||
    (isToolVisible(name, policy) && !isSkillScopedHidden(name, policy))
  );
}

/** 技能专属工具除非策略显式允许，否则一律隐藏。 */
function isSkillScopedHidden(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!SKILL_SCOPED_TOOLS.has(name)) return false;
  const allowed = new Set([...(policy?.allowed ?? []), ...(policy?.always ?? [])]);
  return !allowed.has(name);
}

/**
 * 判断某工具在给定策略下是否可见。无策略时全可见；有策略时允许集合 = `allowed` ∪
 * `always`，允许集合为空表示不做白名单过滤，`disallowed` 始终优先拒绝。
 *
 * 与 `skills.ts` 里的同名私有函数是同一套判据的两份实现：一处改必须两处同改，否则
 * 技能看到的工具清单和实际序列化出去的工具会不一致。
 */
function isToolVisible(name: string, policy: ToolVisibilityPolicy | undefined): boolean {
  if (!policy) return true;
  const allowed = new Set([...(policy.allowed ?? []), ...(policy.always ?? [])]);
  const disallowed = new Set(policy.disallowed ?? []);
  if (allowed.size > 0 && !allowed.has(name)) return false;
  return !disallowed.has(name);
}

/**
 * 识别「运行时中止」类错误：DOMException 的 AbortError，或名字/消息里带 abort、timed out
 * 的错误。这类错误不能转成工具结果交给模型重试——它代表整轮已被取消或调用方超时，
 * 必须继续向上抛。
 */
function isRuntimeAbort(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return true;
  return err instanceof Error && /abort|timed out/i.test(`${err.name} ${err.message}`);
}

/** 项目状态工具能读写的 kind 全集；超出这个枚举的 kind 一律拒绝。 */
const StateKind = z.enum([
  "novels",
  "story_bible",
  "novel_memory",
  "script_workspace",
  "script_episode",
  "script_episodes",
  // `production_workspace` 是 `episode_production_workspace` 的别名，为旧技能文本保留；
  // 两者都要求传 scriptEpisodeId。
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
  // 项目内术语一致替换：不新增核心工具，扩展既有状态工具的枚举（INV-5 取舍见 D-617）。
  "text_matches",
  "text_replacement",
]);

/**
 * `write_project_state` 支持的动作；缺省 `upsert`（老行为）。`replace`/`delete`/`unlink`
 * 会覆盖或移除既有内容，因此单独要求用户审批。
 */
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

/**
 * 构造核心工具集。数组顺序 = 序列化顺序，改动顺序会让缓存前缀重排。
 *
 * 工具的分工：状态读写（`read_project_state`/`write_project_state`/`write_storyboard_rows`）、
 * 记忆与归档检索、提示词生成委托（`generate_object_prompt`）、异步任务（创建/取消/原生 AV）、
 * todo 与用户提问。创作交付物一律不在这里生成——由技能负责，见 `invoke_skill`。
 */
export function buildCoreTools(): ToolDef<any>[] {
  return [
    {
      name: "read_project_state",
      description:
        "Read structured project state (script episodes, planning workspaces, events, assets, storyboards, tracks, memory…). Production state (episode_production_workspace, storyboards, video_tracks) is scoped to one script episode — pass { scriptEpisodeId } in query. Growing lists (chapter_events, chapters) return one page as { items, total, nextOffset }: keep reading with query.offset = nextOffset until nextOffset is absent. A skeleton script_workspace returns its document plus a stepCatalog of its generation checkpoints; read one checkpoint's text with query { kind: 'skeleton', stepKey, offset, limit }. Use this instead of asking the user to paste content.",
      parameters: z.object({
        kind: StateKind,
        query: z
          .record(z.string(), z.unknown())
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
        data: z.record(z.string(), z.unknown()),
      }),
      approval: {
        required: (args) => {
          const action = (args as { action?: unknown }).action;
          // 只有破坏性动作要审批；upsert/create/update/link/reorder 是可恢复的增量写入。
          return action === "replace" || action === "delete" || action === "unlink";
        },
        policyVersion: "security-dangerous-v1",
        resolve: async (args, ctx) => {
          const input = args as { kind: string; action: string; data: Record<string, unknown> };
          const assessed = await ctx.state.describeWriteApproval?.(
            input.kind,
            input.data,
            input.action,
          );
          const explicit = ["replace", "delete", "unlink"].includes(input.action);
          if (assessed) return { ...assessed, required: explicit || assessed.required };
          const rows = input.data.rows;
          const implicitReplacement =
            input.kind === "storyboards" &&
            Array.isArray(rows) &&
            rows.length > 0 &&
            rows.every((row) => typeof row?.id !== "string");
          return {
            required: explicit || implicitReplacement || input.kind === "storyboard_assets",
            policyVersion: "security-dangerous-v1",
          };
        },
      },
      execute: (args, ctx) =>
        executeGuardedStateWrite(
          ctx,
          () =>
            ctx.state.write(args.kind, args.data, args.action, {
              expectedApprovalVersion: ctx.writeApprovalVersion,
            }),
          stateWriteSatisfiedPrerequisites(args.data),
        ),
    },
    {
      name: "write_storyboard_rows",
      description:
        "Write an episode's full storyboard shot set as structured, validated rows (replaces authoring a Markdown <storyboardTable>). Each row carries typed sceneAssetId, characterBindings, propAssetIds, blocking and continuityState. Validation failures return row/field issue paths for repair. Rows without IDs replace the episode shot set atomically. Rows carrying existing IDs update those shots in place and preserve media. Pass scriptEpisodeId explicitly.",
      parameters: z.object({
        scriptEpisodeId: z.string(),
        rows: z.array(StoryboardRowInputSchema).min(1),
      }),
      approval: {
        required: true,
        policyVersion: "storyboard-effects-v2",
        resolve: async (args, ctx) => {
          const input = args as { scriptEpisodeId: string; rows: unknown[] };
          return (
            (await ctx.state.describeWriteApproval?.(
              "storyboards",
              { ...input, storyboardSchemaVersion: 1 },
              "upsert",
            )) ?? { required: true, policyVersion: "storyboard-effects-v2" }
          );
        },
      },
      execute: (args, ctx) =>
        executeGuardedStateWrite(
          ctx,
          () =>
            ctx.state.write(
              "storyboards",
              {
                scriptEpisodeId: args.scriptEpisodeId,
                storyboardSchemaVersion: 1,
                // 把校验后的完整 schema 原样带过工具/宿主边界。投影成宿主那份宽松写入形状、
                // 以及所有事务性关联检查，都由 DB 宿主独占负责。
                rows: args.rows,
              },
              "upsert",
              { expectedApprovalVersion: ctx.writeApprovalVersion },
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
        // 单次最多 50 条：结果要进对话上下文，得留得住预算。
        limit: z.number().int().min(1).max(50).default(20),
      }),
      execute: (args, ctx) => ctx.state.read("agent_archive_search", args),
    },
    {
      name: "read_agent_archive_chunk",
      description:
        "Read one archived conversation chunk by its source session and chunk index. Follow nextOffsetChars using offsetChars to read further bounded pages. Unavailable legacy or missing chunks remain explicit.",
      parameters: z.object({
        sessionId: z.string().min(1),
        chunkIndex: z.number().int().nonnegative(),
        offsetChars: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        /** 单次读取上限 24,000 字符；不传由宿主决定，截断与否则由宿主实现。 */
        maxChars: z.number().int().positive().max(24_000).optional(),
      }),
      execute: (args, ctx) => ctx.state.read("agent_archive_read", args),
    },
    {
      name: "generate_object_prompt",
      description:
        "Generate or regenerate the prompt for exactly one existing asset, derived asset, storyboard, or video track through the standard dependency-checked task service. For revisions, first save the requested changes in the object source fields, then delegate here with mode=regenerate. Server-managed prompt fields require this tool; they are not a reason to stop. A concrete target is routed independently of the current page. Poll the returned task through read_project_state kind=tasks and wait for success before submitting media generation.",
      parameters: z.object({
        target: z.object({
          kind: z.enum(["asset", "derived_asset", "storyboard", "video_track"]),
          id: z.string().trim().min(1),
        }),
        mode: z.enum(["generate", "regenerate"]).default("generate"),
        expectedPromptFingerprint: z.string().nullable().default(null),
        authoringModel: z.string().nullable().default(null),
      }),
      execute: async (args, ctx) => {
        const route =
          ctx.resolveObjectWorkflowRoute?.({
            target: args.target,
            taskType: "prompt_generation",
          }) ?? ctx.workflowRoute;
        if (route) {
          // 目标类型映射到 workflow 阶段：分镜提示词属于 storyboard 阶段，视频轨属于 video，
          // 资产与派生资产都算 asset。分镜还必须已经选定分集，故带 scriptEpisodeId 凭证。
          const routePolicy = assertWorkflowSideEffect(route, {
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
        relatedObject: z
          .object({ kind: z.string(), id: z.string().trim().min(1) })
          .nullable()
          .default(null),
        model: z.string().nullable().default(null),
        description: z.string().default(""),
        payload: z.record(z.string(), z.unknown()).default({}),
      }),
      execute: async (args, ctx) => {
        const route = args.relatedObject
          ? (ctx.resolveObjectWorkflowRoute?.({
              target: args.relatedObject,
              taskType: args.type,
            }) ?? ctx.workflowRoute)
          : ctx.workflowRoute;
        if (route) {
          const routePolicy = assertWorkflowSideEffect(route, {
            kind: "task_enqueue",
            taskType: args.type,
            satisfies: taskSatisfiedPrerequisites(args.relatedObject, args.payload),
          });
          if (!routePolicy.ok) return { error: routePolicy.error };
        }
        const policy = assertTaskCreatable({ type: args.type, entrypoint: "agent_tool" });
        if (!policy.ok) return { error: policy.error };
        // 工具只做「类型能不能由 agent 创建」的初筛；配额、归属与去重由宿主的 createTask 兜底。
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
        payload: z.record(z.string(), z.unknown()).default({}),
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
        // 这里不比 `assertTaskCreatable`：`native_av_generation` 当前在能力表里是 disabled，
        // 宿主的 createTask 会统一拒绝并回 `disabled_task_type`。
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
        // todo 挂在创作记忆的 `todo` kind 下，与会话历史分开，重开会话仍然看得到。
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
      // 不落库：把问题原样交给宿主，由界面接住用户的回答；调用方不把它当作工具失败。
      execute: async (args) => ({
        pendingUserQuestion: {
          question: args.question,
          choices: args.choices,
        },
      }),
    },
  ];
}

/**
 * 状态写入的统一入口：先过 workflow route 校验，通过才真正落库。
 * `satisfies` 是本次写入能自证满足的前置条件（如参数里带了 `scriptEpisodeId`），
 * 未列入的前置条件仍按缺失处理。
 */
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

/** 写入数据里带了非空 `scriptEpisodeId` 时，视作满足了 `scriptEpisodeId` 前置条件。 */
function stateWriteSatisfiedPrerequisites(data: Record<string, unknown>): string[] {
  return typeof data.scriptEpisodeId === "string" && data.scriptEpisodeId
    ? ["scriptEpisodeId"]
    : [];
}

/**
 * 从任务创建的参数推断它满足了哪些前置条件，供 workflow 策略扣减。
 *
 * `storyboard` 也算 `audio_binding`：配音任务是挂在分镜上的。`payload.scriptEpisodeId`
 * 只有非空字符串才算数，避免空串蒙过校验。
 */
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

/**
 * 组装 agent 用的注册表：先注册核心工具，技能源里有启用技能时再补上
 * `invoke_skill` 与 `read_skill_resource`。
 *
 * `buildInvokeSkillTool` 需要注册表本身，用来校验技能声明的工具名。没有启用技能时
 * 这两把工具不注册——否则模型能调用一个永远拿不到技能的空入口。
 */
export function buildAgentToolRegistry(skills?: SkillSource): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of buildCoreTools()) registry.register(tool);
  if (skills?.index().length) {
    registry.register(buildInvokeSkillTool(skills, registry));
    registry.register(buildReadSkillResourceTool(skills));
  }
  return registry;
}
