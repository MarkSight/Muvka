import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentConversationSelectionKey } from "./useAgentConversations";

describe("useAgentConversations owner", () => {
  it("scopes persisted active sessions by project", () => {
    expect(agentConversationSelectionKey("p1")).toBe("agentSelectedSession:p1");
  });

  it("is used by the agent page and canvas command bar", () => {
    const agentPage = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/agent/page.tsx", import.meta.url)),
      "utf8",
    );
    const canvas = readFileSync(
      fileURLToPath(new URL("../canvas/InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(agentPage).toContain('from "@/components/agent/useAgentConversations"');
    expect(canvas).toContain('from "@/components/agent/useAgentConversations"');
    expect(agentPage).not.toContain("agentSelectedSession:");
    expect(canvas).not.toContain("api<{ sessionId: string }>");
  });
});
