/**
 * 会话 transcript（UI 历史快照）的数据模型与纯函数变换：轮次状态机、消息/part 结构、事件折叠与落库前的裁剪。
 *
 * 数据通道：session 事件 → {@link applyAgentTranscriptEvent} → 快照 → `agentSessions.transcript` 列
 * → GET 历史接口 → 前端 `toUIMessages`。
 * 边界：这里是纯函数，不碰数据库、不发流；持久化节奏（节流/立即刷盘）由 {@link createAgentTranscriptPersistence} 决定。
 * 不变量：
 *   1. `roundHasAssistantDelta` 是内存里的轮内标志，落库时必须剥掉，重读时一律重置为 false；
 *   2. `revision` 每次内容变化自增，前端据此判断历史快照是否比本地流更新；
 *   3. 落库内容必须能 JSON 序列化，靠 {@link sanitizeJson} 保证。
 */

import { type AgentApprovalUiData, normalizeAgentApprovalUiData } from "@/lib/agentUiMessage";
import type { SessionEvent, UserQuestion } from "@muvka/agent";

/** 轮次状态；`running` 与 `waiting_input` 都是未终结态，后四种是终态。 */
export type AgentTranscriptTurnState =
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** 一轮对话的元数据。 */
export interface AgentTranscriptTurn {
  id: string;
  state: AgentTranscriptTurnState;
  /** 轮次开始时间，epoch 毫秒。 */
  startedAt: number;
  /** 终态写入的时间，epoch 毫秒；未终结时缺失。 */
  finishedAt?: number;
  /** 面向用户的错误文本，仅失败/中断轮次会有。 */
  error?: string;
  /**
   * 由 `normalizeSdkErrorCode` 归一化的稳定错误码：
   * cancelled/timeout/unknown_tool/provider_error/unknown；只出现在失败、中断、取消的轮次上。
   */
  errorCode?: string;
}

/** 用户消息附件；`url` 是 data ref 或外链，落库前由路由转换成 data ref。 */
export interface AgentTranscriptAttachment {
  name?: string;
  contentType?: string;
  url: string;
}

/** 助手消息的 part；顺序即 UI 渲染顺序。 */
export type AgentTranscriptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; reasoning: string }
  | { type: "approval"; approval: AgentApprovalUiData }
  | {
      type: "tool-invocation";
      toolInvocation: {
        toolCallId: string;
        toolName: string;
        /** 工具参数，已做 JSON 安全化。 */
        args: unknown;
        /** `call` = 只有调用，`result` = 结果已到。 */
        state: "call" | "result";
        result?: unknown;
      };
    };

/** 一轮的 token/成本汇总，作为助手消息的 annotation 落库。 */
export interface AgentTranscriptUsage {
  type: "usage";
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 显示口径总量：prompt + completion + cacheWrite。 */
  totalTokens: number;
  cacheHit: boolean;
  /** 估算成本，美元；模型没有价目表时为 null。 */
  costUsd: number | null;
  /** 生命周期耗时，单位毫秒；上游没观测到就整体缺失。 */
  performance?: {
    stepDurationMs: number;
    toolDurationMs: number;
    /** null = 本轮没观测到首个输出。 */
    timeToFirstOutputMs: number | null;
  };
}

/**
 * 用户消息的来源标记：`steer` 是回合内注入的引导，`not_sent` 是停止后没送达 Agent 的排队原话。
 * 没有标记的用户消息是回合首条（D-1005、D-1007）。
 */
export type AgentTranscriptMessageOrigin = "steer" | "not_sent";

/** 一条 UI 消息；`content` 与 `parts` 并存，助手消息的正文由 text part 拼成。 */
export interface AgentTranscriptMessage {
  id: string;
  role: "user" | "assistant";
  /** 只用户消息有；非法值在归一化时丢弃。 */
  origin?: AgentTranscriptMessageOrigin;
  content: string;
  parts?: AgentTranscriptPart[];
  experimental_attachments?: AgentTranscriptAttachment[];
  annotations?: AgentTranscriptUsage[];
}

