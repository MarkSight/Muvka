/**
 * agent 运行时的公共类型契约：会话消息、工具定义与执行上下文、审批凭证、LLM 调用输入
 * 与生命周期事件。
 *
 * 这个包是宿主（`apps/web/src/lib/server/agent.ts`）与 AI SDK 之间的隔离层：宿主只依赖
 * 这里声明的结构，换 provider 或升级 SDK 不动上层。`index.ts` 全量 re-export 本文件，
 * 所以改动这里等于改包的对外契约。
 *
 * 约定：内部标志位（见 `INTERNAL_FIELDS`）在构造 provider 载荷前剥离，模型只看到标准的
 * role/content/tool 字段。
 */

import type { z } from "zod";
import type { Skill } from "./skills.js";
import type { ResolveWorkflowIntentInput, WorkflowRoute } from "./workflowPolicy.js";

/**
 * 运行时内部的消息格式。会话历史、压缩、流式事件都用它；构造 API 载荷时才翻译成
 * provider 格式，并剥掉内部标志位。字段比 provider 协议多，是为了让宿主在一次
 * 遍历里拿到 UI 展示、缓存标记、压缩来源这些信息。
 */
export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** 纯文本，或多模态内容块数组（文本 + 图片）。 */
  content: string | AgentMessageContentPart[];
  /**
   * 面向 provider 的文件块。与用户可见的聊天记录分开存放，只在编译 ModelMessages
   * （`filePartsForMessage`）时并入。
   */
  files?: AgentMessageFile[];
  /** provider 生成的推理内容，必须随助手历史一起回传，否则部分模型会拒绝请求。 */
  reasoning?: string;
  /** 推理明细（带签名/加密块）；优先级高于 `reasoning`，见 `aiSdkClient` 的归一化。 */
  reasoningDetails?: AgentReasoningDetail[];
  /** 助手这一轮发出的工具调用请求。 */
  toolCalls?: ToolCall[];
  /** 本条 tool 消息回答的那次工具调用 id，必须与助手的 `toolCalls[].id` 对应。 */
  toolCallId?: string;
  toolName?: string;
  /** 这次工具执行是否失败；供 AI SDK 以 error 类型回放 provider 历史。 */
  toolError?: boolean;
  /** 运行时注入的消息，不在聊天界面显示（技能指令、子 agent 结果、提醒等）。 */
  systemInjected?: boolean;
  /** 本条是压缩历史的摘要，原消息块已归档。 */
  compressedSummary?: boolean;
  /** 被这条摘要替换掉的归档块文件路径；用于回查原文。 */
  chunkPath?: string;
  topics?: string;
  /** 缓存断点标记；构造载荷时才落到 provider 请求上。 */
  cacheMarker?: boolean;
  /**
   * 所属回合 id。回合首条用户消息与回合内引导带它，编辑 / 分支据此定位切点；
   * 本字段上线前的旧历史没有它，视为无锚点（D-1007）。
   */
  turnId?: string;
  /** 回合内引导的队列条目 id；有它的用户消息不是回合首条（D-1001）。 */
  steerId?: string;
}

/** 宿主从排队队列取出、要注入回合尾部的一条用户引导。 */
export interface SteeringInput {
  id: string;
  text: string;
}

/** 支持视觉的文本模型可接受的内容块，与具体 provider 无关。 */
export type AgentMessageContentPart = AgentMessageTextPart | AgentMessageImagePart;

/** 纯文本内容块。 */
export interface AgentMessageTextPart {
  type: "text";
  text: string;
}

/** 图片内容块；`url` 可以是 data URL 或 provider 可取的地址。 */
export interface AgentMessageImagePart {
  type: "image_url";
  image_url: { url: string };
}

/** 取出可见文本，供 UI 展示、路由判断、压缩和旧的工具输出识别使用。 */
export function agentMessageText(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is AgentMessageTextPart => part.type === "text")
    .map((part) => part.text)
    .join("");
}

/**
 * 一条要发给模型的文件。三种给字节的方式按优先级取一种：provider 上传引用 →
 * 内联 `data` → `url`（`filePartData`）。都取不到时这一块被丢弃，不会报错。
 */
