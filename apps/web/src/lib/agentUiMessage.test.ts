import { describe, expect, it } from "vitest";
import {
  AGENT_APPROVAL_DATA_PART_TYPE,
  approvalActionValue,
  normalizeAgentApprovalDataPart,
  normalizeAgentApprovalUiData,
  toAgentApprovalDataPart,
} from "./agentUiMessage";

const approval = {
  type: "approval" as const,
  requestId: "req-1",
  status: "requested" as const,
  toolCallId: "call-1",
  toolName: "write_project_state",
  projectId: "project-1",
  sessionId: "session-1",
  turnId: "turn-1",
  expiresAt: "2026-07-05T10:00:00.000Z",
};

describe("agent approval UI message contract", () => {
  it("normalizes approval data and emits a stable data part", () => {
    expect(normalizeAgentApprovalUiData(approval)).toEqual(approval);
    expect(toAgentApprovalDataPart(approval)).toEqual({
      type: AGENT_APPROVAL_DATA_PART_TYPE,
      data: approval,
    });
    expect(normalizeAgentApprovalDataPart(toAgentApprovalDataPart(approval))).toEqual({
      type: AGENT_APPROVAL_DATA_PART_TYPE,
      data: approval,
    });
  });

  it("rejects malformed or unknown approval states instead of guessing", () => {
    expect(normalizeAgentApprovalUiData({ ...approval, status: "not_required" })).toBeNull();
    expect(normalizeAgentApprovalUiData({ ...approval, toolCallId: 123 })).toBeNull();
    expect(normalizeAgentApprovalDataPart({ type: "data-approval", data: null })).toBeNull();
  });

  it("creates deterministic approval action values without using visible text", () => {
    expect(approvalActionValue(approval, "approve")).toBe("approval:req-1:approve");
    expect(approvalActionValue(approval, "deny")).toBe("approval:req-1:deny");
  });
});