/** 落库的会话快照；`version` 固定 1，改动结构需先改版本号。 */
export interface AgentTranscriptSnapshot {
  version: 1;
  messages: AgentTranscriptMessage[];
  /** 等待用户回答的提问；null = 没有待答问题。 */
  pendingUserQuestion: UserQuestion | null;
  /** null = 还没有轮次记录。 */
  turn: AgentTranscriptTurn | null;
  /** 内容版本号，每次变更自增，供前端比较历史与本地流。 */
  revision: number;
  /** 轮内是否已收到助手增量；不落库，重读后恒为 false。 */
  roundHasAssistantDelta: boolean;
}

/**
 * 宽容解析任意来源的 transcript（数据库字符串、旧对象、更旧的 messages 数组），
 * 非法消息与 part 被丢弃而不是让整个历史失败。
 * `roundHasAssistantDelta` 一律重置为 false——它只在内存里有意义。
 */
export function normalizeAgentTranscript(value: unknown): AgentTranscriptSnapshot {
  const parsed = typeof value === "string" ? safeParse(value) : value;
  const record = isRecord(parsed) ? parsed : {};
  const messages = Array.isArray(record.messages)
    ? record.messages
        .map(normalizeMessage)
        .filter((message): message is AgentTranscriptMessage => message !== null)
    : Array.isArray(parsed)
      ? parsed
          .map(normalizeMessage)
          .filter((message): message is AgentTranscriptMessage => message !== null)
      : [];
  return {
    version: 1,
    messages,
    pendingUserQuestion: normalizeQuestion(record.pendingUserQuestion),
    turn: normalizeTurn(record.turn),
    revision: finiteNumber(record.revision) ?? 0,
    roundHasAssistantDelta: false,
  };
}

/**
 * 开一轮：追加用户消息（id 为 `${turnId}-user`，重名时加序号）、清掉待答问题、
 * 把轮次置为 `running`、`revision` 自增并复位轮内增量标志。
 * 只返回新快照，不改传入对象。
 */
export function beginAgentTranscriptTurn(
  snapshot: AgentTranscriptSnapshot,
  input: {
    turnId: string;
    content: string;
    startedAt: number;
    experimental_attachments?: AgentTranscriptAttachment[];
  },
): AgentTranscriptSnapshot {
  const next = cloneSnapshot(snapshot);
  const ids = new Set(next.messages.map((message) => message.id));
  next.messages.push({
    id: uniqueId(`${input.turnId}-user`, ids),
    role: "user",
    content: input.content,
    ...(input.experimental_attachments?.length
      ? { experimental_attachments: cloneJson(input.experimental_attachments) }
      : {}),
  });
  next.pendingUserQuestion = null;
  next.turn = { id: input.turnId, state: "running", startedAt: input.startedAt };
  next.revision++;
  next.roundHasAssistantDelta = false;
  return next;
}

/** 在副本上折叠一条事件（纯函数版，供需要保留原快照的调用方使用）。 */
export function projectAgentTranscriptEvent(
  snapshot: AgentTranscriptSnapshot,
  event: SessionEvent,
  options: { displayToolResult?: unknown; usage?: AgentTranscriptUsage } = {},
): AgentTranscriptSnapshot {
  return applyAgentTranscriptEvent(cloneSnapshot(snapshot), event, options);
}

/**
 * 把一条 session 事件折叠进快照，**就地修改**传入对象并返回它（节流持久化路径会连续调用，
 * 避免每步复制整个历史）。任何实际变更都会让 `revision` 自增；未知事件原样返回。
 *
 * 关键规则：
 *   - `assistant_delta` 与 `assistant_text` 互斥，本轮已有增量就不再追加最终文本（与流写出逻辑同一口径）；
 *   - `tool_call` 会结束当前文本段（`roundHasAssistantDelta` 复位），所以在 piece 顺序上工具调用不会被后面的增量吞掉；
 *   - `approval`（status 为 requested）与 `user_question` 都会把轮次推进到 `waiting_input`；
 *   - `usage` 只在调用方显式传入 `options.usage` 时记录，记的是轮末汇总而不是单次事件的原始值；
 *   - `tool_result` 优先取 `displayToolResult`（裁剪后的展示版本），没有才用原始结果。
 */
