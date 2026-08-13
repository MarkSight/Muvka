import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
  "utf8",
);

describe("AgentConversation collaboration panel wiring", () => {
  it("keeps streaming stop and paused-scroll consumers on the shared owner", () => {
    expect(source).toContain("<ScrollToBottomButton");
    expect(source).toContain("isUserInitiatedScrollPause");
    expect(source).toContain("streaming ? (");
    expect(source).toContain("onStop={cancelAgentTurn}");
  });

  it("routes slash commands, follow-ups, and text proposals through explicit consumers", () => {
    expect(source).toContain("<SlashCommandMenu");
    expect(source).toContain("extractSuggestedFollowups(question)");
    expect(source).toContain("isTextProposalInvocation(inv.toolName, inv.input)");
    expect(source).toContain("<AgentProposalDiffCard");
  });
});