export interface AgentMessageFile {
  /** MIME 类型，如 `image/png`；为空或缺失的文件块会被跳过。 */
  mediaType: string;
  filename?: string;
  /** 文件字节，或字符串形式的内容；字符串按原样交给 provider，不做编码转换。 */
  data?: Uint8Array | string;
  /** 远程地址，仅在既无 `providerReference` 也无 `data` 时使用。 */
  url?: string;
  /** provider 侧已上传文件的引用键值对（如 file id），优先于内联数据。 */
  providerReference?: Record<string, string>;
}

/** 助手发出的一次工具调用。 */
export interface ToolCall {
  /** provider 给出的调用 id；工具结果消息靠它配对。 */
  id: string;
  /** 注册表里的工具名。 */
  name: string;
  /** 待校验的原始参数；执行前先过 zod schema。 */
  arguments: Record<string, unknown>;
}

/** 选择题的一个选项。 */
export interface UserQuestionChoice {
  /** 按钮上显示的文案。 */
  label: string;
  /** 回传给宿主的取值；与 `label` 分开，便于文案本地化。 */
  value: string;
}

/** `request_user_feedback` 工具构造的待答问题，由宿主转成界面。 */
export interface UserQuestion {
  id: string;
  question: string;
  choices: UserQuestionChoice[];
}

/**
 * 构造 provider 载荷前要剥掉的内部字段。
 *
 * 这些字段是宿主侧的记账信息（UI 隐藏标记、压缩来源、缓存断点），provider 不认识它们；
 * 漏剥会让请求体带上未知键，轻则被拒重则污染前缀缓存。
 */
export const INTERNAL_FIELDS = [
  "systemInjected",
  "compressedSummary",
  "chunkPath",
  "topics",
  "cacheMarker",
  "toolError",
  "turnId",
  "steerId",
] as const;

/**
 * 一个工具的完整定义：给模型看的名称/描述/schema，以及宿主侧的执行函数与审批要求。
 *
 * `parameters` 是唯一的参数契约：注册表先 `safeParse`，失败不执行并回 `invalid_tool_arguments`；
 * 因此 `execute` 里可以假定 `args` 已经过校验（类型为 schema 推导结果）。
 */
export interface ToolDef<P extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  /** 面向模型的说明；会进入序列化工具表（缓存前缀的一部分），措辞改动会影响缓存命中。 */
  description: string;
  parameters: P;
  approval?: ToolApprovalRequirement;
  /**
   * 可选的上下文 schema。声明后运行时按它校验 `ToolContext`，且只把声明过的顶层字段
   * 传给 `execute`；没声明 `contextSchema` 的工具拿到完整 `ToolContext`（兼容老路径）。
   */
  contextSchema?: z.ZodTypeAny;
  /** 执行体；返回值原样作为工具结果，抛错由注册表转成 `{ error }`（运行时 abort 除外）。 */
  execute: (args: z.infer<P>, ctx: ToolContext) => Promise<unknown>;
}

/** `invalid_tool_context` 结果里的一条违规，路径按 schema 的字段路径拼接。 */
export interface InvalidToolContextViolation {
  path: string;
  message: string;
}

/** 工具声明的 `contextSchema` 校验失败时的结果；工具不会执行。 */
export interface InvalidToolContextResult {
  error: {
    code: "invalid_tool_context";
    tool: string;
    violations: InvalidToolContextViolation[];
  };
}

/**
 * 审批请求的状态：`requested` 已发出等用户回答，`approved`/`denied` 用户已决定，
 * `expired` 超时作废，`invalidated` 凭证已被消费（一次性）或策略作废。
 */
export type ApprovalEventStatus = "requested" | "approved" | "denied" | "expired" | "invalidated";

/** 审批凭证能携带的状态：请求已发出但还没结果（`requested`）时不会签发凭证。 */
export type ToolApprovalCredentialStatus = Exclude<ApprovalEventStatus, "requested">;

/** 宿主广播的一次审批状态变化，前端据此更新等待中的工具卡片。 */
export interface ApprovalSessionEvent {
  requestId: string;
  status: ApprovalEventStatus;
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  /** 过期时刻，epoch ms；由审批方给出，界面据此提示。 */
  expiresAt?: number;
  /** 拒绝原因，用于界面提示。 */
  reason?: string;
}