export function applyAgentTranscriptEvent(
  snapshot: AgentTranscriptSnapshot,
  event: SessionEvent,
  options: { displayToolResult?: unknown; usage?: AgentTranscriptUsage } = {},
): AgentTranscriptSnapshot {
  const next = snapshot;
  switch (event.type) {
    case "turn_started":
      next.roundHasAssistantDelta = false;
      break;
    case "assistant_delta":
      appendText(next, event.text);
      next.roundHasAssistantDelta = true;
      break;
    case "assistant_text":
      if (!next.roundHasAssistantDelta) appendText(next, event.text);
      break;
    case "reasoning_delta":
      appendReasoning(next, event.text);
      break;
    case "tool_call":
      assistantMessage(next).parts?.push({
        type: "tool-invocation",
        toolInvocation: {
          toolCallId: event.call.id,
          toolName: event.call.name,
          args: jsonSafe(event.call.arguments),
          state: "call",
        },
      });
      next.roundHasAssistantDelta = false;
      break;
    case "steer_injected": {
      // 引导是用户在回合中途说的话：落成一条独立用户消息，之后的助手文本另起一条。
      const ids = new Set(next.messages.map((message) => message.id));
      for (const item of event.items) {
        const id = uniqueId(`${next.turn?.id ?? "turn"}-user`, ids);
        ids.add(id);
        next.messages.push({ id, role: "user", origin: "steer", content: item.text });
      }
      next.roundHasAssistantDelta = false;
      break;
    }
    case "tool_result":
      attachToolResult(
        next,
        event.callId,
        jsonSafe(
          Object.hasOwn(options, "displayToolResult") ? options.displayToolResult : event.result,
        ),
      );
      break;
    case "approval":
      assistantMessage(next).parts?.push({
        type: "approval",
        approval: { type: "approval", ...event.approval },
      });
      if (next.turn && event.approval.status === "requested") next.turn.state = "waiting_input";
      break;
    case "user_question":
      next.pendingUserQuestion = cloneJson(event.question);
      if (next.turn) next.turn.state = "waiting_input";
      break;
    case "usage":
      if (options.usage) {
        const message = assistantMessage(next);
        message.annotations = [...(message.annotations ?? []), cloneJson(options.usage)];
      }
      break;
    default:
      return next;
  }
  next.revision++;
  return next;
}

/**
 * 把轮次收成终态。没有轮次记录时原样返回（例如只有历史消息、没有进行中的轮次）。
 * `error`/`errorCode` 只在有值时写入，`revision` 自增并复位轮内增量标志。
 */
export function finishAgentTranscriptTurn(
  snapshot: AgentTranscriptSnapshot,
  outcome: {
    state: Exclude<AgentTranscriptTurnState, "running" | "waiting_input">;
    finishedAt: number;
    error?: string;
    errorCode?: string;
  },
): AgentTranscriptSnapshot {
  const next = cloneSnapshot(snapshot);
  if (!next.turn) return next;
  next.turn = {
    ...next.turn,
    state: outcome.state,
    finishedAt: outcome.finishedAt,
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
  };
  next.revision++;
  next.roundHasAssistantDelta = false;
  return next;
}

/**
 * 停止后把没送达的排队原话追加成用户消息（`origin: "not_sent"`），只写 transcript、不进 provider 历史：
 * Agent 没收到的话不能被下一轮当成待办指令执行（D-1005）。只返回新快照，不改传入对象。
 */
export function appendAgentTranscriptNotSent(
  snapshot: AgentTranscriptSnapshot,
  input: { turnId: string; items: ReadonlyArray<{ id: string; text: string }> },
): AgentTranscriptSnapshot {
  const next = cloneSnapshot(snapshot);
  const ids = new Set(next.messages.map((message) => message.id));
  for (const item of input.items) {
    const id = uniqueId(`${input.turnId}-user`, ids);
    ids.add(id);
    next.messages.push({ id, role: "user", origin: "not_sent", content: item.text });
  }
  next.revision++;
  return next;
}

/**
 * 删掉 `index` 起的全部消息，并清掉待答问题与轮次记录（编辑重发的截断，D-1008）。
 * 只返回新快照，不改传入对象。
 */
