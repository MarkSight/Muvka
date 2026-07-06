import { type AgentApprovalUiData, normalizeAgentApprovalUiData } from "@/lib/agentUiMessage";
import type { SessionEvent, UserQuestion } from "@markartland/agent";

export type AgentTranscriptTurnState =
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface AgentTranscriptTurn {
  id: string;
  state: AgentTranscriptTurnState;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  /** Stable error code from `normalizeSdkErrorCode` — cancelled/timeout/unknown_tool/provider_error/unknown. Present only on failed/interrupted/cancelled turns. */
  errorCode?: string;
}

export interface AgentTranscriptAttachment {
  name?: string;
  contentType?: string;
  url: string;
}

export type AgentTranscriptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; reasoning: string }
  | { type: "approval"; approval: AgentApprovalUiData }
  | {
      type: "tool-invocation";
      toolInvocation: {
        toolCallId: string;
        toolName: string;
        args: unknown;
        state: "call" | "result";
        result?: unknown;
      };
    };

export interface AgentTranscriptUsage {
  type: "usage";
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHit: boolean;
  costUsd: number | null;
  performance?: {
    stepDurationMs: number;
    toolDurationMs: number;
    timeToFirstOutputMs: number | null;
  };
}

export interface AgentTranscriptMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts?: AgentTranscriptPart[];
  experimental_attachments?: AgentTranscriptAttachment[];
  annotations?: AgentTranscriptUsage[];
}

export interface AgentTranscriptSnapshot {
  version: 1;
  messages: AgentTranscriptMessage[];
  pendingUserQuestion: UserQuestion | null;
  turn: AgentTranscriptTurn | null;
  revision: number;
  roundHasAssistantDelta: boolean;
}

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

export function projectAgentTranscriptEvent(
  snapshot: AgentTranscriptSnapshot,
  event: SessionEvent,
  options: { displayToolResult?: unknown; usage?: AgentTranscriptUsage } = {},
): AgentTranscriptSnapshot {
  return applyAgentTranscriptEvent(cloneSnapshot(snapshot), event, options);
}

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

export function persistedAgentTranscript(snapshot: AgentTranscriptSnapshot) {
  const { roundHasAssistantDelta: _, ...persisted } = cloneSnapshot(snapshot);
  return persisted;
}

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

function appendText(snapshot: AgentTranscriptSnapshot, text: string) {
  const message = assistantMessage(snapshot);
  const tail = message.parts?.at(-1);
  if (tail?.type === "text") tail.text += text;
  else message.parts?.push({ type: "text", text });
  message.content += text;
}

function appendReasoning(snapshot: AgentTranscriptSnapshot, text: string) {
  const message = assistantMessage(snapshot);
  const tail = message.parts?.at(-1);
  if (tail?.type === "reasoning") tail.reasoning += text;
  else message.parts?.push({ type: "reasoning", reasoning: text });
}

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
  return {
    id: value.id,
    role: value.role,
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

function cloneSnapshot(snapshot: AgentTranscriptSnapshot): AgentTranscriptSnapshot {
  return {
    ...normalizeAgentTranscript(persistedAgentTranscriptUnsafe(snapshot)),
    roundHasAssistantDelta: snapshot.roundHasAssistantDelta,
  };
}

function persistedAgentTranscriptUnsafe(snapshot: AgentTranscriptSnapshot) {
  const { roundHasAssistantDelta: _, ...rest } = snapshot;
  return cloneJson(rest);
}

function jsonSafe(value: unknown): unknown {
  return sanitizeJson(value, new WeakSet()) ?? null;
}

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

function cloneJson<T>(value: T): T {
  return jsonSafe(value) as T;
}

function uniqueId(base: string, used: Set<string>) {
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
