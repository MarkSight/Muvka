/**
 * 主 Agent 会话：一个项目会话对应一个 `AgentSession`，持有消息历史并跑完「一条用户消息 → 一轮结果」。
 *
 * 数据通道：宿主（`apps/web/src/lib/server/agent.ts`）调 `send()`；过程中的增量、工具步骤、用量
 * 以 `SessionEvent` 经 `onEvent` 与 `subscribe` 发给实时层（SSE 路由）。事件只是实时反馈，
 * 历史由宿主负责持久化，恢复会话走 `restore*`，不依赖事件流。
 * 事件顺序：`turn_started` →（`workflow_route` / `skill_started` / `assistant_delta` / `reasoning_delta` /
 * `tool_call` → `tool_result` / `usage`）→ 正常结束发 `assistant_text`；中途发问或等审批时回合暂停，不发。
 * 不变量：
 *   1. 系统提示词在构造时冻结，只有 `restoreReplacingSystemPrompt` / `restoreWithRunId` 能在提示词升级后替换；
 *   2. 历史只在尾部增长，或由压缩整体重建——这是命中 provider 前缀缓存的前提；
 *   3. 一轮失败或中断时历史回滚到本回合最后一个一致检查点，绝不留下「有 toolCalls 却无结果」的 assistant 消息；
 *   4. `assistant(toolCalls)` 与对应的 tool 结果必须相邻成对，改动消息 push 顺序时要保住这一点。
 * 边界：模型与凭证解析、历史落库、SSE 编码都在宿主侧，本模块只产出历史与事件。
 */

import {
  type ProjectChange,
  type ScenarioWorkflowModel,
  collectProjectChanges,
  stableStringify,
} from "@muvka/shared";
import { applyCacheMarkers } from "./cacheMarkers.js";
import {
  type ChunkRef,
  buildCompressionMessage,
  estimateTokens,
  parseSummary,
  parseTopics,
  rebuildWithCompression,
  recentTail,
} from "./compressor.js";
import {
  CONTINUATION_NUDGE,
  REQUIRED_TOOL_NUDGE,
  STALL_NUDGE,
  isStalledAnnouncement,
} from "./continuation.js";
import { FlowGuardError } from "./flowGuard.js";
import {
  DEFAULT_LLM_POLICIES,
  type LlmExecutionBudget,
  LlmExecutionError,
  type LlmExecutionPolicy,
  assertBudget,
  errorCodeForFinishReason,
} from "./llmExecution.js";
import type { Skill, SkillSource } from "./skills.js";
import {
  assertSkillToolContract,
  buildInvokeSkillTool,
  buildReadSkillResourceTool,
  frameInjection,
  renderSkillPackageInstructionsAsync,
  skillActivationOptions,
} from "./skills.js";
import type { FrozenPrompt } from "./systemPrompt.js";
import { runToolLoop } from "./toolLoop.js";
import type { ToolRegistry } from "./toolRegistry.js";
import { isToolResultError } from "./toolResult.js";
import { agentMessageText } from "./types.js";
import type {
  AgentMessage,
  ApprovalSessionEvent,
  FlowGuardHook,
  LlmCallInput,
  LlmClient,
  LlmPurpose,
  LlmResponse,
  LlmStreamHandlers,
  LlmUsage,
  ProjectStateAccess,
  SkillActivationOptions,
  SteeringInput,
  ToolCall,
  ToolContext,
  UserQuestion,
} from "./types.js";
import {
  type WorkflowRoute,
  type WorkflowSurface,
  assertSkillInvocable,
  renderWorkflowRouteInstructions,
  resolveWorkflowIntent,
  visibleSkillsForRoute,
} from "./workflowPolicy.js";

/** 构造 `AgentSession` 的参数；除会话标识、提示词、客户端、工具、技能与状态访问外都可省。 */
export interface SessionOptions {
  sessionId: string;
  projectId: string;
  /** 会话创建时冻结的系统提示词；`restore*` 按它的文本判断历史是否还匹配。 */
  prompt: FrozenPrompt;
  llm: LlmClient;
  tools: ToolRegistry;
  skills: SkillSource;
  state: ProjectStateAccess;
  model?: string;
  /** 每个用户回合开始时重新解析当前默认模型，让长驻会话跟得上设置页的改动。 */
  resolveModel?: () => string | undefined;
  subagentModel?: string;
  /** 触发压缩的估算 token 阈值（口径见 `compressor.estimateTokens`）。 */
  compressionThreshold?: number;
  /** 压缩后原样保留的最近消息条数。 */
  keepRecent?: number;
  /** 归档一个压缩分块并返回其路径；不传则不归档，分块回查能力不可用。 */
  archiveChunk?: (markdown: string) => Promise<string>;
  maxToolRounds?: number;
  /**
   * 停滞催促后的暂停时长（ms）；测试传 0 跳过等待，未传用默认 5s。
   * 停滞不再终止回合（2026-10-10 产品决策），真正的停止护栏是预算与取消信号。
   */
  stallPauseMs?: number;
  /** 单次 provider 请求的硬上限，单位 ms；防止卡住的本地模型永久占住会话。 */
  llmTimeoutMs?: number;
  /** 流式请求多久没有新输出就算卡住，单位 ms。 */
  llmIdleTimeoutMs?: number;
  /**
   * 一个回合内所有 agent_turn 调用的输入 + 输出 token 合计上限，超出即停止。
   * 缺省取 `DEFAULT_LLM_POLICIES.agent_turn` 的单轮输出上限 × 调用次数上限：只兜住失控，不提前收尾。
   */
  maxTotalTokens?: number;
  /** 可配置的预发送守卫，能改写或阻断路由不合规的调用。 */
  flowGuard?: FlowGuardHook;
  onEvent?: (event: SessionEvent) => void;
  /** 隔离技能的可选实时旁路；不回流主聊天转录，不改变工具完成条件。 */
  skillStreamHandlers?: LlmStreamHandlers;
  approval?: ToolContext["approval"];
  /**
   * 自动生产模式（默认 false）。
   *
   * 开启后：`request_user_feedback` 不再把回合停成待答问题（`waiting_input`），而是把工具结果
   * 改写成「自动生产已开启：不要向用户提问，按推荐项或最合理默认值继续」；回合在既有轮次与
   * token 预算内自动续跑，系统提示词同时追加自动执行指令段（`FrozenPrompt.withAutomationMode`）。
   * 关闭时行为与改动前逐字节一致，`pendingUserQuestion` 的暂停语义不变。
   */
  automationMode?: boolean;
  /**
   * 场景工作流模型，用于按场景路由（Phase 1.5）。传入后 Agent 用场景的 `stageGraph` 与
   * `capabilityBindings` 决定阶段与允许的任务类型。
   */
  scenarioModel?: ScenarioWorkflowModel | null;
}

/**
 * 会话对外发的事件，供实时展示使用；持久化与恢复以宿主保存的历史为准。
 */
export type SessionEvent =
  | { type: "turn_started" }
  | { type: "workflow_route"; route: WorkflowRoute }
  | { type: "skill_started"; skillName: string }
  | {
      type: "flow_guard";
      action: "pass" | "rewrite" | "block";
      matchedRules: string[];
      /** 仅 `block` 时有：稳定错误码。 */
      code?: string;
      /** 改写或阻断的原因列表。 */
      reasons?: string[];
    }
  /** 一段完整的助手文本：正常结束的最终回答，或 `tool_commit` 技能完成后的确认语。 */
  | { type: "assistant_text"; text: string }
  /** 流式文本增量，只用于实时显示；最终文本以 `assistant_text` 为准。 */
  | { type: "assistant_delta"; text: string }
  /** 思考过程增量，不进入可见对话。 */
  | { type: "reasoning_delta"; text: string }
  /** 工具调用开始；`startedAtMs` 为开始时刻（ms），供 `tool_result` 算耗时。 */
  | { type: "tool_call"; call: ToolCall; startedAtMs?: number }
  /** 工具返回；`durationMs` 是工具自身耗时（ms，已夹到 ≥0）。 */
  | { type: "tool_result"; callId: string; result: unknown; durationMs?: number }
  /** 工具要求人工批准，回合暂停在此；宿主批准后以 `resumeAfterApproval` 续跑。 */
  | { type: "approval"; approval: ApprovalSessionEvent }
  /** 工具把问题交给用户，回合暂停；用户的回答作为新的用户回合继续。 */
  | { type: "user_question"; question: UserQuestion }
  /** 助手文本里的结构化产物落库后产生的工作区变更。 */
  | { type: "state_changed"; changes: ProjectChange[] }
  /** 每次 provider 调用一条；`performance` 里三个耗时的单位都是 ms。 */
  | {
      type: "usage";
      usage: LlmUsage;
      performance?: {
        stepDurationMs?: number | null;
        toolDurationMs?: number | null;
        timeToFirstOutputMs?: number | null;
      };
    }
  /** 压缩完成；`chunkPath` 是归档分块位置，未配置归档时为 undefined。 */
  | { type: "compressed"; chunkPath?: string; topics?: string | null }
  /** 缓存预热完成。 */
  | { type: "prewarmed" }
  /** 回合内引导已作为用户消息追加到历史尾部（D-1001）。 */
  | { type: "steer_injected"; items: SteeringInput[] }
  /** 压缩开始；宿主据此把回合阶段标为压缩中，期间不接受排队（D-1003）。 */
  | { type: "compression_started" };

/** 一条延后注入的技能说明：等当前工具轮的结果全部落进历史后再插入，保证消息顺序合法。 */
interface PendingInjection {
  instructions: string;
  task: string;
  options?: SkillActivationOptions;
  skill?: Skill;
}

/** 因等审批而暂停的回合快照：续跑时用它还原模型、技能范围与工作流路由等回合态。 */
interface PendingApprovalTurn {
  turnId: string;
  toolCallId: string;
  userText: string;
  authenticatedActorId?: string;
  context?: string;
  scriptEpisodeId?: string;
  surface?: WorkflowSurface;
  target?: { kind: string; id?: string } | null;
  workflowRoute: WorkflowRoute;
  model?: string;
  effort?: string;
  activeSkillOptions?: SkillActivationOptions;
  activeSkill?: Skill;
  successfulTools?: string[];
  toolNames?: string[];
}

/** 必需工具提醒有界；耗尽仍未提交就以 incomplete 失败并保留草稿。 */
const MAX_REQUIRED_TOOL_NUDGES = 2;

/**
 * 把一个回合内多次技能激活的选项合成一份范围。
 *
 * 同一轮工具调用里可能有多次注入（例如模型连续调了两次 `invoke_skill`），此时要把各自的约束合并，
 * 而不是让后一次悄悄覆盖前一次——那个覆盖是技能注入漂移与「工具不可用」报错的主要来源。
 * 合并规则：工具白/黑名单取并集，`requiredTools` 取并集，任一注入声明了不限工具则整体不限；
 * `model` 与 `effort` 取最后一个非空值；`completion` 只要有一个是 `tool_commit` 就是 `tool_commit`。
 */
function compositeScope(
  options: (SkillActivationOptions | undefined)[],
): SkillActivationOptions | undefined {
  const defined = options.filter((o): o is SkillActivationOptions => o != null);
  if (defined.length === 0) return undefined;

  const requiredTools = new Set<string>();
  const alwaysTools = new Set<string>();
  const allowedTools = new Set<string>();
  const disallowedTools = new Set<string>();
  let hasUnrestricted = false;
  let completion: "model_response" | "tool_commit" | undefined;
  let model: string | undefined;
  let effort: string | undefined;

  for (const opt of defined) {
    if (opt.requiredTools) for (const t of opt.requiredTools) requiredTools.add(t);
    if (opt.model) model = opt.model;
    if (opt.effort) effort = opt.effort;
    if (opt.completion === "tool_commit") completion = "tool_commit";
    if (!opt.tools) {
      hasUnrestricted = true;
    } else {
      if (opt.tools.always) for (const t of opt.tools.always) alwaysTools.add(t);
      if (opt.tools.allowed) for (const t of opt.tools.allowed) allowedTools.add(t);
      if (opt.tools.disallowed) for (const t of opt.tools.disallowed) disallowedTools.add(t);
    }
  }

  const tools = hasUnrestricted
    ? undefined
    : {
        allowed: allowedTools.size > 0 ? [...allowedTools] : undefined,
        disallowed: disallowedTools.size > 0 ? [...disallowedTools] : undefined,
        always: alwaysTools.size > 0 ? [...alwaysTools] : undefined,
      };

  return {
    tools,
    model,
    effort,
    requiredTools: requiredTools.size > 0 ? [...requiredTools] : undefined,
    completion,
  };
}

