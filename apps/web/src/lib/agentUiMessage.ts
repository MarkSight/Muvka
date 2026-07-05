export const AGENT_APPROVAL_DATA_PART_TYPE = "data-approval" as const;

export const AGENT_APPROVAL_STATUSES = [
  "requested",
  "approved",
  "denied",
  "expired",
  "invalidated",
] as const;

export type AgentApprovalStatus = (typeof AGENT_APPROVAL_STATUSES)[number];

export interface AgentApprovalUiData {
  type: "approval";
  requestId: string;
  status: AgentApprovalStatus;
  toolCallId: string;
  toolName: string;
  projectId?: string;
  sessionId?: string;
  turnId?: string;
  expiresAt?: string;
  reason?: string;
}

export interface AgentApprovalDataPart {
  type: typeof AGENT_APPROVAL_DATA_PART_TYPE;
  data: AgentApprovalUiData;
}

export function toAgentApprovalDataPart(value: AgentApprovalUiData): AgentApprovalDataPart {
  return { type: AGENT_APPROVAL_DATA_PART_TYPE, data: value };
}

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
    ...(typeof item.expiresAt === "string" ? { expiresAt: item.expiresAt } : {}),
    ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
  };
}

export function normalizeAgentApprovalDataPart(value: unknown): AgentApprovalDataPart | null {
  if (!value || typeof value !== "object") return null;
  const part = value as { type?: unknown; data?: unknown };
  if (part.type !== AGENT_APPROVAL_DATA_PART_TYPE) return null;
  const data = normalizeAgentApprovalUiData(part.data);
  return data ? toAgentApprovalDataPart(data) : null;
}

export function isAgentApprovalStatus(value: unknown): value is AgentApprovalStatus {
  return (
    typeof value === "string" &&
    (AGENT_APPROVAL_STATUSES as readonly string[]).includes(value)
  );
}

export function approvalActionValue(data: AgentApprovalUiData, action: "approve" | "deny"): string {
  return `approval:${data.requestId}:${action}`;
}