/**
 * 工具的审批要求。`required` 为函数时按参数决定要不要审批（如只在 `replace`/`delete` 时）；
 * `policyVersion` 会写进凭证并逐次比对，升级策略版本即让旧凭证全部失效。
 */
export interface ToolApprovalRequirement {
  required: true | ((args: unknown) => boolean);
  policyVersion: string;
  /** 宿主按归一化后的实际效果与作者版本评估；覆盖仅按动作名判断的默认值。 */
  resolve?: (args: unknown, ctx: ToolContext) => StateWriteApproval | Promise<StateWriteApproval>;
}

export interface StateWriteApproval {
  required: boolean;
  policyVersion: string;
  /** 有版本绑定的写 owner 在执行入口同步复核；静态审批策略不提供此值。 */
  stateVersion?: string;
}

/**
 * 用户批准后由宿主签发的凭证，是「这次调用已被批准」的唯一凭据。
 *
 * 校验在 `toolRegistry` 里逐项做：绑定字段（project/session/turn/toolCall/toolName/
 * policyVersion）必须与当前调用一致，`toolArgsHash` 必须等于实际参数的 hash，
 * 未过期，最后用 HMAC 常量时间比较签名。任何一项不符都拒绝执行。
 */
export interface ToolApprovalCredential {
  requestId: string;
  status: ToolApprovalCredentialStatus;
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  /** 参数稳定序列化后的 sha256（hex）；参数改了 hash 就变，凭证作废。 */
  toolArgsHash: string;
  /** 过期时刻，epoch ms。 */
  expiresAt: number;
  policyVersion: string;
  /** HMAC-SHA256（hex），覆盖除本字段外的全部凭证字段。 */
  signature: string;
}

/**
 * 审批钩子：宿主用 `hmacSecret` 签名凭证，用 `request` 把审批请求抛给界面，
 * `now` 可在测试里注入固定时钟。
 */
export interface ToolApprovalContext {
  hmacSecret?: string;
  credential?: ToolApprovalCredential;
  /** 返回当前时间；缺省用系统时钟，测试据此控制过期判定。 */
  now?: () => Date;
  request?: (input: {
    projectId: string;
    sessionId: string;
    turnId: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    toolArgsHash: string;
    policyVersion: string;
  }) => Promise<ApprovalSessionEvent>;
}

/** 注册表执行一次工具时的可选入参。 */
export interface ToolExecutionOptions {
  /** 与本次下发工具表同源的执行策略；缺省应用基础工具策略。 */
  policy?: ToolVisibilityPolicy;
  /** 宿主实际下发的工具名快照；缺省只检查政策。 */
  toolNames?: readonly string[];
  /** 本次工具调用的 id；审批必需的绑定项之一。 */
  toolCallId?: string;
  turnId?: string;
  /** 调用方已拿到的凭证，优先于 `ctx.approval.credential`。 */
  approvalCredential?: ToolApprovalCredential;
}

