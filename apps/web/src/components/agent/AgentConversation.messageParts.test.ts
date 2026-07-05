import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import { toUIMessages } from "./AgentConversation";

describe("AgentConversation approval message parts", () => {
  it("restores approval transcript parts as data-approval UI parts", () => {
    const messages = toUIMessages([
      {
        id: "assistant-1",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "approval",
            approval: {
              type: "approval",
              requestId: "req-1",
              status: "requested",
              projectId: "project-1",
              sessionId: "session-1",
              turnId: "turn-1",
              toolCallId: "call-1",
              toolName: "write_project_state",
            },
          },
        ],
      },
    ]);

    expect(messages[0]?.parts).toEqual([
      {
        type: "data-approval",
        data: {
          type: "approval",
          requestId: "req-1",
          status: "requested",
          projectId: "project-1",
          sessionId: "session-1",
          turnId: "turn-1",
          toolCallId: "call-1",
          toolName: "write_project_state",
        },
      },
    ]);
  });

  it("does not create approval cards for legacy tool invocations", () => {
    const messages = toUIMessages([
      {
        id: "assistant-legacy",
        role: "assistant",
        content: "",
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call-legacy",
              toolName: "write_project_state",
              args: {},
              state: "call",
            },
          },
        ],
      },
    ]);

    expect(messages[0]?.parts).toHaveLength(1);
    expect(messages[0]?.parts[0]).toMatchObject({
      type: "dynamic-tool",
      toolCallId: "call-legacy",
      toolName: "write_project_state",
    });
    expect(messages[0]?.parts.some((part) => part.type === "data-approval")).toBe(false);
  });

  it("renders approval cards with requested buttons and terminal states", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function ApprovalCard");
    expect(source).toContain('data-approval-status={data.status}');
    expect(source).toContain('data-approval-action="approve"');
    expect(source).toContain('data-approval-action="deny"');
    expect(source).toContain("disabled={!requested}");
    expect(source).toContain("approvalStatusInvalidated");
  });

  it("keeps approval copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.approvalRequested).toBeTruthy();
      expect(dict.approvalApprove).toBeTruthy();
      expect(dict.approvalDeny).toBeTruthy();
      expect(dict.approvalStatusRequested).toBeTruthy();
      expect(dict.approvalStatusApproved).toBeTruthy();
      expect(dict.approvalStatusDenied).toBeTruthy();
      expect(dict.approvalStatusExpired).toBeTruthy();
      expect(dict.approvalStatusInvalidated).toBeTruthy();
    }
  });
});