export function truncateAgentTranscriptAt(
  snapshot: AgentTranscriptSnapshot,
  index: number,
): AgentTranscriptSnapshot {
  const next = cloneSnapshot(snapshot);
  next.messages = next.messages.slice(0, Math.max(0, index));
  next.pendingUserQuestion = null;
  next.turn = null;
  next.revision++;
  next.roundHasAssistantDelta = false;
  return next;
}

/**
 * 从消息 id 反解所属轮次：本模块生成的 id 形如 `${turnId}-(user|assistant)`，重名时带 `-数字`。
 * `history-N` 之类不符合格式的旧 id 返回 null——没有锚点（D-1007）。
 */
export function transcriptMessageTurnId(
  message: Pick<AgentTranscriptMessage, "id">,
): string | null {
  const match = /^(.+)-(?:user|assistant)(?:-\d+)?$/.exec(message.id);
  return match?.[1] ?? null;
}

/** 落库形态：剥掉内存专用的 `roundHasAssistantDelta`，并做 JSON 安全化。 */
export function persistedAgentTranscript(snapshot: AgentTranscriptSnapshot) {
  const { roundHasAssistantDelta: _, ...persisted } = cloneSnapshot(snapshot);
  return persisted;
}

/**
 * 取当前助手消息：最后一条是助手消息就复用，否则新建一条（id 由轮次 id 派生）。
 * 事件折叠依赖「连续事件都写同一条消息」，所以新消息只在这里产生。
 */
function assistantMessage(snapshot: AgentTranscriptSnapshot): AgentTranscriptMessage {
  const tail = snapshot.messages.at(-1);
  if (tail?.role === "assistant") {
    tail.parts ??= [];
    return tail;
  }
  const ids = new Set(snapshot.messages.map((message) => message.id));
  const message: AgentTranscriptMessage = {
    id: uniqueId(`${snapshot.turn?.id ?? "turn"}-assistant`, ids),
    role: "assistant",
    content: "",
    parts: [],
  };
  snapshot.messages.push(message);
  return message;
}

/** 追加助手文本：尾部已是 text part 就续写（保持一个连续文本段），否则新开一段；同时同步 `content`。 */
function appendText(snapshot: AgentTranscriptSnapshot, text: string) {
  const message = assistantMessage(snapshot);
  const tail = message.parts?.at(-1);
  if (tail?.type === "text") tail.text += text;
  else message.parts?.push({ type: "text", text });
  message.content += text;
}

/** 追加推理文本；与 {@link appendText} 同构，但不写 `content`（推理不进正文）。 */
function appendReasoning(snapshot: AgentTranscriptSnapshot, text: string) {
  const message = assistantMessage(snapshot);
  const tail = message.parts?.at(-1);
  if (tail?.type === "reasoning") tail.reasoning += text;
  else message.parts?.push({ type: "reasoning", reasoning: text });
}

/**
 * 把结果挂到对应的工具调用 part 上。从后往前找（工具结果紧跟调用，反向查找更快），
 * 找不到对应调用就丢弃结果——宁可少显示，也不新建一个没有调用的 part。
 */
function attachToolResult(snapshot: AgentTranscriptSnapshot, callId: string, result: unknown) {
  const parts = assistantMessage(snapshot).parts ?? [];
  const part = [...parts]
    .reverse()
    .find(
      (candidate) =>
        candidate.type === "tool-invocation" && candidate.toolInvocation.toolCallId === callId,
    );
  if (part?.type !== "tool-invocation") return;
  part.toolInvocation = { ...part.toolInvocation, state: "result", result };
}

/**
 * 归一化一条消息：id/role/content 缺一不可，缺了整条丢弃。
 * 助手消息若有 text part，`content` 以 part 拼出的文本为准，避免两个来源不一致。
 */
