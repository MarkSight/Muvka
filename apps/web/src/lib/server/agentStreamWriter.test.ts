import type { SessionEvent } from "@markartland/agent";
import { describe, expect, it } from "vitest";
import { createAgentStreamWriterState, writeAgentStreamEvent } from "./agentStreamWriter";

function captureWriter() {
  const chunks: unknown[] = [];
  return {
    chunks,
    writer: {
      write(chunk: unknown) {
        chunks.push(chunk);
      },
    },
  };
}

const approvalEvent: SessionEvent = {
  type: "approval",
  approval: {
    requestId: "req-1",
    status: "requested",
    projectId: "project-1",
    sessionId: "session-1",
    turnId: "turn-1",
    toolCallId: "call-1",
    toolName: "write_project_state",
    expiresAt: "2026-07-05T10:00:00.000Z",
  },
};

describe("agent stream writer approval events", () => {
  it("streams approval events as typed data parts", () => {
    const { writer, chunks } = captureWriter();

    writeAgentStreamEvent(writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });

    expect(chunks).toEqual([
      {
        type: "data-approval",
        transient: false,
        data: {
          type: "approval",
          requestId: "req-1",
          status: "requested",
          projectId: "project-1",
          sessionId: "session-1",
          turnId: "turn-1",
          toolCallId: "call-1",
          toolName: "write_project_state",
          expiresAt: "2026-07-05T10:00:00.000Z",
        },
      },
    ]);
  });

  it("uses the same writer path for live post and resume replay", () => {
    const post = captureWriter();
    const resume = captureWriter();

    writeAgentStreamEvent(post.writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });
    writeAgentStreamEvent(resume.writer as never, approvalEvent, createAgentStreamWriterState(), {
      projectId: "project-1",
      sessionId: "session-1",
    });

    expect(resume.chunks).toEqual(post.chunks);
  });
});