/** 每次工具调用注入的执行上下文。 */
export interface ToolContext {
  /** 隔离键之一：审批凭证与状态读写都按它归属，工具不得跨项目取数。 */
  projectId: string;
  sessionId: string;
  /** 本轮认证用户，由宿主注入；后台调用缺省，不能从工具参数推导。 */
  authenticatedActorId?: string;
  /**
   * 自动生产模式标志，由会话按 `SessionOptions.automationMode` 注入（默认 false）。
   *
   * 为 true 时工具不应向用户征求确认或选项，应改用推荐项 / 最合理默认值继续；主循环也不再
   * 因 `request_user_feedback` 的结果暂停回合（见 `session.ts` 的自动模式改写）。
   */
  automationMode?: boolean;
  /** 注册表完成审批后填写的作者版本；工具参数不能指定。 */
  writeApprovalVersion?: string;
  approval?: ToolApprovalContext;
  /** 结构化项目状态入口——由宿主应用实现，工具不直接碰数据库。 */
  state: ProjectStateAccess;
  /** 把技能指令排进待注入队列（工具结果之后才 flush 进会话）。 */
  enqueueInjection: (
    instructions: string,
    task: string,
    options?: SkillActivationOptions,
    skill?: Skill,
  ) => void;
  /** 队列里已有 inject 模式技能、尚未 flush 时为 true。 */
  hasPendingInjection?: () => boolean;
  /** 技能通过全部校验、即将执行前通知宿主（用于界面展示与统计）。 */
  onSkillStarted?: (skillName: string) => void;
  /** 在隔离子会话里跑一个任务并返回最终文本。 */
  runSubagent: (
    systemPrompt: string,
    task: string,
    options?: SkillActivationOptions,
    skillName?: string,
  ) => Promise<string>;
  /** 正在执行的隔离子会话技能名，最外层在前；用于环路与深度限制。 */
  invocationStack?: string[];
  /** 本轮 workflow route，运行时技能/任务策略据此放行或拒绝。 */
  workflowRoute?: WorkflowRoute;
  /** 明确对象操作按同一场景重判阶段；仅宿主提供，不改变整轮路由或审批上下文。 */
  resolveObjectWorkflowRoute?: (
    input: Pick<ResolveWorkflowIntentInput, "target" | "taskType">,
  ) => WorkflowRoute;
  /** 可选：技能动态上下文占位符（shell 代码块）的执行器，缺省时替换为「已禁用」提示。 */
  runSkillShellCommand?: (
    command: string,
    context: { skill: string; shell: "bash" | "powershell"; rootDir?: string },
  ) => Promise<string>;
}

/**
 * 技能生效期间的工具可见性策略。
 *
 * 合并规则（`isToolVisible`/`ToolRegistry.serialize`）：允许集合 = `allowed` ∪ `always`；
 * 允许集合为空表示不按白名单过滤，`disallowed` 始终优先拒绝，`always` 里的工具不受
 * 技能策略影响（如 `request_user_feedback`）。
 */
export interface ToolVisibilityPolicy {
  /** 白名单；为空时不启用白名单过滤。 */
  allowed?: string[];
  /** 黑名单；与允许集合冲突时拒绝。 */
  disallowed?: string[];
  /** 无论技能怎么限制都必须可见的工具，由运行时补齐。 */
  always?: string[];
}

/** 一次技能激活对会话的作用范围：工具、模型、推理档位、完成条件。 */
export interface SkillActivationOptions {
  tools?: ToolVisibilityPolicy;
  /** 技能指定的模型；由宿主的模型解析折叠为实际 provider/model。 */
  model?: string;
  /** 推理档位（如 low/medium/high），未指定则用会话默认。 */
  effort?: string;
  /** 判定技能完成前必须成功执行过的工具名。 */
  requiredTools?: string[];
  /** `tool_commit` 表示必需工具一成功就结束，不再等模型输出收尾文本。 */
  completion?: "model_response" | "tool_commit";
}

/** LLM 调用前后的流程护栏钩子，可在发送前改写或拦截一次调用。 */
export interface FlowGuardHook {
  evaluateLlmCall(
    input: LlmCallInput,
    context: {
      userText?: string | null;
      invokedSkills?: Iterable<string>;
      appliedRewriteRuleIds?: ReadonlySet<string>;
    },
  ):
    | { action: "pass"; matchedRules: string[] }
    | {
        action: "rewrite";
        matchedRules: string[];
        injectedMessage: AgentMessage;
        reasons: string[];
      }
    | { action: "block"; matchedRules: string[]; code: string; reasons: string[] };
}

/**
 * agent 通过这个接口读写大体量创作内容，而不是把内容搬进对话——这是「状态不进会话」
 * 缓存策略的核心。
 *
 * 实现方必须自己落实项目隔离与写入校验：这个接口不带 `projectId` 参数，因为实现是在
 * 绑定好项目之后才注入 `ToolContext` 的。
 */