/**
 * 主 Agent 会话。一个项目会话一个实例，活到会话结束；系统提示词在构造时冻结，
 * 消息历史只在尾部增长（或由压缩整体重建），这正是前缀缓存能一直命中的原因。
 */
export class AgentSession {
  readonly sessionId: string;
  readonly projectId: string;
  private readonly prompt: FrozenPrompt;
  private readonly llm: LlmClient;
  private readonly tools: ToolRegistry;
  private readonly skills: SkillSource;
  private readonly state: ProjectStateAccess;
  /** 本回合实际使用的模型，由 `send()` 每轮重算；undefined 表示交给宿主用默认模型。 */
  private model?: string;
  /** 本回合的推理强度覆盖；每次 `send` 开始时重置，所以不会跨回合残留。 */
  private turnEffort?: string;
  private readonly resolveModel?: () => string | undefined;
  /**
   * 构造时解析出的会话默认模型。回合级覆盖只影响本回合；之后某轮没给覆盖时模型回到这个默认值，
   * 而不是停在上一轮选的那个模型上。
   */
  private readonly defaultModel?: string;
  private readonly subagentModel?: string;
  private readonly compressionThreshold: number;
  private readonly keepRecent: number;
  private readonly archiveChunk?: (markdown: string) => Promise<string>;
  private readonly maxToolRounds: number;
  private readonly stallPauseMs: number;
  private readonly llmTimeoutMs: number;
  private readonly llmIdleTimeoutMs: number;
  private readonly maxTotalTokens: number;
  private readonly approval?: ToolContext["approval"];
  /**
   * 自动生产模式；构造时固定。
   *
   * 只影响两处：提示词追加自动执行段（见构造函数），以及 `request_user_feedback` 的工具结果
   * 被改写成「继续执行」指令而不是暂停回合。审批等危险操作分支不受影响。
   */
  private readonly automationMode: boolean;
  /** 当前回合 id；不在回合中时为 null。审批续跑与工具调用都带上它做归属校验。 */
  private currentTurnId: string | null = null;
  private readonly flowGuard?: FlowGuardHook;
  /** 场景工作流模型（Phase 1.5），传入后参与本轮路由解析。 */
  private readonly scenarioModel?: ScenarioWorkflowModel | null;
  /**
   * 事件出口。可变是刻意的：宿主按请求挂上一个处理器把一轮的增量、工具步骤、用量流出去，
   * 请求结束再摘掉。`subscribe` 的订阅者与之并行收到同一批事件。
   */
  onEvent?: (event: SessionEvent) => void;
  private readonly eventSubscribers = new Set<(event: SessionEvent) => void>();
  private readonly skillStreamHandlers?: LlmStreamHandlers;

  /** 会话的完整历史；第一个元素恒为 system 提示词，其余只在尾部增长。 */
  private messages: AgentMessage[] = [];
  /** 已归档的压缩分块，按时间先后排列；压缩时把除最新一个之外的都写进摘要的引用列表。 */
  private chunks: ChunkRef[] = [];
  /** 待注入的技能说明，在工具轮结束后统一 flush，保证消息配对顺序。 */
  private pendingInjections: PendingInjection[] = [];
  /** 本回合的技能范围（工具白/黑名单、必需工具等），由多次技能激活合并而成。 */
  private currentTurnScope?: SkillActivationOptions;
  /** 本回合已注入的「必需工具未调用」催促次数，上限 `MAX_REQUIRED_TOOL_NUDGES`。 */
  private requiredToolNudgeCount = 0;
  /** 本回合激活的技能定义，用于把 `activeSkill` 传给模型客户端。 */
  private activeSkill?: Skill;
  /** 本回合的上下文消息（宿主传入的界面上下文），插入在历史之前一起发送。 */
  private turnContext: AgentMessage | null = null;
  /** 本回合的用户原文；改写判定与审批续跑都要用。 */
  private turnUserText: string | null = null;
  /** 本回合关联的剧集 id，用于把助手产物落到对应剧集。 */
  private turnScriptEpisodeId: string | null = null;
  /** 本回合的工作流路由，决定可见技能与允许的任务类型。 */
  private turnWorkflowRoute: WorkflowRoute | null = null;
  /** 宿主传入的取消信号；本回合内所有子调用都由它派生（见 `createTurnTimeout`）。 */
  private turnSignal?: AbortSignal;
  private turnAuthenticatedActorId?: string;
  /** 本回合的调用次数与 token 预算计数，每轮重置。 */
  private turnBudget?: LlmExecutionBudget;
  /** 本回合 agent_turn 调用累计的输入 + 输出 token；`LlmExecutionBudget` 只记输出，输入侧在这里补。 */
  private turnTotalTokens = 0;
  /** 本回合已激活的技能名，用于注入去重与多技能提醒。 */
  private turnInvokedSkills = new Set<string>();
  /** 本回合已被 flow guard 改写过的规则 id，随判定上下文传回守卫（守卫当前不读它，见 `flowGuard.ts`）。 */
  private turnFlowGuardRewrites = new Set<string>();
  /** 状态读取缓存：键是 kind+query，值是内容指纹；写入后按 kind 局部失效。 */
  private stateReadCache = new Map<string, { fingerprint: string }>();
  /** 正在跑的空闲维护任务；`stopMaintenance` 会中止它并等它收尾。 */
  private maintenance: { controller: AbortController; settled: Promise<void> } | null = null;
  /** 等审批而暂停的回合快照，续跑成功或明确拒绝后清空。 */
  private pendingApproval: PendingApprovalTurn | null = null;
  /** 同一实例所有历史变更入口在首个 await 前占用；防止另一轮被失败回滚截掉。 */
  private operationActive = false;
  private lastCallToolNames?: string[];

  /**
   * 建会话并写入冻结后的系统提示词；存续期间不再重建提示词。
   *
   * 技能类工具（`invoke_skill` / `read_skill_resource`）在这里按需注册，
   * 未提供技能来源的宿主（如压缩/预热的轻量会话）不会带上它们。
   */
  constructor(opts: SessionOptions) {
    this.sessionId = opts.sessionId;
    this.projectId = opts.projectId;
    this.automationMode = opts.automationMode === true;
    // 自动模式的指令段追加在提示词末尾；宿主若已在 `SystemPromptLayers` 开启，派生结果与之一致。
    this.prompt = this.automationMode ? opts.prompt.withAutomationMode() : opts.prompt;
    this.llm = opts.llm;
    this.tools = opts.tools;
    this.skills = opts.skills;
    this.state = opts.state;
    this.model = opts.model;
    this.defaultModel = opts.model;
    this.resolveModel = opts.resolveModel;
    this.subagentModel = opts.subagentModel;
    this.compressionThreshold = opts.compressionThreshold ?? 80_000;
    this.keepRecent = opts.keepRecent ?? 8;
    this.archiveChunk = opts.archiveChunk;
    this.maxToolRounds = opts.maxToolRounds ?? 24;
    this.stallPauseMs = opts.stallPauseMs ?? DEFAULT_STALL_PAUSE_MS;
    // 这是硬上限，不是主要防线——正常慢 provider 情况下真正触发的是 createTurnTimeout 的
    // 空闲窗口。上限留得宽，只为兜住病态调用（例如一条流永远在吐增量）。
    this.llmTimeoutMs = opts.llmTimeoutMs ?? 1_800_000;
    this.llmIdleTimeoutMs = opts.llmIdleTimeoutMs ?? DEFAULT_LLM_IDLE_TIMEOUT_MS;
    const turnPolicy = DEFAULT_LLM_POLICIES.agent_turn;
    this.maxTotalTokens =
      opts.maxTotalTokens ??
      turnPolicy.maxTotalOutputTokens * Math.max(turnPolicy.maxCalls, this.maxToolRounds + 2);
    this.flowGuard = opts.flowGuard;
    this.scenarioModel = opts.scenarioModel;
    this.onEvent = opts.onEvent;
    this.skillStreamHandlers = opts.skillStreamHandlers;
    this.approval = opts.approval;

    // 只有存在技能时才注册技能相关工具；`register` 对重名会抛错，所以先查一遍。
    if (this.skills.index().length > 0 && !this.tools.get("invoke_skill")) {
      this.tools.register(buildInvokeSkillTool(this.skills, this.tools));
    }
    if (this.skills.index().length > 0 && !this.tools.get("read_skill_resource")) {
      this.tools.register(buildReadSkillResourceTool(this.skills));
    }
    this.messages = [{ role: "system", content: this.prompt.text }];
  }

  /** 会话历史（只读视图，含 system 与 systemInjected 消息）。 */
  get history(): readonly AgentMessage[] {
    return this.messages;
  }

  /** 已归档的压缩分块（只读视图）。 */
  get archivedChunks(): readonly ChunkRef[] {
    return this.chunks;
  }

