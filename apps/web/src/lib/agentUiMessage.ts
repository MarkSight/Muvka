/**
 * Agent 审批（approval）在 UI 消息流里的数据块契约：类型常量、状态集合与两侧共用的归一化函数。
 *
 * 数据通道：服务端 `agentStreamWriter` 把待批事件包成 `data-approval` 数据块写进 UI 消息流 →
 * 前端 `AgentConversation` 按同一类型读出并渲染；持久化转写回读时经 `agentTranscript` 归一化。
 * 边界：不含审批决策——批准/拒绝的落库与工具执行在 `lib/server/approvalHost.ts`；
 * 本模块只定义形状与校验，不发请求、不碰 DOM。
 * 不变量：
 *   1. 归一化函数遇到字段缺失、类型不符或未知状态一律返回 null，不猜、不补默认值；
 *      被丢弃的审批块在消息里直接消失，是否提示由调用方决定。
 *   2. 状态只能来自 `AGENT_APPROVAL_STATUSES`，新增状态要同时确认两侧渲染分支。
 * 同构：与 `agentTranscript` 共用同一份状态集合，改动时同步。
 */

/** UI 消息流里审批数据块的 `type` 字面量；写入方与读取方必须用同一个值。 */
export const AGENT_APPROVAL_DATA_PART_TYPE = "data-approval" as const;

/**
 * 审批状态全集：`requested` 待批，`approved`/`denied` 已决策，`expired` 超时未批，
 * `invalidated` 因上游变更作废。
 */
export const AGENT_APPROVAL_STATUSES = [
  "requested",
  "approved",
  "denied",
  "expired",
  "invalidated",
] as const;

/** 审批状态（字面量联合）；未知字符串在归一化处判为非法。 */
export type AgentApprovalStatus = (typeof AGENT_APPROVAL_STATUSES)[number];

/** 一条审批的全部可展示字段，服务端与前端共用。 */
export interface AgentApprovalUiData {
  type: "approval";
  /** 审批请求 id；批准/拒绝时回传，服务端按它定位待批行。 */
  requestId: string;
  status: AgentApprovalStatus;
  /** 触发审批的工具调用 id，用于和同一消息里的工具调用段对应。 */
  toolCallId: string;
  toolName: string;
  /** 以下三个上下文与 `expiresAt`、`reason` 缺省表示事件里没带，不是空串或 0。 */
  projectId?: string;
  sessionId?: string;
  turnId?: string;
  /** 待批截止时间，epoch ms；只在 `requested` 时参与倒计时。 */
  expiresAt?: number;
  /** 拒绝或作废的原因，服务端写入，UI 只展示。 */
  reason?: string;
}

/** 包进 UI 消息流 `parts` 的数据块：`type` 固定，`data` 是审批本体。 */
export interface AgentApprovalDataPart {
  type: typeof AGENT_APPROVAL_DATA_PART_TYPE;
  data: AgentApprovalUiData;
}

/**
 * 把审批数据包成 UI 消息流的数据块。
 *
 * 只做包装，不校验内容——服务端与持久化转写回读两条路径都走这里，保证块形状一致。
 */
export function toAgentApprovalDataPart(value: AgentApprovalUiData): AgentApprovalDataPart {
  return { type: AGENT_APPROVAL_DATA_PART_TYPE, data: value };
}

/**
 * 校验并归一化一份审批数据；返回 null 表示这份数据不是合法审批块（字段缺失、类型不符或状态未知）。
 *
 * 可选的上下文字段只在确实是对应类型时才带上，避免把服务端传回的 `null`/数字等塞进 `string` 字段。
 * 调用方拿到 null 应当整块跳过，不要自行补默认 status。
 */
export function normalizeAgentApprovalUiData(value: unknown): AgentApprovalUiData | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Partial<Record<keyof AgentApprovalUiData, unknown>>;
  if (
    item.type !== "approval" ||
    typeof item.requestId !== "string" ||
    typeof item.toolCallId !== "string" ||
    typeof item.toolName !== "string" ||
    !isAgentApprovalStatus(item.status)
  ) {
    return null;
  }
  return {
    type: "approval",
    requestId: item.requestId,
    status: item.status,
    toolCallId: item.toolCallId,
    toolName: item.toolName,
    ...(typeof item.projectId === "string" ? { projectId: item.projectId } : {}),
    ...(typeof item.sessionId === "string" ? { sessionId: item.sessionId } : {}),
    ...(typeof item.turnId === "string" ? { turnId: item.turnId } : {}),
    ...(typeof item.expiresAt === "number" ? { expiresAt: item.expiresAt } : {}),
    ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
  };
}

/**
 * 校验数据块外层：`type` 必须是 `data-approval`，`data` 必须通过 `normalizeAgentApprovalUiData`。
 *
 * 返回 null 表示这一块不是审批数据（可能是不认识的块类型，或内容已损坏），调用方原样跳过即可。
 */
export function normalizeAgentApprovalDataPart(value: unknown): AgentApprovalDataPart | null {
  if (!value || typeof value !== "object") return null;
  const part = value as { type?: unknown; data?: unknown };
  if (part.type !== AGENT_APPROVAL_DATA_PART_TYPE) return null;
  const data = normalizeAgentApprovalUiData(part.data);
  return data ? toAgentApprovalDataPart(data) : null;
}

/** 判断任意值是不是合法审批状态；用于读取边界上做类型收窄。 */
export function isAgentApprovalStatus(value: unknown): value is AgentApprovalStatus {
  return (
    typeof value === "string" && (AGENT_APPROVAL_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * 生成审批按钮的 `data-approval-value`：`approval:<requestId>:<action>`。
 *
 * 刻意不用按钮上的可见文案——文案会随 i18n 变，这个值要能被测试与自动化稳定匹配；
 * 同一个 requestId 下 approve/deny 两个值互不相同。
 */
export function approvalActionValue(data: AgentApprovalUiData, action: "approve" | "deny"): string {
  return `approval:${data.requestId}:${action}`;
}

/** 回合内用户引导的数据块（非瞬态，随消息留存）：服务端在工具轮边界注入引导后写出。 */
export const AGENT_STEER_DATA_PART_TYPE = "data-agent_steer" as const;

/** 排队状态的瞬态数据块：`consumed` 是引导已被注入，`drained` 是回合结束后排队已续跑成新一轮。 */
export const AGENT_QUEUE_DATA_PART_TYPE = "data-agent_queue" as const;

/** 回合阶段的瞬态数据块：进入 / 退出上下文压缩，期间客户端不再允许新增排队。 */
export const AGENT_PHASE_DATA_PART_TYPE = "data-agent_phase" as const;

/** `data-agent_steer` 的载荷：本次注入的引导条目（id 与原文）。 */
export interface AgentSteerUiData {
  items: { id: string; text: string }[];
}

/** `data-agent_queue` 的载荷。 */
export type AgentQueueUiData =
  | { kind: "consumed"; ids: string[] }
  | { kind: "drained"; nextTurnId: string; consumedIds: string[] };

/** `data-agent_phase` 的载荷。 */
export interface AgentPhaseUiData {
  phase: "running" | "compressing";
}