export interface ProjectStateAccess {
  read(kind: string, query?: Record<string, unknown>): Promise<unknown>;
  write(
    kind: string,
    data: Record<string, unknown>,
    action?: string,
    options?: { expectedApprovalVersion?: string },
  ): Promise<unknown>;
  describeWriteApproval?(
    kind: string,
    data: Record<string, unknown>,
    action?: string,
  ): StateWriteApproval | undefined | Promise<StateWriteApproval | undefined>;
  searchMemory(query: string): Promise<unknown>;
  createTask(input: Record<string, unknown>): Promise<unknown>;
  generateObjectPrompt?(input: Record<string, unknown>): Promise<unknown>;
  cancelTask(taskId: string): Promise<unknown>;
  cancelAllTasks(): Promise<unknown>;
  /**
   * 可选：把助手文本里的 XML 标签输出（`<storySkeleton>`、`<adaptationStrategy>`、
   * `<scriptItem name="…">` 等）解析出来并落成结构化状态。会话对每条助手消息都调用它，
   * 因此保存不依赖模型记得调 `write_project_state`。
   *
   * `context.scriptEpisodeId` 是用户当前在界面上选中的分集；标签本身没带分集线索时，
   * 用它把内容落到正确的集上，避免计划串集。
   */
  captureStructured?(
    text: string,
    context?: { userText?: string; scriptEpisodeId?: string },
  ): Promise<unknown>;
}

/** 一次调用的 token 用量；`cacheRead`/`cacheWrite` 缺省表示 provider 没报这两项。 */
export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** 一次调用的耗时分项，单位 ms；`null` 表示宿主没采集到该项。 */
export interface LlmResponsePerformance {
  stepDurationMs?: number | null;
  toolDurationMs?: number | null;
  timeToFirstOutputMs?: number | null;
}

/** 一次 LLM 调用的结果，是 `LlmClient` 两个入口的共同返回类型。 */
export interface LlmResponse {
  text: string;
  reasoning?: string;
  reasoningDetails?: AgentReasoningDetail[];
  /** 这次响应请求的工具调用；为空表示模型给出了最终文本。 */
  toolCalls: ToolCall[];
  usage: LlmUsage;
  /** 归一化后的结束原因，用于审计和重试判断；历史数据/测试夹具可能没有，生产客户端必填。 */
  finishReason?: LlmFinishReason;
  /** 宿主采集的生命周期耗时汇总。 */
  performance?: LlmResponsePerformance;
}

/** 归一化的结束原因；`length` 会被映射成 `output_limit` 错误，`content_filter`/`error` 映射成 `provider_error`。 */
export type LlmFinishReason =
  | "stop"
  | "tool_call"
  | "length"
  | "content_filter"
  | "error"
  | "unknown";

/**
 * LLM 调用的用途分类，对应 `DEFAULT_LLM_POLICIES` 里的预算与超时行。
 *
 * 只用于审计与选策略，不改变 provider 语义（`agent_turn` 另受会话轮次预算约束）。
 */
export type LlmPurpose =
  | "agent_turn"
  | "isolated_skill"
  | "compression"
  | "prewarm"
  | "structured_generation"
  | "structured_repair"
  | "asset_extract"
  | "asset_prompt"
  | "worker_text";

/**
 * 推理明细。带签名的 `text` 与 `redacted` 加密块需要随助手历史一起回传（`aiSdkClient`
 * 在编译消息时按原样重放）。
 */
export type AgentReasoningDetail =
  | { type: "text"; text: string; signature?: string }
  | { type: "redacted"; data: string };

/** 生命周期事件种类；`call_*` 包一次 LLM 调用，`step_*`/`tool_*` 是调用内部的步与工具。 */
export type LlmLifecycleKind =
  | "call_start"
  | "call_end"
  | "step_start"
  | "step_end"
  | "tool_start"
  | "tool_end"
  | "error";

/** 生命周期事件状态；`cancelled` 是主动取消，与 `failed` 区别对待。 */
export type LlmLifecycleStatus = "started" | "completed" | "failed" | "cancelled";

/** 宿主侧观测到的一条生命周期事件；只在宿主内部流转，不序列化给 provider。 */
export interface LlmLifecycleEvent {
  kind: LlmLifecycleKind;
  status: LlmLifecycleStatus;
  callId: string;
  /** `callId` 来自 SDK 还是运行时生成。 */
  idSource: "sdk" | "generated";
  /** 事件时刻，epoch ms。 */
  timestampMs: number;
  model?: string;
  purpose?: LlmPurpose;
  /** 本次调用序列化出去的工具名。 */
  inputToolNames?: string[];
  stepId?: string;
  toolCallId?: string;
  toolName?: string;
  /** 事件起止，epoch ms。 */
  startedAtMs?: number;
  endedAtMs?: number;
  /** 持续时长，ms；`null` 表示无法计算。 */
  durationMs?: number | null;
  finishReason?: LlmFinishReason | null;
  errorCode?: string | null;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  performance?: {
    stepDurationMs?: number | null;
    toolDurationMs?: number | null;
    timeToFirstOutputMs?: number | null;
  };
  normalized?: boolean;
}

