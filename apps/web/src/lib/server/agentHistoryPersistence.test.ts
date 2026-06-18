import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("agent history persistence contract", () => {
  it("restores persisted project history even when the frozen prompt changes", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).toContain("sessionId: resolvedSessionId");
    expect(agent).toContain("session.restoreReplacingSystemPrompt(messages, persisted.chunks)");
    expect(agent).not.toContain("sessionId: persisted?.systemPrompt === prompt.text");
  });

  it("treats the server session as authoritative and only extracts the latest submitted user text", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain("const last = [...parsed.data.messages].reverse().find");
    expect(route).toContain("getAgentSession(projectId, parsed.data.sessionId)");
    expect(route).toContain("await session.send(text, {");
    expect(route).toContain("persistTurn()");
    expect(route).toContain("catch (err)");
    expect(route).not.toContain("session.restore(parsed.data.messages");
    expect(route).not.toContain("session.send(parsed.data.messages");
  });

  it("persists failed or partial stream turns before surfacing the error", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const catchBlock = route.slice(route.indexOf("} catch (err) {"), route.indexOf("} finally {"));

    expect(route).toContain("const persistTurn = () =>");
    expect(catchBlock).toContain("persistTurn()");
    expect(catchBlock).toContain("throw err");
  });

  it("loads all visible project history from the shared server session", () => {
    const route = source("src/app/api/projects/[projectId]/agent/route.ts");

    expect(route).toContain("getAgentSession(projectId, sessionId)");
    expect(route).toContain("session.visibleHistory()");
  });

  it("exposes explicit conversation list and mutation APIs", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).toContain("listAgentConversations");
    expect(agent).toContain("createAgentConversation");
    expect(agent).toContain("deleteAgentConversation");
    expect(agent).toContain("getActiveAgentSessionId");
  });

  it("titles conversations from summary first, then the first user question", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).toContain("conversationSummary?: string");
    expect(agent).toContain("storedConversationTitle(existing?.title) ||");
    expect(agent).toContain("cleanTitleSource(input.summary) ||");
    expect(agent).toContain("cleanTitleSource(input.firstUserText) ||");
    expect(agent).toContain("storedConversationTitle(row.title) ||");
    expect(agent).toContain("source.length > 28");
    expect(agent).toContain("title !== DEFAULT_CONVERSATION_TITLE");
  });

  it("keeps agent project-state mutations behind one action-aware gateway", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).toContain("async write(kind, data, action)");
    expect(agent).toContain("const op = stateAction(action)");
    expect(agent).toContain('case "novels"');
    expect(agent).toContain('case "chapters"');
    expect(agent).toContain('case "story_bible"');
    expect(agent).toContain("deleteAssetRows");
    expect(agent).toContain("deleteStoryboardRows");
    expect(agent).toContain("deleteVideoTrackRows");
    expect(agent).toContain("deleteScriptEpisodeRows");
  });
});