  /** 订阅事件，返回取消订阅函数。与 `onEvent` 收到同一批事件，订阅者抛错不影响其他订阅者。 */
  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.eventSubscribers.add(listener);
    return () => {
      this.eventSubscribers.delete(listener);
    };
  }

  /**
   * 恢复一份已序列化的会话。
   *
   * 历史必须以本会话冻结的提示词开头（逐字比对），否则抛错：提示词对不上说明这份历史属于
   * 另一个版本的会话，混用会让缓存前缀失效并让模型看到两套规则。提示词确实升级过的场景
   * 用 `restoreReplacingSystemPrompt`。
   */
  restore(messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system" || messages[0].content !== this.prompt.text) {
      throw new Error("Restored history must start with this session's frozen system prompt");
    }
    this.messages = messages;
    this.chunks = chunks;
  }

  /**
   * 冻结提示词变化后恢复用户可见的历史：换掉第一条 system，其余照旧。
   *
   * 提示词会因为技能升级或基础规则调整而合法地变化，这不该把项目级对话变成只有一条消息的新会话。
   */
  restoreReplacingSystemPrompt(messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system") {
      throw new Error("Restored history must start with a system prompt");
    }
    this.messages = [{ role: "system", content: this.prompt.text }, ...messages.slice(1)];
    this.chunks = chunks;
  }

  /**
   * 按 runId 恢复一个生产运行的会话。
   *
   * 与 `restore` / `restoreReplacingSystemPrompt` 假定「持久化对话熬过了重启」不同，
   * 这里允许原会话已被回收后，仍从按运行范围保存的历史重建会话。
   *
   * `runId` 只是记在实例的隐式属性 `__productionRunId` 上，仓库里目前没有读取方；
   * 工具若要按运行定位，需要先补齐读取侧。
   */
  restoreWithRunId(runId: string, messages: AgentMessage[], chunks: ChunkRef[]): void {
    if (messages[0]?.role !== "system") {
      throw new Error("Restored history must start with a system prompt");
    }
    // 提示词一致就保留原样，否则换成当前提示词（语义同 restoreReplacingSystemPrompt）。
    if (messages[0].content === this.prompt.text) {
      this.messages = messages;
    } else {
      this.messages = [{ role: "system", content: this.prompt.text }, ...messages.slice(1)];
    }
    this.chunks = chunks;
    // runId 挂在实例的隐式属性上（无类型声明，也没有读取方）。
    (this as unknown as Record<string, unknown>).__productionRunId = runId;
  }

  /** 序列化会话以便持久化：历史（含 system）、分块引用与当前提示词文本。 */
  serialize(): { messages: AgentMessage[]; chunks: ChunkRef[]; systemPrompt: string } {
    return { messages: this.messages, chunks: this.chunks, systemPrompt: this.prompt.text };
  }

  /**
   * 取给用户展示的对话历史：只要真实的用户与助手文本，跳过 system 与系统注入的消息。
   *
   * 工具消息一般是内部动作（读状态等），只有 `request_user_feedback` 这类把问题交给用户的工具结果
   * 会以助手身份补进历史，用户重新打开会话时才看得到自己回答过什么。
   * `id` 按输出顺序生成，只用于前端列表键。
   */
  visibleHistory(): { id: string; role: "user" | "assistant"; content: string }[] {
    const out: { id: string; role: "user" | "assistant"; content: string }[] = [];
    for (const message of this.messages) {
      if (message.role === "system" || message.systemInjected) continue;
      const text = agentMessageText(message.content);
      if ((message.role === "user" || message.role === "assistant") && text) {
        out.push({ id: `history-${out.length + 1}`, role: message.role, content: text });
      } else if (message.role === "tool") {
        const question = pendingQuestionFromResult(text, message.toolCallId ?? "");
        if (question) {
          out.push({
            id: `history-${out.length + 1}`,
            role: "assistant",
            content: question.question,
          });
        }
      }
    }
    return out;
  }

  /**
   * 跑一个用户回合，返回最终助手文本；中途暂停（等审批、等用户回答）时返回空串。
   *
   * LLM 契约（D-022）：用途固定 `agent_turn`（每轮一次调用，另有最多一次无工具的收尾调用）；
   * 模型按「本回合显式覆盖 → 待续跑的审批快照 → 宿主的 `resolveModel` → 构造时的默认模型」取；
   * 响应为 `LlmResponse`（文本、工具调用、用量、finishReason）；单次输出上限与超时来自
   * `DEFAULT_LLM_POLICIES.agent_turn` 与 `createTurnTimeout`（硬上限 `llmTimeoutMs` ms、
   * 空闲窗口 `llmIdleTimeoutMs` ms）；预算 `turnBudget` 按调用次数与累计输出 token 计，每次 `send` 重置；
   * `AbortSignal` 来自 `opts.signal`（宿主的请求信号），派生出本回合所有子调用的信号。
   *
   * 回合是事务性的：任何一轮失败或被中止，历史回滚到回合前的快照。否则被打断的工具轮会留下
   * 「assistant(toolCalls) 没有对应结果」的历史——provider 会拒绝后续每次调用，整个会话就废了。
   *
   * @throws `FlowGuardError`（守卫阻断）、`LlmExecutionError`（预算、输出截断等；停滞已改为催促后重试）、
   *         宿主信号触发的 `AbortError`
   */
  async send(
    userText: string,
    opts: {
      /** 可信宿主认证的用户；不来自消息正文或模型工具参数。 */
      authenticatedActorId?: string;
      /** 宿主请求的取消信号；派生本回合所有子调用。 */
      signal?: AbortSignal;
      /** 界面上下文文本，作为 systemInjected 消息插在历史最前，不进用户可见对话。 */
      context?: string;
      /** 附件（图片等），随用户消息一起发给模型。 */
      files?: AgentMessage["files"];
      /** 仅本回合生效的模型覆盖；缺省时用会话默认模型。 */
      model?: string;
      /** 仅本回合生效的推理强度覆盖。 */
      effort?: string;
      /** 关联的剧集 id，助手结构化产物落库时带上它。 */
      scriptEpisodeId?: string;
      /** 发起界面，参与本轮工作流路由判定。 */
      surface?: WorkflowSurface;
      /** 操作目标（画布节点、剧集等），参与路由判定；null 表示显式无目标。 */
      target?: { kind: string; id?: string } | null;
      /** 回合 id；缺省由会话生成，审批续跑必须传同一个。 */
      turnId?: string;
      /** 续跑一轮因等审批而暂停的回合：恢复当时的目标、模型与技能范围，不重复压历史。 */
      resumeAfterApproval?: boolean;
      /** 允许宿主任务运行器激活宿主路由的技能。 */
      hostRoutedSkill?: boolean;
      /** 宿主已解析的任务意图，避免把附带的原文当成路由指令；仅 hostRoutedSkill 生效。 */
      hostWorkflowText?: string;
      /**
       * 每个工具轮之后、下一次模型调用之前调用；返回宿主已从队列取出的引导，空数组表示没有。
       * 抛错会被吞掉，宿主数据层出错不应让回合失败（D-1001）。
       */
      takeSteering?: () => readonly SteeringInput[];
    } = {},
  ): Promise<string> {
    if (this.operationActive) throw new Error("agent_turn_busy");
    this.operationActive = true;
    try {
      const resumeAfterApproval = opts.resumeAfterApproval === true;
      const pendingApproval = resumeAfterApproval ? this.pendingApproval : null;
      if (resumeAfterApproval && !pendingApproval) {
        throw new Error("approval_continuation_unavailable");
      }
      await this.stopMaintenance();
      // 本回合用哪个模型以这次调用为准：显式覆盖优先，其次沿用续跑快照，再问实时解析器
      // （这样长驻会话也能看到建会话之后改过的设置），最后才回到构造时的默认模型。
      this.model =
        opts.model ?? pendingApproval?.model ?? this.resolveModel?.() ?? this.defaultModel;
      this.turnEffort = opts.effort ?? pendingApproval?.effort;
      if (!resumeAfterApproval) await this.maybeCompress(opts.signal);
      // 状态读缓存只在回合内有效：回合外的写入拿不到通知，跨回合复用会给出过期结论。
      this.stateReadCache.clear();
      this.turnBudget = { calls: 0, repairCalls: 0, outputTokens: 0 };
      this.turnTotalTokens = 0;
      this.turnContext = resumeAfterApproval
        ? pendingApproval?.context
          ? { role: "user", content: pendingApproval.context, systemInjected: true }
          : null
        : opts.context?.trim()
          ? { role: "user", content: opts.context.trim(), systemInjected: true }
          : null;
      this.turnUserText = resumeAfterApproval ? (pendingApproval?.userText ?? userText) : userText;
      this.turnScriptEpisodeId = resumeAfterApproval
        ? (pendingApproval?.scriptEpisodeId ?? null)
        : opts.scriptEpisodeId?.trim() || null;
      this.turnWorkflowRoute = resumeAfterApproval
        ? (pendingApproval?.workflowRoute ?? null)
        : this.resolveTurnWorkflowRoute(
            opts.hostRoutedSkill ? (opts.hostWorkflowText ?? userText) : userText,
            opts,
          );
      this.turnSignal = opts.signal;
      this.turnAuthenticatedActorId =
        opts.authenticatedActorId ?? pendingApproval?.authenticatedActorId;
      this.currentTurnId =
        opts.turnId ?? pendingApproval?.turnId ?? `${this.sessionId}:${Date.now()}`;
      this.turnInvokedSkills.clear();
      this.turnFlowGuardRewrites.clear();
      this.currentTurnScope = pendingApproval?.activeSkillOptions;
      this.activeSkill = pendingApproval?.activeSkill;
      this.requiredToolNudgeCount = 0;
      if (!resumeAfterApproval) {
        this.messages.push({
          role: "user",
          content: userText,
          turnId: this.currentTurnId ?? undefined,
          ...(opts.files?.length ? { files: opts.files } : {}),
        });
        // 工作流路由说明紧跟用户消息，作为 systemInjected 文本一起进 provider 请求。
        this.messages.push({
          role: "user",
          content: this.renderTurnWorkflowInstructions(),
          systemInjected: true,
        });
        if (this.turnWorkflowRoute) {
          this.emit({ type: "workflow_route", route: this.turnWorkflowRoute });
        }
      }
      this.emit({ type: "turn_started" });

      let lastValidLength = this.messages.length;
      /** 正在流式显示的助手文本；失败回滚时只保留它的 trim 结果。 */
      let activeAssistantText = "";
      let pausedForApproval = false;
      try {
        if (!resumeAfterApproval) {
          await this.activateUserInvokedSkill(userText, opts.hostRoutedSkill === true);
        }
        lastValidLength = this.messages.length;

        let finalText = "";
        let completed = false;
        let toolCallsThisTurn = 0;
        let continuationUsed = false;
        // 连续两轮的工具调用指纹：调用名、参数、结果全都一致即判为原地打转。
        let lastToolRoundFingerprint = "";
        /** 连续「无成功写入、无新文本」的工具轮数。 */
        let noProgressRounds = 0;
        let prevToolRoundFingerprint = "";
        /**
         * 把宿主取出的引导作为普通用户消息追加到历史尾部，并记为回滚检查点：
         * 之后失败或取消也保留用户的话。引导之后再读同一份状态不算原地打转，所以清停滞计数。
         */
        const injectSteering = (): void => {
          if (!opts.takeSteering) return;
          let items: readonly SteeringInput[];
          try {
            items = opts.takeSteering();
          } catch (error) {
            console.warn(
              "[session] takeSteering failed:",
              error instanceof Error ? error.message : String(error),
            );
            return;
          }
          if (items.length === 0) return;
          for (const item of items) {
            this.messages.push({
              role: "user",
              content: item.text,
              turnId: this.currentTurnId ?? undefined,
              steerId: item.id,
            });
          }
          lastValidLength = this.messages.length;
          lastToolRoundFingerprint = "";
          prevToolRoundFingerprint = "";
          noProgressRounds = 0;
          this.emit({
            type: "steer_injected",
            items: items.map(({ id, text }) => ({ id, text })),
          });
        };
        /** 本回合成功执行过的工具名，用于判断技能要求的必需工具是否已满足。 */
        const successfulToolsThisTurn = new Set<string>(pendingApproval?.successfulTools ?? []);
        if (
          resumeAfterApproval &&
          this.currentTurnScope?.completion === "tool_commit" &&
          requiredCompletionTools(this.currentTurnScope).length > 0 &&
          requiredCompletionTools(this.currentTurnScope).every((name) =>
            successfulToolsThisTurn.has(name),
          )
        ) {
          const confirmation = "已完成并保存。";
          this.messages.push({ role: "assistant", content: confirmation });
          this.emit({ type: "assistant_text", text: confirmation });
          lastValidLength = this.messages.length;
          return confirmation;
        }
        /** 本回合是否已为空闲超时重试过（`retryDecision("timeout").maxRetries` 为 1）。 */
        let idleRetryUsed = false;
        /**
         * 主回合的 LLM 调用：流空闲中止（`timeout` 码）在尚无任何状态写入时原步骤重试一次。
         * 已写入过项目状态就不重试：重试会让模型在已变化的状态上重放同一步，留给用户判断更稳。
         */
        const callTurnLlm = async (forceNoTools: boolean) => {
          for (;;) {
            activeAssistantText = "";
            try {
              return await this.callLlm(
                true,
                opts.signal,
                (text) => {
                  activeAssistantText += text;
                },
                forceNoTools,
              );
            } catch (err) {
              const decision =
                err instanceof LlmExecutionError && err.code === "timeout" ? err.retry : null;
              const wroteState = STATE_WRITE_TOOLS.some((name) =>
                successfulToolsThisTurn.has(name),
              );
              if (
                !decision?.retry ||
                decision.nextAction !== "retry_same_step" ||
                idleRetryUsed ||
                wroteState ||
                opts.signal?.aborted
              ) {
                throw err;
              }
              idleRetryUsed = true;
            }
          }
        };
        for (let round = 0; round < this.maxToolRounds; round++) {
          throwIfAborted(opts.signal);
          const response = await callTurnLlm(false);
          activeAssistantText = "";

          if (response.toolCalls.length === 0) {
            this.messages.push({
              role: "assistant",
              content: response.text,
              reasoning: response.reasoning,
              reasoningDetails: response.reasoningDetails,
            });
            this.emit({ type: "assistant_text", text: response.text });
            await this.captureAssistantText(response.text);
            lastValidLength = this.messages.length;

            const missingRequiredTools = requiredCompletionTools(this.currentTurnScope).filter(
              (toolName) => !successfulToolsThisTurn.has(toolName),
            );
            if (missingRequiredTools.length > 0) {
              if (this.requiredToolNudgeCount < MAX_REQUIRED_TOOL_NUDGES) {
                this.requiredToolNudgeCount++;
                this.messages.push({
                  role: "user",
                  content: `${REQUIRED_TOOL_NUDGE}\nMissing required tool(s): ${missingRequiredTools.join(", ")}`,
                  systemInjected: true,
                });
                lastValidLength = this.messages.length;
                continue;
              }
              throw new LlmExecutionError(
                "incomplete",
                `required_tools_incomplete:main-agent:${missingRequiredTools.join(",")}`,
              );
            }

            // 截断守卫：模型在工作流中途宣告了下一步却没调用任何工具。催它一次去真正执行；
            // 再停住就按正常完成结束（不无限循环，也不无限烧钱）。
            if (!continuationUsed && isStalledAnnouncement(response.text, toolCallsThisTurn)) {
              continuationUsed = true;
              this.messages.push({
                role: "user",
                content: CONTINUATION_NUDGE,
                systemInjected: true,
              });
              lastValidLength = this.messages.length;
              continue;
            }

            finalText = response.text;
            completed = true;
            break;
          }
          toolCallsThisTurn += response.toolCalls.length;

          const assistantToolMessage: AgentMessage = {
            role: "assistant",
            content: response.text,
            reasoning: response.reasoning,
            reasoningDetails: response.reasoningDetails,
            toolCalls: response.toolCalls,
          };
          this.messages.push(assistantToolMessage);
          await this.captureAssistantText(response.text);

          const roundResults: Array<{ call: ToolCall; result: unknown }> = [];
          for (const call of response.toolCalls) {
            throwIfAborted(opts.signal);
            const toolStartedAtMs = Date.now();
            this.emit({ type: "tool_call", call, startedAtMs: toolStartedAtMs });
            const executedResult = normalizeToolResult(
              await this.tools.execute(call.name, call.arguments, this.toolContext(), {
                toolCallId: call.id,
                turnId: this.currentTurnId ?? undefined,
                policy: this.currentTurnScope?.tools,
                toolNames: this.lastCallToolNames,
              }),
            );
            // 自动生产模式：把「待用户回答」改写成「不要提问、按推荐项继续」的普通工具结果。
            // 改写后不再含 `pendingUserQuestion`，主循环因此继续下一轮工具调用而不是暂停回合；
            // 轮次上限、token 预算与审批分支都照旧生效。非自动模式原样使用执行结果。
            const feedback = this.automationMode ? automationFeedbackResult(executedResult) : null;
            const result = feedback ?? executedResult;
            if (!isToolResultError(result)) successfulToolsThisTurn.add(call.name);
            roundResults.push({ call, result });
            this.emit({
              type: "tool_result",
              callId: call.id,
              result,
              durationMs: Math.max(0, Date.now() - toolStartedAtMs),
            });
            this.messages.push({
              role: "tool",
              content: typeof result === "string" ? result : JSON.stringify(result),
              toolCallId: call.id,
              toolName: call.name,
              toolError: isToolResultError(result),
            });

            const approval = pendingApprovalFromResult(result);
            if (approval) {
              // 暂停一轮等人工批准：把续跑需要的一切存进快照，历史保持在一半的状态，
              // 宿主批准后走 executeApprovedTool + send({ resumeAfterApproval: true })。
              this.pendingApproval = {
                turnId: this.currentTurnId ?? `${this.sessionId}:${Date.now()}`,
                toolCallId: call.id,
                userText: this.turnUserText ?? userText,
                authenticatedActorId: this.turnAuthenticatedActorId,
                ...(typeof this.turnContext?.content === "string"
                  ? { context: this.turnContext.content }
                  : {}),
                ...(this.turnScriptEpisodeId ? { scriptEpisodeId: this.turnScriptEpisodeId } : {}),
                workflowRoute:
                  this.turnWorkflowRoute ?? this.resolveTurnWorkflowRoute(userText, {}),
                model: this.model,
                effort: this.turnEffort,
                activeSkillOptions: this.currentTurnScope,
                activeSkill: this.activeSkill,
                successfulTools: [...successfulToolsThisTurn],
                toolNames: this.lastCallToolNames,
              };
              // 宿主生成并持久化的续跑元数据；重启后重新加载技能政策，凭证本身不扩权。
              const pendingResult = this.messages[this.messages.length - 1];
              if (pendingResult)
                pendingResult.content = JSON.stringify({
                  ...(result as Record<string, unknown>),
                  approvalContinuation: {
                    skillNames: [
                      ...new Set([
                        ...this.turnInvokedSkills,
                        ...(this.activeSkill ? [this.activeSkill.name] : []),
                      ]),
                    ],
                    scriptEpisodeId: this.turnScriptEpisodeId,
                    context:
                      typeof this.turnContext?.content === "string"
                        ? this.turnContext.content
                        : undefined,
                    model: this.model,
                    effort: this.turnEffort,
                    toolNames: this.lastCallToolNames,
                  },
                });
              pausedForApproval = true;
              // 未执行的尾调用没有结果，也没有授权；从历史中移除，绝不为配对补执行。
              assistantToolMessage.toolCalls = response.toolCalls.slice(0, roundResults.length);
              this.flushPendingInjections();
              this.emit({ type: "approval", approval });
              return "";
            }

            const question = pendingQuestionFromResult(result, call.id);
            if (question) {
              assistantToolMessage.toolCalls = response.toolCalls.slice(0, roundResults.length);
              // 同一轮里可能已经排了技能注入（invoke_skill 在提问工具之前返回了「说明已展开」）。
              // 现在立刻 flush，让用户回答进来的那份历史里就有这些说明；否则它们会漂到
              // 之后某个不相关回合的第一轮工具调用里。
              this.flushPendingInjections();
              this.emit({ type: "user_question", question });
              return "";
            }
          }

          // 本轮工具调用全部成功，把这里记为检查点。
          lastValidLength = this.messages.length;
          const toolRoundFingerprint = stableStringify(
            roundResults.map(({ call, result }) => ({
              name: call.name,
              arguments: call.arguments,
              result,
            })),
          );
          if (
            toolRoundFingerprint === lastToolRoundFingerprint ||
            toolRoundFingerprint === prevToolRoundFingerprint
          ) {
            // 真的在打转：连续两轮的调用、参数、结果完全一致（弱模型反复读同一份状态）。
            // 此时若硬性完成契约还没满足，就是真失败，直接抛出来。
            // 否则不要回滚整轮：跳出循环去走下面的「无工具收尾调用」，让用户拿到已经做出来的东西
            // 和一段收尾说明，而不是一句「执行失败」。
            const stalledMissingRequired = requiredCompletionTools(this.currentTurnScope).filter(
              (toolName) => !successfulToolsThisTurn.has(toolName),
            );
            if (stalledMissingRequired.length > 0) {
              // 停滞不再终止回合（2026-10-10 产品决策）：催促后暂停原轮重试。
              // continue 会执行 round++，先回退让停滞轮不消耗轮次上限；真正的停止
              // 护栏是调用/输出预算（budget_exhausted，允许停止）与取消信号。
              this.messages.push({ role: "user", content: STALL_NUDGE, systemInjected: true });
              lastValidLength = this.messages.length;
              await delay(this.stallPauseMs, opts.signal);
              injectSteering();
              round--;
              continue;
            }
            break;
          }
          prevToolRoundFingerprint = lastToolRoundFingerprint;
          lastToolRoundFingerprint = toolRoundFingerprint;

          // 无进展停止：参数各不相同的纯读取轮绕得过上面的指纹检测，这里按「有没有产出」再兜一道。
          // 产出 = 本轮有新文本，或有非只读工具成功执行。
          const madeProgress =
            response.text.trim().length > 0 ||
            roundResults.some(
              ({ call, result }) => !isToolResultError(result) && !READ_ONLY_TOOLS.has(call.name),
            );
          noProgressRounds = madeProgress ? 0 : noProgressRounds + 1;
          if (noProgressRounds >= MAX_NO_PROGRESS_ROUNDS) {
            const stalledMissingRequired = requiredCompletionTools(this.currentTurnScope).filter(
              (toolName) => !successfulToolsThisTurn.has(toolName),
            );
            const reason = `Agent made no progress for ${noProgressRounds} consecutive tool rounds (no successful write and no new text).`;
            if (stalledMissingRequired.length > 0) {
              // 无进展也不再终止回合（2026-10-10 产品决策）：催促后暂停原轮重试，
              // 计数清零；护栏与停滞分支相同（预算与取消）。
              this.messages.push({ role: "user", content: STALL_NUDGE, systemInjected: true });
              lastValidLength = this.messages.length;
              await delay(this.stallPauseMs, opts.signal);
              noProgressRounds = 0;
              injectSteering();
              round--;
              continue;
            }
            // 与重复调用停滞同一处理：不回滚已做出的东西，注入原因后跳出去走无工具收尾。
            this.messages.push({
              role: "user",
              content: `[SYSTEM] ${reason} Stop calling tools and tell the user what was done and what is blocking you.`,
              systemInjected: true,
            });
            lastValidLength = this.messages.length;
            break;
          }

          // 延后的技能注入在工具结果之后 flush，保证消息顺序是
          // assistant(toolCalls) → tool(结果) → assistant(文本)。
          this.flushPendingInjections();
          lastValidLength = this.messages.length;

          // 多个技能同时激活时，提醒模型哪些已经调用过，免得它重调或在多轮工具调用后跟丢。
          if (this.turnInvokedSkills.size > 1 && round >= 3) {
            const skillsSummary = [...this.turnInvokedSkills].join(", ");
            this.messages.push({
              role: "user",
              content: `[SYSTEM] Skills already invoked this turn: ${skillsSummary}. Do not re-invoke them unless explicitly needed.`,
              systemInjected: true,
            });
            lastValidLength = this.messages.length;
          }

          const requiredTools = requiredCompletionTools(this.currentTurnScope);
          // 快照到局部变量，绕开 TS 5.9 在 for 循环体里对 `this.*` 字段的过度收窄
          // （方法调用之后字段可能已被改过，类型却还停在旧值）。
          const snap: SkillActivationOptions | undefined = this.currentTurnScope as
            | SkillActivationOptions
            | undefined;
          if (
            snap?.completion === "tool_commit" &&
            requiredTools.length > 0 &&
            requiredTools.every((toolName) => successfulToolsThisTurn.has(toolName))
          ) {
            // 契约是「必须落库」而不是「必须说一句总结」：必需工具都成功后直接收尾，
            // 由这里补一句确认语，不再多花一次模型调用。
            const confirmation = "已完成并保存。";
            this.messages.push({ role: "assistant", content: confirmation });
            this.emit({ type: "assistant_text", text: confirmation });
            lastValidLength = this.messages.length;
            return confirmation;
          }

          // 放在 tool_commit 早退之后：技能已落库时回合照常结束，未消费的引导留在队列等下一轮。
          injectSteering();
        }
        if (completed) return finalText;
        // 有硬性完成契约（例如必须写库）的技能始终没满足，是真失败，不是轮数上限的问题——
        // 抛错，而不是编一句收尾话糊过去。
        const stillMissingRequired = requiredCompletionTools(this.currentTurnScope).filter(
          (toolName) => !successfulToolsThisTurn.has(toolName),
        );
        if (stillMissingRequired.length > 0) {
          throw new LlmExecutionError(
            "incomplete",
            `required_tools_incomplete:main-agent:${stillMissingRequired.join(",")}`,
          );
        }
        // 否则轮数上限只是一道通用护栏，不该让整轮失败并回滚 Agent 做过的所有事。
        // 这里补一次不带工具的调用，让模型基于已有进展给一段收尾回答。
        throwIfAborted(opts.signal);
        injectSteering();
        const finalResponse = await callTurnLlm(true);
        activeAssistantText = "";
        this.messages.push({
          role: "assistant",
          content: finalResponse.text,
          reasoning: finalResponse.reasoning,
          reasoningDetails: finalResponse.reasoningDetails,
        });
        this.emit({ type: "assistant_text", text: finalResponse.text });
        await this.captureAssistantText(finalResponse.text);
        lastValidLength = this.messages.length;
        return finalResponse.text;
      } catch (err) {
        const validHistory = this.messages.slice(0, lastValidLength);
        // 回滚到最后一个一致检查点，只保留模型失败/中止时正在流出的那段文本。
        // 刻意不保留某轮工具调用没跑完时写下的前言：那种前言常常在宣告这一轮即将做的事
        // （如「我现在写分镜表」），而工具调用已被回滚，留下的历史会声称一次从未提交的写入。
        const assistantText = activeAssistantText.trim();
        this.messages = [
          ...validHistory,
          ...(assistantText ? [{ role: "assistant" as const, content: assistantText }] : []),
        ];
        this.pendingInjections = [];
        this.stateReadCache.clear();
        throw err;
      } finally {
        this.turnContext = null;
        this.turnUserText = null;
        this.turnScriptEpisodeId = null;
        this.turnSignal = undefined;
        this.turnAuthenticatedActorId = undefined;
        this.currentTurnId = null;
        this.turnBudget = undefined;
        this.turnInvokedSkills.clear();
        this.turnFlowGuardRewrites.clear();
        this.stateReadCache.clear();
        if (!pausedForApproval) {
          this.pendingApproval = null;
          this.currentTurnScope = undefined;
          this.activeSkill = undefined;
        }
        // 注入严格属于本回合。剩下的尾巴（停滞跳出、轮数上限、发问暂停）不能让它们
        // 漂进之后某一轮的中途。
        this.pendingInjections = [];
      }
    } finally {
      this.operationActive = false;
    }
  }

  /**
   * 把历史截到某个回合首条用户消息之前，返回被截掉的回合 id（按出现顺序）。
   *
   * 回合进行中抛 `agent_turn_busy`；找不到该回合首条（已被压缩或属于无 `turnId` 的旧历史）抛
   * `turn_not_found`。被截回合挂起的审批随之作废，状态读缓存清空；`chunks` 不动——归档块都在
   * 截点之前（D-1008）。
   */
  truncateBeforeTurn(turnId: string): { removedTurnIds: string[] } {
    if (this.operationActive) throw new Error("agent_turn_busy");
    const cut = this.messages.findIndex(isTurnHead(turnId));
    if (cut < 0) throw new Error("turn_not_found");
    const removedTurnIds: string[] = [];
    for (const message of this.messages.slice(cut)) {
      if (isTurnHead()(message) && message.turnId && !removedTurnIds.includes(message.turnId)) {
        removedTurnIds.push(message.turnId);
      }
    }
    this.messages = this.messages.slice(0, cut);
    this.pendingApproval = null;
    this.stateReadCache.clear();
    return { removedTurnIds };
  }

  /**
   * 立即压缩一次历史（不等阈值）；失败会抛出。
   *
   * 只在测试中被调用；生产路径是回合前的 `maybeCompress`（按阈值）与空闲时的 `runMaintenance`。
   *
   * LLM 契约（D-022）：用途 `compression`，单次调用、不重试，超时 180s（`DEFAULT_LLM_POLICIES`）；
   * 响应必须是纯文本，含 `<topics>` 与 `<summary>`，解析见 `compressor.parseSummary`。
   */
  async compress(): Promise<void> {
    return this.compressWithSignal();
  }

  /**
   * 压缩的实际实现，带可取消信号。
   *
   * 不走「复制历史再单独发一次请求」：压缩指令插进现场对话末尾，这次调用因此能吃上已有的前缀缓存。
   * 调用结束后无论成败都把那条指令从历史里弹出（`finally` 里的 pop），保持历史干净。
   * 模型没给出可用摘要就抛错——宁可让这次压缩失败，也不要写入半截摘要。
   */
  private async compressWithSignal(signal?: AbortSignal): Promise<void> {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    const recent = recentTail(this.messages, this.keepRecent);
    // 全部消息都在保留窗口内，压了等于没压，直接返回。
    if (nonSystem.length <= recent.length) return;

    this.emit({ type: "compression_started" });
    this.messages.push(buildCompressionMessage());
    let response: LlmResponse;
    try {
      response = await this.callLlm(false, signal, undefined, false, "compression");
    } finally {
      this.messages.pop();
    }

    const summary = parseSummary(response.text);
    if (!summary) throw new Error("Compression failed: model returned no usable summary");
    const topics = parseTopics(response.text);

    let chunkPath: string | undefined;
    if (this.archiveChunk) {
      // 归档的是被压掉的原文（不含 system 提示词），供之后按路径回查。
      const archive = nonSystem
        .map((m) => `### ${m.role}\n${agentMessageText(m.content)}`)
        .join("\n\n");
      chunkPath = await this.archiveChunk(archive);
      this.chunks.push({ path: chunkPath, topics: topics ?? "", createdAt: Date.now() });
    }

    this.messages = rebuildWithCompression({
      original: this.messages,
      summaryText: summary,
      recent,
      chunkPath,
      topics,
      // 除刚归档的这一个之外，之前的都是历史分块，写进摘要的引用列表。
      previousChunks: this.chunks.slice(0, -1),
    });
    this.emit({ type: "compressed", chunkPath, topics });
  }

  /**
   * 空闲钩子：值得压就压一次，再发一个最小请求让 provider 重建或刷新缓存窗口，
   * 用户下一条消息因此从热缓存起步。
   *
   * 并发保护：已有维护在跑时直接返回同一个 promise，不会并发压缩同一份历史。
   */
  async idleMaintain(): Promise<void> {
    if (this.maintenance) return this.maintenance.settled;
    const controller = new AbortController();
    const settled = this.runMaintenance(controller.signal).finally(() => {
      if (this.maintenance?.controller === controller) this.maintenance = null;
    });
    this.maintenance = { controller, settled };
    return settled;
  }

  /**
   * 空闲维护的实际步骤：历史超过阈值一半就压缩（留出余量，免得用户下一条消息一来就触发压缩），
   * 然后预热一次缓存。
   */
  private async runMaintenance(signal: AbortSignal): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold / 2) {
      await this.compressWithSignal(signal);
    }
    await this.prewarm(signal);
  }

  /**
   * 发一条最小请求刷新 provider 的缓存窗口。失败时把插入的 ping 消息弹掉，历史不受影响。
   *
   * 成功的标志是模型回了话；回复内容本身没用，但会作为 systemInjected 助手消息留在历史里，
   * 让下一次调用的前缀与缓存窗口对齐。
   */
  async prewarm(signal?: AbortSignal): Promise<void> {
    this.messages.push({
      role: "user",
      content: "[SYSTEM] Cache pre-warm ping. Reply with the single word: ok",
      systemInjected: true,
    });
    try {
      const response = await this.callLlm(false, signal, undefined, false, "prewarm");
      this.messages.push({
        role: "assistant",
        content: response.text || "ok",
        systemInjected: true,
      });
      this.emit({ type: "prewarmed" });
    } catch (error) {
      // 预热失败语义安全（缓存命中不改变语义），但「每次预热都失败」这类 provider 侧异常
      // （URL 过期、额度耗尽）只能从冷缓存性能症状反推，必须可见。
      console.warn(
        "[session] prewarm failed:",
        error instanceof Error ? error.message : String(error),
      );
      this.messages.pop();
    }
  }

  /**
   * 把助手文本里 XML 标记的工作区产物落成结构化状态。
   *
   * 落库失败不打断回合：文本还在对话里，用户或 Agent 之后可以显式再存一次。
   */
  private async captureAssistantText(text: string): Promise<void> {
    if (!text || !this.state.captureStructured) return;
    try {
      const result = await this.state.captureStructured(
        text,
        this.turnUserText || this.turnScriptEpisodeId
          ? {
              ...(this.turnUserText ? { userText: this.turnUserText } : {}),
              ...(this.turnScriptEpisodeId ? { scriptEpisodeId: this.turnScriptEpisodeId } : {}),
            }
          : undefined,
      );
      const changes = collectProjectChanges(result);
      if (changes.length > 0) this.emit({ type: "state_changed", changes });
    } catch (error) {
      // 刻意不致命：文本还在对话里，用户或 Agent 之后可以显式再存一次。但失败必须可见——
      // 静默吞掉会让产物「看似正常」地留在文本里而从未成为结构化状态。
      console.warn(
        "[session] structured capture failed:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** 回合开始前的阈值检查：超过就压缩，并清掉状态读缓存（历史变了，缓存结论不再可信）。 */
  private async maybeCompress(signal?: AbortSignal): Promise<void> {
    if (estimateTokens(this.messages) > this.compressionThreshold) {
      this.stateReadCache.clear();
      await this.compressWithSignal(signal);
    }
  }

  /** 中止并等待正在跑的空闲维护；维护自身的失败在这里被吞掉。 */
  private async stopMaintenance(): Promise<void> {
    const maintenance = this.maintenance;
    if (!maintenance) return;
    maintenance.controller.abort();
    await maintenance.settled.catch(() => {});
  }

  /**
   * 一次 LLM 调用，返回归一化后的响应。
   *
   * LLM 契约（D-022）：`purpose` 决定用哪条策略（默认 `agent_turn`）；模型取
   * `currentTurnScope.model ?? this.model`（技能可以指定模型），`effort` 同理；响应是 `LlmResponse`
   * （文本、工具调用、用量、finishReason）；超时用 `llmTimeoutMs`（硬上限，ms）与
   * `llmIdleTimeoutMs`（空闲窗口，ms）双保险；预算 `turnBudget` 只在 `agent_turn` 下计账；
   * `AbortSignal` 由 `createTurnTimeout` 由 `signal` 派生，取消时同时中止 SDK 请求与本次等待。
   *
   * `emitDeltas` 且客户端支持流式时，文本与思考增量作为会话事件转发（实时对话用）；压缩与预热
   * 走静默调用，只登记用量不打扰界面。
   * `forceNoTools` 用于收尾调用：不带工具，逼模型输出最终文本。
   */
  private async callLlm(
    emitDeltas = false,
    signal?: AbortSignal,
    onTextDelta?: (text: string) => void,
    forceNoTools = false,
    purpose: LlmPurpose = "agent_turn",
  ) {
    const nonSystem = this.messages.filter((m) => m.role !== "system");
    // 回合上下文（界面快照）排在历史之前，且不写进 this.messages——它只对本次发送有效。
    const messages = this.turnContext ? [this.turnContext, ...nonSystem] : nonSystem;
    const timeout = createTurnTimeout(this.llmTimeoutMs, signal, this.llmIdleTimeoutMs);
    const policy = DEFAULT_LLM_POLICIES[purpose];
    if (purpose === "agent_turn" && this.turnBudget) {
      // 调用次数预算绝不能低于轮数上限——每轮就是一次调用，maxCalls 小于 maxToolRounds 会让回合
      // 在「优雅的轮数兜底」之前就以 budget_exhausted（界面上是「临时预算限制」）硬失败。
      // 以此把轮数上限（外加收尾调用的余量）当作约束边界；真正的失控保护是输出 token 与墙钟时间。
      assertBudget(
        { ...policy, maxCalls: Math.max(policy.maxCalls, this.maxToolRounds + 2) },
        this.turnBudget,
      );
    }
    let input: LlmCallInput = {
      system: this.prompt.text,
      messages: applyCacheMarkers(messages),
      tools: forceNoTools ? [] : this.tools.serialize(this.currentTurnScope?.tools),
      model: this.currentTurnScope?.model ?? this.model,
      effort: this.currentTurnScope?.effort ?? this.turnEffort,
      activeSkill: this.activeSkill,
      abortSignal: timeout.signal,
      purpose,
    };
    input = this.applyFlowGuard(input);
    this.lastCallToolNames = input.tools.map((tool) => tool.name);
    let active = true;
    try {
      const providerCall =
        emitDeltas && this.llm.stream
          ? this.llm.stream(input, {
              onTextDelta: (text) => {
                // 每个增量都 kick 一次空闲计时：只要还在出内容，就只有硬上限能触发。
                timeout.kick();
                if (active) {
                  onTextDelta?.(text);
                  this.emit({ type: "assistant_delta", text });
                }
              },
              onReasoningDelta: (text) => {
                timeout.kick();
                if (active) this.emit({ type: "reasoning_delta", text });
              },
              // 工具参数逐块生成期间没有文本增量，同样算活动；首个活动之前不起空闲计时（见 `kick`）。
              onActivity: () => timeout.kick(),
            })
          : this.llm.call(input);
      // 谁先到用谁：provider 结果，或超时/取消拒绝的 promise。
      const response = await Promise.race([providerCall, timeout.promise]);
      this.emit({
        type: "usage",
        usage: response.usage,
        ...(response.performance ? { performance: response.performance } : {}),
      });
      if (purpose === "agent_turn" && this.turnBudget) {
        // 调用次数按实际发生的调用累加；超预算在调用后立刻抛，不留给下一轮再发现。
        this.turnBudget.calls += 1;
        this.turnBudget.outputTokens += response.usage.completionTokens;
        if (this.turnBudget.outputTokens > policy.maxTotalOutputTokens) {
          throw new LlmExecutionError(
            "budget_exhausted",
            `Agent turn output budget exceeded: ${this.turnBudget.outputTokens}/${policy.maxTotalOutputTokens} tokens.`,
          );
        }
        this.turnTotalTokens += response.usage.promptTokens + response.usage.completionTokens;
        if (this.turnTotalTokens > this.maxTotalTokens) {
          throw new LlmExecutionError(
            "budget_exhausted",
            `Agent turn total token budget exceeded: ${this.turnTotalTokens}/${this.maxTotalTokens} tokens (input + output).`,
          );
        }
      }
      // finishReason 说「被截断」或「provider 出错」时，在这里转成执行错误，交给上层分类；
      // `stop` / `tool_call` 这类正常结束返回 null。
      const finishError = response.finishReason
        ? errorCodeForFinishReason(response.finishReason)
        : null;
      if (finishError) {
        throw new LlmExecutionError(
          finishError,
          finishError === "output_limit"
            ? `Model output reached the ${input.purpose} limit before completing the response.`
            : `Model call ended with finish reason: ${response.finishReason}.`,
        );
      }
      return response;
    } finally {
      active = false;
      timeout.dispose();
    }
  }

  /**
   * 把排队的技能注入写进历史，并把它们的范围合并进本回合的技能范围。
   *
   * 调用时机有讲究：只能在「工具结果全部落进历史之后」调用，否则注入消息会插在
   * assistant(toolCalls) 与 tool 结果之间，破坏 provider 要求的配对顺序。
   * 注入文本经 `frameInjection` 包装，作为 systemInjected 的 `user` 消息进请求。
   */
  private flushPendingInjections(): void {
    for (const inj of this.pendingInjections) {
      this.messages.push({
        role: "user",
        content: frameInjection(inj.instructions, inj.task),
        systemInjected: true,
      });
      this.activeSkill = inj.skill;
    }
    this.currentTurnScope = compositeScope([
      this.currentTurnScope,
      ...this.pendingInjections.map((inj) => inj.options),
    ]);
    this.pendingInjections = [];
  }

  /**
   * 处理用户以 `/skill-name 任务` 形式显式发起的技能调用。
   *
   * 依次校验：技能存在且启用、允许用户直接调用、工作流策略允许（唯一例外是宿主路由的技能，
   * 可以被 `model_invocation_disabled` 放行）。任一不过就写一条 systemInjected 说明进历史，
   * 让模型知道这次调用被拒，而不是静默忽略。
   *
   * `execution === "subagent"` 的技能不注入说明，而是另起隔离子会话跑完，把结果作为一条
   * systemInjected 消息交回主 Agent；其余技能排队注入并立即 flush。
   */
  private async activateUserInvokedSkill(userText: string, hostRoutedSkill = false): Promise<void> {
    const request = parseUserSkillInvocation(userText);
    if (!request) return;

    const skill = this.skills.find(request.name);
    if (!skill?.enabled || skill.userInvocable === false) return;

    if (this.turnWorkflowRoute) {
      const policy = assertSkillInvocable(this.turnWorkflowRoute, skill);
      if (!policy.ok && !(hostRoutedSkill && policy.error.code === "model_invocation_disabled")) {
        this.messages.push({
          role: "user",
          content: `Explicit skill invocation rejected by workflow policy: ${JSON.stringify(policy.error)}`,
          systemInjected: true,
        });
        return;
      }
    }

    assertSkillToolContract(skill, this.tools);
    const instructions = await renderSkillPackageInstructionsAsync(
      skill,
      request.argumentsText,
      undefined,
      this.tools.catalog(),
    );
    const options = skillActivationOptions(skill);
    const task = request.task || userText;
    this.turnInvokedSkills.add(skill.name);
    this.emit({ type: "skill_started", skillName: skill.name });

    if (skill.execution === "subagent") {
      const result = await this.runSkillSubagent(instructions, task, options, [skill.name], skill);
      this.messages.push({
        role: "user",
        content: `Skill '${skill.name}' subagent result:\n${result}`,
        systemInjected: true,
      });
      return;
    }

    this.pendingInjections.push({ instructions, task, options, skill });
    this.flushPendingInjections();
  }

  /**
   * 在独立子会话里跑一个技能（`execution === "subagent"` 或工具触发的子 Agent），返回它的最终文本。
   *
   * LLM 契约（D-022）：用途 `isolated_skill`；模型取「技能指定 → `subagentModel` → 主模型」；
   * 调用次数上限同样与轮数对齐（见下）；信号由 `turnSignal` 派生；预算独立于主回合。
   *
   * 隔离性：子会话有全新历史，除状态读取外不携带主会话工具，任何中间产物都不回流主对话，
   * 只有最终文本作为一条 systemInjected 消息交回。`invocationStack` 记录调用链，用于阻断技能互相调用成环。
   */
  private async runSkillSubagent(
    instructions: string,
    task: string,
    options?: SkillActivationOptions,
    invocationStack: string[] = [],
    activeSkill?: Skill,
  ): Promise<string> {
    const timeout = createTurnTimeout(this.llmTimeoutMs, this.turnSignal, this.llmIdleTimeoutMs);
    const budget: LlmExecutionBudget = { calls: 0, repairCalls: 0, outputTokens: 0 };
    // 调用次数上限与轮数上限对齐（再加收尾调用的余量）。固定值 maxCalls（8）小于
    // maxToolRounds（24）会让多步技能在「优雅的轮数兜底」之前就以 budget_exhausted 硬失败，
    // 界面上显示为「技能调用遇到临时预算限制」。
    const policy: LlmExecutionPolicy = {
      ...DEFAULT_LLM_POLICIES.isolated_skill,
      // 缺写入工具时 `runToolLoop` 会整体重跑一次，调用额度要容得下两遍。
      maxCalls: Math.max(
        DEFAULT_LLM_POLICIES.isolated_skill.maxCalls,
        (this.maxToolRounds + 2) * 2,
      ),
    };
    let result: { text: string; messages: AgentMessage[] };
    try {
      result = await runToolLoop({
        system: instructions,
        messages: [
          ...(this.turnContext ? [this.turnContext] : []),
          { role: "user", content: task },
        ],
        registry: this.tools,
        context: this.toolContext(invocationStack),
        policy: options?.tools,
        model: options?.model ?? this.subagentModel ?? this.model,
        effort: options?.effort,
        requiredTools: options?.requiredTools,
        completion: options?.completion,
        maxRounds: this.maxToolRounds,
        scope: "isolated-skill",
        // 停滞催促重试期间要能被任务取消信号打断；暂停时长跟随会话配置（worker 传 0 便于测试）。
        stallPauseMs: this.stallPauseMs,
        signal: timeout.signal,
        call: async (input) => {
          assertBudget(policy, budget);
          let active = true;
          const observe = (callback: (handlers: LlmStreamHandlers) => void) => {
            if (!active || timeout.signal.aborted || !this.skillStreamHandlers) return;
            try {
              callback(this.skillStreamHandlers);
            } catch {
              /* 展示旁路异常不影响生成。 */
            }
          };
          const callInput = {
            ...input,
            activeSkill,
            abortSignal: timeout.signal,
            purpose: "isolated_skill" as const,
          };
          // 隔离子会话不把增量显示到可见对话里，但仍然走流式：有增量才能证明请求还活着，
          // 否则一次慢而正常的生成只能等硬上限兜底。
          try {
            const providerCall = this.llm.stream
              ? this.llm.stream(callInput, {
                  onTextDelta: (delta) => {
                    if (active) timeout.kick();
                    observe((handlers) => handlers.onTextDelta?.(delta));
                  },
                  onReasoningDelta: (delta) => {
                    if (active) timeout.kick();
                    observe((handlers) => handlers.onReasoningDelta?.(delta));
                  },
                  onToolInputStart: (event) =>
                    observe((handlers) => handlers.onToolInputStart?.(event)),
                  onToolInputDelta: (event) =>
                    observe((handlers) => handlers.onToolInputDelta?.(event)),
                  onActivity: () => {
                    if (active) timeout.kick();
                  },
                })
              : this.llm.call(callInput);
            const response = await Promise.race([providerCall, timeout.promise]);
            budget.calls += 1;
            budget.outputTokens += response.usage.completionTokens;
            if (budget.outputTokens > policy.maxTotalOutputTokens) {
              throw new LlmExecutionError(
                "budget_exhausted",
                `Isolated skill output budget exceeded: ${budget.outputTokens}/${policy.maxTotalOutputTokens} tokens.`,
              );
            }
            return response;
          } finally {
            active = false;
            // 空闲窗口只属于当前模型流；工具执行与下一请求的首产出等待不能继承上一轮窗口。
            timeout.stopIdle();
          }
        },
      });
    } finally {
      timeout.dispose();
    }
    await this.captureAssistantText(result.text);
    return result.text;
  }

  /** 解析本轮工作流路由：目标取显式 `target`，否则由 `scriptEpisodeId` 推一个剧集目标。 */
  private resolveTurnWorkflowRoute(
    userText: string,
    opts: {
      surface?: WorkflowSurface;
      target?: { kind: string; id?: string } | null;
      scriptEpisodeId?: string;
    },
  ): WorkflowRoute {
    const target =
      opts.target ??
      (opts.scriptEpisodeId?.trim()
        ? { kind: "script_episode", id: opts.scriptEpisodeId.trim() }
        : null);
    return resolveWorkflowIntent({
      text: userText,
      surface: opts.surface,
      target,
      capabilities: { textModelAvailable: Boolean(this.model) },
      scenarioModel: this.scenarioModel,
    });
  }

  /** 渲染本轮的工作流路由说明；无路由时返回空串（`send` 仍会 push 一条空注入消息）。 */
  private renderTurnWorkflowInstructions(): string {
    if (!this.turnWorkflowRoute) return "";
    const visibleSkills = visibleSkillsForRoute(this.turnWorkflowRoute, this.skills.all?.() ?? []);
    return renderWorkflowRouteInstructions(this.turnWorkflowRoute, visibleSkills);
  }

  /**
   * 组装工具执行上下文：注入项目/会话标识、审批入口、本回合状态访问器、技能注入队列与子 Agent 入口。
   *
   * 每次取用都新造一个对象，`state` 是绑定了本回合缓存与失效逻辑的包装（见 `stateForTurn`）。
   */
  private toolContext(invocationStack: string[] = []): ToolContext {
    const state = this.stateForTurn();
    return {
      projectId: this.projectId,
      sessionId: this.sessionId,
      approval: this.approval,
      authenticatedActorId: this.turnAuthenticatedActorId,
      // 工具可据此跳过确认、改用推荐项；本会话的主循环还额外改写待答问题结果。
      automationMode: this.automationMode,
      state,
      enqueueInjection: (instructions, task, options, skill) => {
        this.pendingInjections.push({ instructions, task, options, skill });
      },
      hasPendingInjection: () => this.pendingInjections.length > 0,
      onSkillStarted: (skillName) => {
        this.turnInvokedSkills.add(skillName);
        this.emit({ type: "skill_started", skillName });
      },
      invocationStack,
      workflowRoute: this.turnWorkflowRoute ?? undefined,
      resolveObjectWorkflowRoute: (input) =>
        resolveWorkflowIntent({
          ...input,
          text: input.taskType === "prompt_generation" ? "生成提示词" : "",
          surface: this.turnWorkflowRoute?.surface,
          capabilities: { textModelAvailable: Boolean(this.model) },
          scenarioModel: this.scenarioModel,
        }),
      runSubagent: async (systemPrompt, task, options, skillName) => {
        // 隔离子会话：全新历史，除状态读取外不带核心工具，任何内容都不回流主对话。
        const activeSkill = skillName ? this.skills.find(skillName) : undefined;
        return this.runSkillSubagent(
          systemPrompt,
          task,
          options,
          skillName ? [...invocationStack, skillName] : invocationStack,
          activeSkill,
        );
      },
    };
  }

  /**
   * 在 Web 宿主校验过审批凭证后，执行那条已持久化的工具调用，并把结果写回历史中原来的 tool 消息位置。
   *
   * 会先做归属校验：调用必须存在于历史、已有对应的 tool 结果消息、结果里带的审批对象
   * （projectId / sessionId / toolCallId / toolName）必须与本会话和这条调用一致、`turnId` 必须与快照相同。
   * 任一不符返回 `{ error: { code } }` 而不是抛错，宿主据此提示用户重试或跳过；code 是
   * `approval_tool_call_missing` / `approval_tool_result_missing` / `approval_request_missing` /
   * `approval_turn_mismatch` 之一。
   * 快照缺失时会按历史里最后一条真实用户消息重建一份（web 侧审批可能跨进程到达）。
   * 成功时替换那条 tool 结果消息的内容并补发一次 `tool_result` 事件，返回工具结果。
   */
  async executeApprovedTool(
    toolCallId: string,
    turnId: string,
    credential: import("./types.js").ToolApprovalCredential,
    authenticatedActorId?: string,
  ): Promise<unknown> {
    if (this.operationActive) return { error: { code: "agent_turn_busy" } };
    this.operationActive = true;
    try {
      const call = [...this.messages]
        .reverse()
        .flatMap((message) => message.toolCalls ?? [])
        .find((candidate) => candidate.id === toolCallId);
      if (!call) return { error: { code: "approval_tool_call_missing", toolCallId } };
      const existingResultIndex = [...this.messages]
        .map((message, index) => ({ message, index }))
        .reverse()
        .find(({ message }) => message.role === "tool" && message.toolCallId === toolCallId)?.index;
      if (existingResultIndex === undefined) {
        return { error: { code: "approval_tool_result_missing", toolCallId } };
      }
      const existingResult = this.messages[existingResultIndex];
      if (!existingResult) return { error: { code: "approval_tool_result_missing", toolCallId } };
      const requestedApproval = existingResult
        ? pendingApprovalFromResult(existingResult.content)
        : null;
      if (
        !requestedApproval ||
        requestedApproval.projectId !== this.projectId ||
        requestedApproval.sessionId !== this.sessionId ||
        requestedApproval.toolCallId !== toolCallId ||
        requestedApproval.toolName !== call.name
      ) {
        return { error: { code: "approval_request_missing", toolCallId } };
      }

      if (!this.pendingApproval || this.pendingApproval.toolCallId !== toolCallId) {
        const userMessage = [...this.messages]
          .reverse()
          .find((message) => message.role === "user" && !message.systemInjected);
        const userText = userMessage ? agentMessageText(userMessage.content) : "";
        const metadata = approvalContinuationFromResult(existingResult.content);
        const explicitSkill = /^\/([\w-]+)/.exec(userText.trim())?.[1];
        const legacyInvocations = this.messages
          .slice(userMessage ? this.messages.indexOf(userMessage) : 0, existingResultIndex)
          .flatMap((message) => message.toolCalls ?? [])
          .filter(
            (candidate) =>
              candidate.name === "invoke_skill" &&
              this.messages.some(
                (message) =>
                  message.role === "tool" &&
                  message.toolCallId === candidate.id &&
                  !message.toolError,
              ),
          )
          .map((candidate) => candidate.arguments.skill_name)
          .filter((name): name is string => typeof name === "string");
        const skillNames = metadata?.skillNames ?? [
          ...new Set([...(explicitSkill ? [explicitSkill] : []), ...legacyInvocations]),
        ];
        const restoredSkills: Skill[] = [];
        for (const name of skillNames) {
          const skill = this.skills.find(name);
          if (!skill?.enabled)
            return { error: { code: "approval_skill_unavailable", skill: name } };
          assertSkillToolContract(skill, this.tools);
          restoredSkills.push(skill);
        }
        this.pendingApproval = {
          turnId,
          toolCallId,
          userText,
          authenticatedActorId,
          workflowRoute: this.resolveTurnWorkflowRoute(userText, {
            scriptEpisodeId: metadata?.scriptEpisodeId,
          }),
          context: metadata?.context,
          scriptEpisodeId: metadata?.scriptEpisodeId,
          model: metadata?.model ?? this.model,
          effort: metadata?.effort,
          activeSkillOptions: compositeScope(restoredSkills.map(skillActivationOptions)),
          activeSkill: restoredSkills.at(-1),
          toolNames: metadata?.toolNames,
        };
      }
      if (this.pendingApproval.turnId !== turnId) {
        return { error: { code: "approval_turn_mismatch", toolCallId } };
      }
      const pending = this.pendingApproval;
      this.turnUserText = pending.userText;
      this.turnAuthenticatedActorId = authenticatedActorId ?? pending.authenticatedActorId;
      pending.authenticatedActorId = this.turnAuthenticatedActorId;
      this.turnScriptEpisodeId = pending.scriptEpisodeId ?? null;
      this.turnWorkflowRoute = pending.workflowRoute;
      this.currentTurnId = turnId;
      this.currentTurnScope = pending.activeSkillOptions;
      this.activeSkill = pending.activeSkill;
      const startedAtMs = Date.now();
      const result = normalizeToolResult(
        await this.tools.execute(call.name, call.arguments, this.toolContext(), {
          toolCallId,
          turnId,
          approvalCredential: credential,
          policy: this.currentTurnScope?.tools,
          toolNames: pending.toolNames,
        }),
      );
      if (!existingResult) {
        return { error: { code: "approval_tool_result_missing", toolCallId } };
      }
      this.messages[existingResultIndex] = {
        ...existingResult,
        content: typeof result === "string" ? result : JSON.stringify(result),
        toolError: isToolResultError(result),
      };
      if (!isToolResultError(result))
        pending.successfulTools = [...new Set([...(pending.successfulTools ?? []), call.name])];
      this.emit({
        type: "tool_result",
        callId: toolCallId,
        result,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
      return result;
    } finally {
      this.operationActive = false;
    }
  }

  /** 清掉被拒绝或已过期的待审批快照，避免留下过期的续跑状态。 */
  clearPendingApproval(toolCallId: string, turnId: string): void {
    if (this.pendingApproval?.toolCallId === toolCallId && this.pendingApproval.turnId === turnId) {
      this.pendingApproval = null;
    }
  }

  /**
   * 广播一条事件给 `onEvent` 与所有订阅者。
   *
   * 每个出口单独 try/catch：实时层的异常不能反向影响会话执行，也不能让一个订阅者
   * 挡住其他订阅者。失败只写 console。
   */
  private emit(event: SessionEvent): void {
    try {
      this.onEvent?.(event);
    } catch (error) {
      console.error("[session] agent session event handler failed:", error);
    }
    for (const listener of this.eventSubscribers) {
      try {
        listener(event);
      } catch (error) {
        console.error("[session] agent session event subscriber failed:", error);
      }
    }
  }

  /**
   * 只失效以该 kind 开头的状态读缓存项：写 `storyboard_rows` 不该连带清掉
   * `script_episodes` 这类无关 kind 的缓存读取。
   */
  private invalidateStateReadCache(kind: string): void {
    // 前缀里带结尾逗号，所以 `storyboard_rows` 不会匹配到
    // `storyboard_rows_extended` 之类共享前缀的 kind。
    const prefix = `{"kind":${JSON.stringify(kind)},`;
    for (const key of this.stateReadCache.keys()) {
      if (key.startsWith(prefix)) this.stateReadCache.delete(key);
    }
  }

  /**
   * 发送前跑一遍守卫：不加守卫原样返回；`pass` 只记事件；`block` 抛 `FlowGuardError`；
   * `rewrite` 把注入消息放到消息列表最前面，重新打缓存标记后返回新的输入，并把命中的规则 id
   * 记进 `turnFlowGuardRewrites`（守卫当前不读这个集合，见 `flowGuard.ts`）。
   *
   * 上下文里的 `executionMode` 不传，所以守卫按 legacy 模式判定。
   */
  private applyFlowGuard(input: LlmCallInput): LlmCallInput {
    const decision = this.flowGuard?.evaluateLlmCall(input, {
      userText: this.turnUserText,
      invokedSkills: this.turnInvokedSkills,
      appliedRewriteRuleIds: this.turnFlowGuardRewrites,
    });
    if (!decision) return input;
    if (decision.action === "pass") {
      if (decision.matchedRules.length > 0) {
        this.emit({ type: "flow_guard", action: "pass", matchedRules: decision.matchedRules });
      }
      return input;
    }
    if (decision.action === "block") {
      this.emit({
        type: "flow_guard",
        action: "block",
        matchedRules: decision.matchedRules,
        code: decision.code,
        reasons: decision.reasons,
      });
      throw new FlowGuardError(decision.code, decision.reasons, decision.matchedRules);
    }
    for (const ruleId of decision.matchedRules) this.turnFlowGuardRewrites.add(ruleId);
    this.emit({
      type: "flow_guard",
      action: "rewrite",
      matchedRules: decision.matchedRules,
      reasons: decision.reasons,
    });
    return {
      ...input,
      messages: applyCacheMarkers([decision.injectedMessage, ...input.messages]),
    };
  }

  /**
   * 包装本回合的状态访问器：读命中相同内容指纹时返回「未变化」而不重发内容，写与任务操作成功后按范围失效缓存。
   *
   * 指纹基于 `stableStringify`，键序不同的等价查询也算同一次读取；这一层让模型反复读同一份状态时
   * 不会反复把整份内容塞进上下文。
   */
  private stateForTurn(): ProjectStateAccess {
    return {
      ...this.state,
      read: async (kind, query) => {
        const result = await this.state.read(kind, query);
        const fingerprint = fingerprintProjectState(result);
        const key = stableStringify({ kind, query: query ?? {} });
        const previous = this.stateReadCache.get(key);
        if (previous?.fingerprint === fingerprint) {
          // 用一条提示代替整份内容：缓存命中的响应形状与真实结果一致，只是内容换成指引。
          return {
            ok: true,
            cached: true,
            kind,
            query: query ?? {},
            fingerprint,
            message:
              "State unchanged since the previous identical read in this session; use the earlier tool result already in the conversation instead of re-reading the full content.",
          };
        }
        this.stateReadCache.set(key, { fingerprint });
        return result;
      },
      write: async (kind, data, action, options) => {
        const result = await this.state.write(kind, data, action, options);
        // 只有成功写入才失效对应 kind 的读缓存；失败的结果不代表状态变了。
        if (!isToolResultError(result)) this.invalidateStateReadCache(kind);
        return result;
      },
      createTask: async (input) => {
        const result = await this.state.createTask(input);
        // 任务会影响状态读取的可见内容（例如新增了排队中的产物），整片清掉最稳。
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
      cancelTask: async (taskId) => {
        const result = await this.state.cancelTask(taskId);
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
      cancelAllTasks: async () => {
        const result = await this.state.cancelAllTasks();
        if (!isToolResultError(result)) this.stateReadCache.clear();
        return result;
      },
    };
  }
}

/** 只读取宿主写在工具结果里的续跑元数据；不接收模型工具参数里的政策。 */
function approvalContinuationFromResult(content: AgentMessage["content"]):
  | {
      skillNames: string[];
      toolNames?: string[];
      scriptEpisodeId?: string;
      context?: string;
      model?: string;
      effort?: string;
    }
  | undefined {
  try {
    const decoded: unknown = JSON.parse(agentMessageText(content));
    if (!decoded || typeof decoded !== "object") return undefined;
    const value = (decoded as Record<string, unknown>).approvalContinuation;
    if (!value || typeof value !== "object") return undefined;
    const record = value as Record<string, unknown>;
    if (
      !Array.isArray(record.skillNames) ||
      !record.skillNames.every((name) => typeof name === "string")
    )
      return undefined;
    return {
      skillNames: record.skillNames,
      ...(Array.isArray(record.toolNames) &&
      record.toolNames.every((name) => typeof name === "string")
        ? { toolNames: record.toolNames }
        : {}),
      ...(typeof record.scriptEpisodeId === "string"
        ? { scriptEpisodeId: record.scriptEpisodeId }
        : {}),
      ...(typeof record.context === "string" ? { context: record.context } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
      ...(typeof record.effort === "string" ? { effort: record.effort } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 解析用户消息里的技能调用写法 `/<skill-name> <任务文本>`。
 * 技能名限小写字母、数字与连字符；不匹配这种整条消息形态时返回 null（普通对话不触发技能）。
 * `argumentsText` 与 `task` 相同，只是任务为空时为 undefined，便于按「有没有参数」分支。
 */
function parseUserSkillInvocation(
  text: string,
): { name: string; task: string; argumentsText?: string } | null {
  const match = text.trim().match(/^\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1] ?? "";
  const task = (match[2] ?? "").trim();
  return { name, task, argumentsText: task || undefined };
}

/** 工具返回 undefined 时统一记成 null：历史里的 tool 消息要有确定的内容。 */
function normalizeToolResult(result: unknown): unknown {
  return result === undefined ? null : result;
}

/** 技能声明的必需工具，去重后返回。 */
function requiredCompletionTools(options: SkillActivationOptions | undefined): string[] {
  return [...new Set(options?.requiredTools ?? [])];
}

/** 状态内容的指纹：`stableStringify` 后过一遍 32 位哈希，缓存里只存这个短串。 */
function fingerprintProjectState(value: unknown): string {
  return String(hashString(stableStringify(value)));
}

/** 乘 33 加异或的字符串哈希（初值 5381），返回无符号 32 位整数；只用于比较内容是否变化，不做加密。 */
function hashString(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return hash >>> 0;
}

/**
 * 从工具结果里取 `pendingUserQuestion`（`request_user_feedback` 一类工具的约定字段）。
 * 形状不全（问题为空、选项不是 `{ label, value }`）时返回 null，非法选项被过滤掉而不是整条丢弃。
 * `id` 用触发它的工具调用 id，便于前端去重。
 */
function pendingQuestionFromResult(result: unknown, callId: string): UserQuestion | null {
  const parsed = parsePendingQuestion(result);
  return parsed ? { id: callId, ...parsed } : null;
}

/** `pendingUserQuestion` 的解析结果；`id` 由调用方按工具调用 id 补齐。 */
interface ParsedPendingQuestion {
  question: string;
  choices: UserQuestion["choices"];
}

/** 解析工具结果里的待答问题，只做形状校验，不生成 `id`（可见历史与自动模式改写共用）。 */
function parsePendingQuestion(result: unknown): ParsedPendingQuestion | null {
  const parsed = typeof result === "string" ? safeJson(result) : result;
  if (!parsed || typeof parsed !== "object") return null;
  const question = (parsed as { pendingUserQuestion?: unknown }).pendingUserQuestion;
  if (!question || typeof question !== "object") return null;
  const rawChoices = (question as { choices?: unknown }).choices;
  const choices = Array.isArray(rawChoices)
    ? rawChoices
        .filter(
          (choice): choice is { label: string; value: string } =>
            !!choice &&
            typeof choice === "object" &&
            typeof (choice as { label?: unknown }).label === "string" &&
            typeof (choice as { value?: unknown }).value === "string",
        )
        .map((choice) => ({ label: choice.label, value: choice.value }))
    : [];
  const text = (question as { question?: unknown }).question;
  if (typeof text !== "string" || !text.trim()) return null;
  return { question: text, choices };
}

/**
 * 自动生产模式：把 `pendingUserQuestion` 工具结果改写成一条普通工具结果。
 *
 * 改写后的结果不含 `pendingUserQuestion`，主循环据此继续工具循环而不是发 `user_question`
 * 事件、把回合停成 `waiting_input`；指令要求模型按推荐项（`choices` 第一项）或最合理默认值
 * 继续，并在确实缺少必要输入时用最终回复说明阻塞，而不是再提问。返回 null 表示这不是
 * 待答问题（调用方原样使用执行结果）；非自动模式不会调用本函数。
 */
function automationFeedbackResult(result: unknown): Record<string, unknown> | null {
  const question = parsePendingQuestion(result);
  if (!question) return null;
  const recommended = question.choices[0];
  return {
    automationMode: "auto",
    instruction:
      "自动生产已开启：不要向用户提问，也不要停下等待人工确认。请按推荐选项（choices 第一项）" +
      "或你认为最合理的默认值继续执行，并在最终汇报里列出这次自动决定。" +
      "若确实缺少必要输入且没有安全默认值，请在最终回复里说明阻塞原因，不要再调用 request_user_feedback。" +
      " AUTOMATION MODE IS ON: do not ask the user or wait for confirmation; continue with the" +
      " recommended (first) choice or the most reasonable default.",
    originalQuestion: question.question,
    recommendedChoice: recommended ?? null,
  };
}

/**
 * 从工具结果里取 `approval` 审批请求，且要求状态是 `requested`。
 * 六个必填标识字段（requestId、projectId、sessionId、turnId、toolCallId、toolName）缺一个就返回 null，
 * 因为后续的归属校验依赖它们。
 */
function pendingApprovalFromResult(result: unknown): ApprovalSessionEvent | null {
  const parsed = typeof result === "string" ? safeJson(result) : result;
  if (!parsed || typeof parsed !== "object") return null;
  const approval = (parsed as { approval?: unknown }).approval;
  if (!approval || typeof approval !== "object") return null;
  const candidate = approval as Partial<ApprovalSessionEvent>;
  if (
    typeof candidate.requestId !== "string" ||
    candidate.status !== "requested" ||
    typeof candidate.projectId !== "string" ||
    typeof candidate.sessionId !== "string" ||
    typeof candidate.turnId !== "string" ||
    typeof candidate.toolCallId !== "string" ||
    typeof candidate.toolName !== "string"
  ) {
    return null;
  }
  return candidate as ApprovalSessionEvent;
}

/** JSON 解析失败返回 null（调用方按「形状不对」处理，不区分是解析错还是字段缺）。 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 宿主信号已中止时抛出 `AbortError`，让回合按取消路径回滚，而不是继续跑一轮。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("The agent turn was aborted", "AbortError");
  }
}

/** 连续多少个无产出的工具轮后停止。 */
const MAX_NO_PROGRESS_ROUNDS = 3;

/** 回合首条用户消息：带 `turnId`，且不是引导、不是运行时注入（D-1007）。 */
function isTurnHead(turnId?: string): (message: AgentMessage) => boolean {
  return (message) =>
    message.role === "user" &&
    !!message.turnId &&
    !message.steerId &&
    !message.systemInjected &&
    (turnId === undefined || message.turnId === turnId);
}

/** 停滞催促后的默认暂停时长（ms）：给弱模型/远端模型一个换思路的呼吸窗口。 */
const DEFAULT_STALL_PAUSE_MS = 5_000;

/** 可中断的暂停；停滞重试期间用户取消要能及时退出。 */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal?.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", finish);
  });
}

/** 只读取、不产生产出的核心工具；其成功调用不算「进展」。 */
const READ_ONLY_TOOLS = new Set([
  "read_project_state",
  "search_creative_memory",
  "search_agent_archive",
  "read_agent_archive_chunk",
]);

/** 写入项目状态的核心工具；本回合其中任何一个成功过，空闲超时就不再自动重试。 */
const STATE_WRITE_TOOLS = ["write_project_state", "write_storyboard_rows"];

/** 流式请求多久没有新输出即判卡住，单位 ms；`llmIdleTimeoutMs` 的默认值。 */
const DEFAULT_LLM_IDLE_TIMEOUT_MS = 30_000;

/**
 * 给一次调用建超时控制：返回派生信号、超时 promise 与 `kick()` / `dispose()`。
 *
 * `ms` 是无论有没有活动都生效的硬上限，只为兜住病态调用（一条流永远在吐增量，或
 * 非流式 provider 卡死）。正常情况下真正触发的是空闲窗口：每收到一个流式增量就调一次 `kick()`，
 * 只要新输出间隔不超过 `idleTimeoutMs`，能触发的只有硬上限。从不用流式（不调 `kick()`）的调用方
 * 就只依赖硬上限，行为与固定超时一致。
 *
 * 空闲中止抛 `LlmExecutionError("timeout")`；硬上限仍是普通 `Error`（病态调用，不值得重试）。
 *
 * 上游信号已中止时立刻按上游原因中止；否则挂上监听，上游中止即同步中止。`dispose()` 必须调用，
 * 否则定时器与监听会一直挂着。
 */
function createTurnTimeout(
  ms: number,
  upstream?: AbortSignal,
  idleTimeoutMs = DEFAULT_LLM_IDLE_TIMEOUT_MS,
) {
  const controller = new AbortController();

  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  let settled = false;
  let rejectFn: ((reason?: unknown) => void) | null = null;

  const abort = (reason?: unknown) => {
    if (settled) return;
    settled = true;
    if (hardTimer) clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);
    controller.abort(reason);
    rejectFn?.(
      reason instanceof Error
        ? reason
        : new DOMException("The agent turn was aborted", "AbortError"),
    );
  };

  const promise = new Promise<never>((_, reject) => {
    rejectFn = reject;
  });

  if (upstream?.aborted) {
    abort(upstream.reason);
  } else {
    onAbort = () => abort(upstream?.reason);
    upstream?.addEventListener("abort", onAbort, { once: true });
    hardTimer = setTimeout(() => {
      abort(new Error(`LLM request timed out after ${ms}ms`));
    }, ms);
  }

  return {
    signal: controller.signal,
    promise,
    kick() {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // 带 `timeout` 码，让会话按 `retryDecision("timeout")` 在原步骤重试，而不是解析 message。
        abort(
          new LlmExecutionError(
            "timeout",
            `LLM stream idle for ${idleTimeoutMs}ms with no output activity`,
          ),
        );
      }, idleTimeoutMs);
    },
    stopIdle() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
    },
    dispose() {
      if (hardTimer) clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (onAbort) upstream?.removeEventListener("abort", onAbort);
    },
  };
}