function normalizeMessage(value: unknown): AgentTranscriptMessage | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  if (value.role !== "user" && value.role !== "assistant") return null;
  if (typeof value.content !== "string") return null;
  const parts = Array.isArray(value.parts)
    ? value.parts.map(normalizePart).filter((part): part is AgentTranscriptPart => part !== null)
    : [];
  const attachments = Array.isArray(value.experimental_attachments)
    ? value.experimental_attachments
        .filter(
          (item): item is Record<string, unknown> => isRecord(item) && typeof item.url === "string",
        )
        .map((item) => ({
          ...(typeof item.name === "string" ? { name: item.name } : {}),
          ...(typeof item.contentType === "string" ? { contentType: item.contentType } : {}),
          url: item.url as string,
        }))
    : [];
  const annotations = Array.isArray(value.annotations)
    ? value.annotations
        .map(normalizeUsage)
        .filter((usage): usage is AgentTranscriptUsage => usage !== null)
    : [];
  const origin =
    value.role === "user" && (value.origin === "steer" || value.origin === "not_sent")
      ? value.origin
      : undefined;
  return {
    id: value.id,
    role: value.role,
    ...(origin ? { origin } : {}),
    content:
      value.role === "assistant" && parts.some((part) => part.type === "text")
        ? parts
            .filter(
              (part): part is Extract<AgentTranscriptPart, { type: "text" }> =>
                part.type === "text",
            )
            .map((part) => part.text)
            .join("")
        : value.content,
    ...(parts.length ? { parts } : {}),
    ...(attachments.length ? { experimental_attachments: attachments } : {}),
    ...(annotations.length ? { annotations } : {}),
  };
}

/** 归一化单个 part：字段类型不对返回 null（由调用方过滤掉）；approval 交给共享的 UI 归一化函数。 */
function normalizePart(value: unknown): AgentTranscriptPart | null {
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") {
    return { type: "text", text: value.text };
  }
  if (value.type === "reasoning" && typeof value.reasoning === "string") {
    return { type: "reasoning", reasoning: value.reasoning };
  }
  if (value.type === "approval") {
    const approval = normalizeAgentApprovalUiData(value.approval);
    return approval ? { type: "approval", approval } : null;
  }
  if (value.type !== "tool-invocation" || !isRecord(value.toolInvocation)) return null;
  const invocation = value.toolInvocation;
  if (
    typeof invocation.toolCallId !== "string" ||
    typeof invocation.toolName !== "string" ||
    (invocation.state !== "call" && invocation.state !== "result")
  ) {
    return null;
  }
  return {
    type: "tool-invocation",
    toolInvocation: {
      toolCallId: invocation.toolCallId,
      toolName: invocation.toolName,
      args: jsonSafe(invocation.args),
      state: invocation.state,
      ...(invocation.state === "result" && Object.hasOwn(invocation, "result")
        ? { result: jsonSafe(invocation.result) }
        : {}),
    },
  };
}

/** 归一化轮次：状态必须是六个已知值之一、`startedAt` 必须是有限数，否则整个轮次作废返回 null。 */
function normalizeTurn(value: unknown): AgentTranscriptTurn | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const states: AgentTranscriptTurnState[] = [
    "running",
    "waiting_input",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ];
  if (!states.includes(value.state as AgentTranscriptTurnState)) return null;
  const startedAt = finiteNumber(value.startedAt);
  if (startedAt === null) return null;
  const finishedAt = finiteNumber(value.finishedAt);
  return {
    id: value.id,
    state: value.state as AgentTranscriptTurnState,
    startedAt,
    ...(finishedAt !== null ? { finishedAt } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.errorCode === "string" ? { errorCode: value.errorCode } : {}),
  };
}

/** 归一化待答问题：id 与 question 必填，选项里 label/value 不全的项被丢掉。 */
function normalizeQuestion(value: unknown): UserQuestion | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.question !== "string") {
    return null;
  }
  return {
    id: value.id,
    question: value.question,
    choices: Array.isArray(value.choices)
      ? value.choices
          .filter(
            (choice): choice is Record<string, unknown> =>
              isRecord(choice) &&
              typeof choice.label === "string" &&
              typeof choice.value === "string",
          )
          .map((choice) => ({
            label: choice.label as string,
            value: choice.value as string,
          }))
      : [],
  };
}

/**
 * 归一化 usage 注解：token 计数字段必须都是有限数、`cacheHit` 必须是布尔，否则整条丢弃。
 * `costUsd` 允许 null（模型没有价目表），不允许 NaN/Infinity。
 */
