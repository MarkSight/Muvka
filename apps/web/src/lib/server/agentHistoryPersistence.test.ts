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

  it("rejects foreign, deleted, or unknown conversation ids at the shared session boundary", () => {
    const agent = source("src/lib/server/agent.ts");
    const getSession = agent.slice(
      agent.indexOf("export function getAgentSession"),
      agent.indexOf("export function saveAgentSession"),
    );
    const persistence = source("src/lib/server/agentConversations.ts");

    expect(getSession).toContain("existing.session.projectId !== projectId");
    expect(getSession).toContain("throw new AgentSessionNotFoundError");
    expect(persistence).toContain("if (!existing) return false");
    expect(agent).toContain("cached?.session.projectId === projectId");
  });

  it("treats the server session as authoritative and only extracts the latest submitted user text", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain("const last = [...parsed.data.messages].reverse().find");
    expect(route).toContain("getAgentSession(projectId, parsed.data.sessionId)");
    // The turn runs inside the audit trace, but still sends exactly the latest
    // extracted user text.
    expect(route).toContain("session.send(text, {");
    expect(route).toContain("persistTurn()");
    expect(route).toContain("catch (err)");
    expect(route).not.toContain("session.restore(parsed.data.messages");
    expect(route).not.toContain("session.send(parsed.data.messages");
  });

  it("persists failed or partial stream turns before surfacing the error", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const catchBlock = route.slice(route.indexOf("} catch (err) {"), route.indexOf("} finally {"));

    expect(route).toContain("const persistTurn = () =>");
    expect(route).not.toContain("if (persisted) return");
    expect(catchBlock).toContain("persistTurn()");
    expect(catchBlock).toContain("throw err");
  });

  it("activates and names a stream conversation as soon as the turn starts", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const writer = source("src/lib/server/agentStreamWriter.ts");
    const handlerBlock = route.slice(
      route.indexOf("const handler ="),
      route.indexOf("session.subscribe(handler)"),
    );

    // The turn is persisted (and thus titled) the instant it starts…
    expect(handlerBlock).toContain('event.type === "turn_started"');
    expect(handlerBlock).toContain("persistTurn()");
    // …and the shared writer tells the panel to refresh history + conversations.
    expect(writer).toContain('case "turn_started"');
    expect(writer).toContain('type: "data-sync"');
    expect(writer).toContain('domain: "agent_history"');
  });

  it("loads all visible project history from the shared server session", () => {
    const route = source("src/app/api/projects/[projectId]/agent/route.ts");

    expect(route).toContain("getAgentSession(projectId, sessionId)");
    expect(route).toContain("loadAgentTranscript");
    expect(route).toContain(": transcript.messages");
    expect(route).toContain("session.visibleHistory()");
  });

  it("keeps presentation history separate from provider-facing session messages", () => {
    const agent = source("src/lib/server/agent.ts");
    const schema = source("../../packages/db/src/schema.ts");

    expect(agent).toContain("loadAgentTranscript");
    expect(agent).toContain("saveAgentTranscript");
    expect(schema).toContain('transcript: text("transcript"');
    expect(agent).not.toContain("session.restore(transcript");
  });

  it("exposes explicit conversation list and mutation APIs", () => {
    const agent = source("src/lib/server/agentConversations.ts");

    expect(agent).toContain("listAgentConversations");
    expect(agent).toContain("createAgentConversation");
    expect(agent).toContain("deleteAgentConversation");
    expect(agent).toContain("getActiveAgentSessionId");
  });

  it("marks newly created conversations active immediately", () => {
    const agent = source("src/lib/server/agentConversations.ts");
    const createBlock = agent.slice(
      agent.indexOf("export function createAgentConversation"),
      agent.indexOf("export function deleteAgentConversation"),
    );

    expect(createBlock).toContain("setActiveAgentSessionId(projectId, id)");
  });

  it("titles conversations from summary first, then the first user question", () => {
    const agent = source("src/lib/server/agentConversations.ts");

    expect(agent).toContain("conversationSummary?: string");
    expect(agent).toContain("stored(existing?.title) ||");
    expect(agent).toContain("clean(input.summary) ||");
    expect(agent).toContain("clean(input.firstUserText) ||");
    expect(agent).toContain("stored(row.title) ||");
    expect(agent).toContain("source.length > 28");
    expect(agent).toContain("valueClean !== DEFAULT_TITLE");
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
    expect(agent).toContain("deleteTracks");
    expect(agent).toContain("deleteScriptEpisodes");
    expect(agent).not.toContain("function deleteScriptEpisodeRows");
  });

  it("delegates versioned document writes to the shared document owner", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).toContain("saveScriptWorkspace");
    expect(agent).toContain("saveScriptEpisode");
    expect(agent).toContain("saveEpisodeWorkspace");
    expect(agent).toContain("expectedVersion: current?.version");
    expect(agent).not.toContain("function upsertScriptWorkspace");
    expect(agent).not.toContain("function upsertScriptEpisode");
    expect(agent).not.toContain("function upsertEpisodeWorkspace");
  });

  it("keeps narrative mutations behind narrativeCommands across runtime adapters", () => {
    const files = [
      "src/lib/server/agent.ts",
      "src/lib/server/workers.ts",
      "src/lib/server/textGenerationStateRecovery.ts",
      "src/app/api/projects/[projectId]/novel/route.ts",
      "src/app/api/projects/[projectId]/novel/bible/route.ts",
      "src/app/api/projects/[projectId]/chapters/extract/route.ts",
      "src/app/api/projects/[projectId]/novel/chapters/write/route.ts",
    ].map(source);
    const tables =
      "novels|storyBible|novelMemory|chapters|chapterEvents|characterBios|worldbuilding|episodeOutlines|creativeMemory";
    for (const file of files) {
      expect(file).not.toMatch(new RegExp(`db\\.(?:insert|update|delete)\\((?:${tables})`));
    }
    expect(files.join("\n")).toContain("narrativeCommands");
  });

  it("no longer captures storyboards from chat text — shots come only from write_storyboard_rows", () => {
    const agent = source("src/lib/server/agent.ts");
    const capture = agent.slice(
      agent.indexOf("async captureStructured("),
      agent.indexOf("return captured;"),
    );

    // The retired XML capture path (Phase 3) is gone from captureStructured.
    expect(capture).not.toContain("parsed.storyboardItems");
    expect(capture).not.toContain("parsed.storyboardTable");
    expect(capture).not.toContain("syncStoryboardRowsFromTableDoc");
  });

  it("never guesses an episode for captured docs — capture defers instead of writing to the wrong EP", () => {
    const agent = source("src/lib/server/agent.ts");
    const capture = agent.slice(
      agent.indexOf("async captureStructured("),
      agent.indexOf("return captured;"),
    );

    // Both episode-scoped capture sites route through the guarded resolver.
    expect(capture).toContain("resolveCaptureEpisode(db, projectId, inferredRef)");
    // The old silent fallback (write to the most-recently-updated episode) is gone.
    expect(capture).not.toContain("orderBy(desc(scriptEpisodes.updatedAt))");
    // The guard only defaults when there is exactly one episode.
    expect(agent).toContain("return all.length === 1 ? all[0] : undefined;");
  });
});
