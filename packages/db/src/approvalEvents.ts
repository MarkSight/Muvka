import type { approvalEvents } from "./schema.js";

export const APPROVAL_EVENT_STATUSES = [
  "requested",
  "approved",
  "denied",
  "expired",
  "invalidated",
] as const;

export type ApprovalEventStatus = (typeof APPROVAL_EVENT_STATUSES)[number];
export type ApprovalAggregateStatus = ApprovalEventStatus | "missing";
export type ApprovalEventRow = typeof approvalEvents.$inferSelect;
export interface ApprovalEventForAggregation {
  id: string;
  requestId: string;
  status: string;
  expiresAt: number;
  createdAt: number;
}

export interface ApprovalAggregate {
  status: ApprovalAggregateStatus;
  requestId: string | null;
  reason: string;
  eventIds: string[];
}

export function aggregateApprovalEvents<T extends ApprovalEventForAggregation>(
  events: Iterable<T>,
  options: { now: number },
): ApprovalAggregate {
  const ordered = [...events].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.id.localeCompare(right.id);
  });
  if (ordered.length === 0) {
    return { status: "missing", requestId: null, reason: "approval_missing", eventIds: [] };
  }

  const eventIds = ordered.map((event) => event.id);
  const requestId = ordered[0]?.requestId ?? null;
  let terminal: ApprovalEventStatus | null = null;
  let terminalReason = "";

  for (const event of ordered) {
    if (event.status === "invalidated") {
      terminal = "invalidated";
      terminalReason = "approval_invalidated";
      break;
    }
    if (event.status === "denied") {
      terminal ??= "denied";
      terminalReason ||= "approval_denied";
      continue;
    }
    if (event.status === "expired") {
      terminal ??= "expired";
      terminalReason ||= "approval_expired";
      continue;
    }
    if (event.status === "approved") {
      if (event.expiresAt <= options.now) {
        terminal ??= "expired";
        terminalReason ??= "approval_expired";
      } else {
        terminal ??= "approved";
        terminalReason ||= "approval_approved";
      }
    }
  }

  if (terminal) return { status: terminal, requestId, reason: terminalReason, eventIds };

  const latest = ordered.at(-1);
  if (latest && latest.expiresAt <= options.now) {
    return { status: "expired", requestId, reason: "approval_expired", eventIds };
  }
  return { status: "requested", requestId, reason: "approval_requested", eventIds };
}