/** 流式增量回调。只用于把增量转发给界面，最终文本仍以返回值为准。 */
export interface LlmStreamHandlers {
  /** 工具参数仅供宿主实时预览，完整 ToolCall 仍在响应结束后校验并执行。 */
  onToolInputStart?: (event: { id: string; name: string }) => void;
  onToolInputDelta?: (event: { id: string; delta: string }) => void;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  /**
   * 流上出现产出活动（包括过滤前的文本 / 推理与逐块生成的工具参数）。
   * 只用于刷新宿主的空闲计时，不携带内容。
   */
  onActivity?: () => void;
}

/**
 * 一次 LLM 调用的完整输入。
 *
 * 预算与超时不在这里：调用方按 `purpose` 取 `DEFAULT_LLM_POLICIES` 里的上限，用
 * `abortSignal` 把超时/取消接进 provider 请求；`maxOutputTokens` 只是宿主侧的上限，
 * provider 自身能力更小时以更小者为准。
 */
export interface LlmCallInput {
  /** system prompt；主会话用冻结的 `FrozenPrompt.text`。 */
  system: string;
  messages: AgentMessage[];
  tools: SerializedTool[];
  /** 已解析好的实际模型；不传表示用宿主的默认模型。 */
  model?: string;
  /** 推理档位；不传用会话默认。 */
  effort?: string;
  /** 宿主施加的输出上限；provider 能力可能再往下压。 */
  maxOutputTokens?: number;
  /** 审计分类；本身不改变 provider 语义。 */
  purpose?: LlmPurpose;
  /** provider 专有选项，例如托管容器技能引用。 */
  providerOptions?: AgentProviderOptions;
  /** 宿主侧的当前技能元数据，不序列化进 provider 消息。 */
  activeSkill?: Skill;
  /** 中止时取消底层 provider 请求；超时与用户取消都靠它。 */
  abortSignal?: AbortSignal;
  /** 宿主侧生命周期观测回调，不序列化给 provider。 */
  onLifecycleEvent?: (event: LlmLifecycleEvent) => void;
}

/** 可 JSON 序列化的值；对象成员允许 `undefined`，序列化时按缺省处理。 */
export type AgentJsonValue =
  | null
  | string
  | number
  | boolean
  | AgentJsonValue[]
  | { [key: string]: AgentJsonValue | undefined };

/** 按 provider 分组的专有选项；键为 provider 标识。 */
export type AgentProviderOptions = Record<string, { [key: string]: AgentJsonValue | undefined }>;

/**
 * 最小 LLM 客户端接口。生产实现桥接 AI SDK，测试用脚本化的假客户端。
 * `stream` 可选——客户端或调用方不支持流式时，会话退回 `call`。
 */
export interface LlmClient {
  call(input: LlmCallInput): Promise<LlmResponse>;
  stream?(input: LlmCallInput, handlers: LlmStreamHandlers): Promise<LlmResponse>;
}

/** 发给模型的工具描述；参数已从 zod 转成 JSON Schema。 */
export interface SerializedTool {
  name: string;
  description: string;
  /** 由 `parameters`（zod）生成的 JSON Schema。 */
  parameters: Record<string, unknown>;
}

/** 序列化工具 + 可执行标记；目录消费者可据此跳过只有声明没有实现的工具。 */
export interface ToolCatalogEntry extends SerializedTool {
  /** `ToolDef.execute` 是否可调用；经 `register` 加入的工具都是 `true`。 */
  executable: boolean;
}

/** 技能工具策略的校验结果。 */
export interface ToolPolicyValidation {
  /** 无未知工具名、无「既允许又禁止」冲突时为 `true`。 */
  valid: boolean;
  /** 策略里提到、但注册表里没有的工具名，字典序。 */
  unknown: string[];
  /** 同时出现在允许集合与 `disallowed` 里的工具名，字典序。 */
  conflicts: string[];
}