function normalizeUsage(value: unknown): AgentTranscriptUsage | null {
  if (!isRecord(value) || value.type !== "usage") return null;
  const keys = [
    "promptTokens",
    "completionTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
  ] as const;
  if (keys.some((key) => finiteNumber(value[key]) === null)) return null;
  if (typeof value.cacheHit !== "boolean") return null;
  if (value.costUsd !== null && finiteNumber(value.costUsd) === null) return null;
  const performance = normalizePerformance(value.performance);
  return {
    type: "usage",
    promptTokens: value.promptTokens as number,
    completionTokens: value.completionTokens as number,
    cacheReadTokens: value.cacheReadTokens as number,
    cacheWriteTokens: value.cacheWriteTokens as number,
    totalTokens: value.totalTokens as number,
    cacheHit: value.cacheHit,
    costUsd: value.costUsd as number | null,
    ...(performance ? { performance } : {}),
  };
}

/** 归一化耗时子对象：三个字段都没观测到就整体返回 null（表示「上游没给」而不是「耗时为零」）。 */
function normalizePerformance(value: unknown): AgentTranscriptUsage["performance"] | null {
  if (!isRecord(value)) return null;
  const step = finiteNumber(value.stepDurationMs);
  const tool = finiteNumber(value.toolDurationMs);
  const ttfo = finiteNumber(value.timeToFirstOutputMs);
  if (step === null && tool === null && ttfo === null) return null;
  return {
    stepDurationMs: step ?? 0,
    toolDurationMs: tool ?? 0,
    timeToFirstOutputMs: ttfo,
  };
}

/**
 * 深拷贝快照：走一遍「剥掉内存标志 → JSON 安全化 → 重新归一化」，
 * 顺带保证副本里的字段形状与从库读回来的完全一致。`roundHasAssistantDelta` 只透传标志本身。
 */
function cloneSnapshot(snapshot: AgentTranscriptSnapshot): AgentTranscriptSnapshot {
  return {
    ...normalizeAgentTranscript(persistedAgentTranscriptUnsafe(snapshot)),
    roundHasAssistantDelta: snapshot.roundHasAssistantDelta,
  };
}

/** 深拷贝用：剥掉内存标志后的普通对象副本，不做归一化（调用方随后自行归一化）。 */
function persistedAgentTranscriptUnsafe(snapshot: AgentTranscriptSnapshot) {
  const { roundHasAssistantDelta: _, ...rest } = snapshot;
  return cloneJson(rest);
}

/** 把任意值转成可落库的 JSON 值；转换不出来的（函数、循环引用等）按 null 计。 */
function jsonSafe(value: unknown): unknown {
  return sanitizeJson(value, new WeakSet()) ?? null;
}

/**
 * 递归 JSON 安全化：
 *   - 非有限数（NaN/Infinity）→ null；
 *   - undefined / function / symbol / bigint → 从对象里删掉、在数组里变 null；
 *   - 循环引用 → 视为不存在；
 *   - 跳过 `__proto__`/`constructor`/`prototype` 键，防止落库内容回头污染原型。
 * 第二个参数是当前递归路径上的祖先集合，用来发现环（同一对象出现在兄弟位置不算环）。
 */
function sanitizeJson(value: unknown, ancestors: WeakSet<object>): unknown | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  ) {
    return undefined;
  }
  if (typeof value !== "object" || ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJson(item, ancestors) ?? null);
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const child = sanitizeJson((value as Record<string, unknown>)[key], ancestors);
      if (child !== undefined) result[key] = child;
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/** 深拷贝（经过 JSON 安全化），用于把外部输入垫进快照，避免与调用方共享引用。 */
function cloneJson<T>(value: T): T {
  return jsonSafe(value) as T;
}

/** 生成不重名的 id：被占用时依次加 `-2`、`-3` 后缀（重放旧 transcript 时会出现重名）。 */
function uniqueId(base: string, used: Set<string>) {
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

/** 解析 JSON 字符串；坏数据返回 null，由 {@link normalizeAgentTranscript} 当成空快照处理。 */
function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** 只有有限数才算有效数值；NaN/Infinity 一律当缺失。 */
function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 非数组的普通对象（排除 null 与数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
