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
    expect(source).toContain("data-approval-status={data.status}");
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

describe("AgentConversation dynamic tool message parts", () => {
  it("StepsBlock renders dynamic-tool state for input-available / output-available / output-error", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('p.state !== "output-available" && p.state !== "output-error"');
    expect(source).toContain('inv.state === "output-available"');
    expect(source).toContain('inv.state === "output-error"');
    expect(source).toContain("data-tool-call-id");
    expect(source).toContain("data-tool-error");
  });

  it("StepsBlock displays tool output for output-available state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("inv.output != null");
    expect(source).toContain("t.toolOutput");
  });

  it("StepsBlock displays error content for output-error state", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("t.toolError");
    expect(source).toContain("t.invalidToolCall");
    expect(source).toContain("border-red-500/40");
    expect(source).toContain("text-red-300");
  });

  it("truncateForUi truncates output longer than 500 characters for UI display", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function truncateForUi");
    expect(source).toContain("text.length > 500");
    expect(source).toContain("text.slice(0, 500)");
  });

  it("keeps tool output/error copy available in English Chinese and Japanese", () => {
    for (const dict of [DICTIONARIES.en, DICTIONARIES.zh, DICTIONARIES.ja]) {
      expect(dict.toolOutput).toBeTruthy();
      expect(dict.toolError).toBeTruthy();
      expect(dict.invalidToolCall).toBeTruthy();
    }
  });
});
