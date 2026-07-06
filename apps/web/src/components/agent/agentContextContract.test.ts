import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(path: string) {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
}

describe("agent context contract", () => {
  it("sends the current stage context with every chat turn", () => {
    const conversation = source("./AgentConversation.tsx");

    expect(conversation).toContain("context?: AgentSurfaceContext");
    expect(conversation).toContain("contextRef.current = context");
    expect(conversation).toContain("model: modelRef.current || undefined");
    expect(conversation).toContain("context: contextRef.current");
    expect(conversation).toContain(
      "body: { model: model || undefined, effort: effort || undefined, context, sessionId }",
    );
  });

  it("derives docked panel context from the current project route", () => {
    const panel = source("./AgentChatPanel.tsx");
    const provider = source("./AgentSurfaceContext.tsx");
    const production = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );

    expect(provider).toContain("usePathname");
    expect(provider).toContain("AgentSurfaceProvider");
    expect(panel).toContain("useAgentSurfaceContext");
    expect(panel).toContain("context={context}");
    expect(provider).toContain('stage: stage ?? "unknown"');
    expect(production).toContain("useAgentSurfaceOverrides");
    expect(production).toContain("activeTab: active");
    expect(production).toContain("scriptEpisodeId: episodeId");
  });
});
