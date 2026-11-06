/**
 * Agent 对话历史持久化的静态守卫：扫源码文本，确认几个跨文件的不变量仍然成立。
 *
 * 为什么用源码断言而不是运行时断言：这里守的是「某段调用形态在整个文件里都不存在」
 * （例如路由不再把整包 messages 灌进会话、narrative 表的写入只走 `narrativeCommands`），
 * 运行时没有任何调用点能观察到「某个文件没写某张表、某个旧函数已删除」。因此直接读文本比对。
 *
 * 守护的契约：
 *   1. 会话恢复历史用 `restoreReplacingSystemPrompt`，冻结提示词改版后旧会话仍可续用；
 *   2. 会话边界拒绝跨项目、已删除、不存在的会话 id；
 *   3. 服务端会话是权威，路由只把最新一条用户文本交给会话；
 *   4. 失败或半途中断的回合在抛错前先落盘；
 *   5. 展示历史与 provider 上下文分离；新建会话立即置为活动；
 *   6. 项目状态写入走带 action 的单一网关，版本化文档写入与叙事写入各自委托 owner。
 * 来源：`docs/designs/2026-06-19-agent-interruption-transcript-recovery.md`、
 * `docs/fixlog/20260701-技能注入与单发提示词稳定性.md`。
 *
 * 被扫文件（`agent.ts`、`agentConversations.ts`、`agentStreamWriter.ts`、`workers.ts`、
 * `textGenerationStateRecovery.ts` 与 `agent`/`novel` 路由）的注释不得写出被否定断言的调用形态：
 * 不要写「把整包 messages 送进会话」「按更新时间兜底取剧集」这类原样调用文本，
 * 也不要在注释里出现表写入调用；用「插入一行 `novels`」这种说法。
 * 注意本文件按 `indexOf` 切片取源码片段：锚点函数签名被改动会让切片落空，见 findings。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

/** 读仓库内相对路径的源文件全文；`process.cwd()` 是 `apps/web`。 */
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
    expect(agent).toContain("cached?.session.projectId !== projectId");
  });

  it("treats the server session as authoritative and only extracts the latest submitted user text", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const runner = source("src/lib/server/agentTurnRunner.ts");

    expect(route).toContain("const last = [...parsed.data.messages].reverse().find");
    expect(route).toContain("getAgentSession(projectId, parsed.data.sessionId)");
    expect(route).toMatch(/run(AgentUser|InteractiveAgent)Turn\(/);
    // 回合跑在审计 trace 里，但送出去的仍然只有最新提取到的那条用户文本。
    expect(runner).toContain("session.send(message.text, {");
    expect(runner).toContain("persistTurn()");
    expect(runner).toContain("catch (err)");
    expect(route).not.toContain("session.restore(parsed.data.messages");
    expect(route).not.toContain("session.send(parsed.data.messages");
  });

  it("persists failed or partial stream turns before surfacing the error", () => {
    const runner = source("src/lib/server/agentTurnRunner.ts");
    const catchBlock = runner.slice(
      runner.indexOf("} catch (err) {"),
      runner.indexOf("} finally {", runner.indexOf("} catch (err) {")),
    );

    expect(runner).toContain("const persistTurn = () =>");
    expect(runner).not.toContain("if (persisted) return");
    expect(catchBlock).toContain("persistTurn()");
    expect(runner).toContain("if (failure) throw failure;");
  });

  it("activates and names a stream conversation as soon as the turn starts", () => {
    const runner = source("src/lib/server/agentTurnRunner.ts");
    const writer = source("src/lib/server/agentStreamWriter.ts");
    const handlerBlock = runner.slice(
      runner.indexOf("const handler ="),
      runner.indexOf("session.subscribe(handler)"),
    );

    // 回合一开始就落盘（因而也就有了标题）……
    expect(handlerBlock).toContain('event.type === "turn_started"');
    expect(handlerBlock).toContain("persistTurn()");
    // ……同时由共享 writer 通知面板刷新历史与会话列表。
    expect(writer).toContain('case "turn_started"');
    expect(writer).toContain('type: "data-sync"');
    expect(writer).toContain('domain: "agent_history"');
  });

  it("loads all visible project history from the shared server session", () => {
    const route = source("src/app/api/projects/[projectId]/agent/route.ts");

    expect(route).toContain("getAgentSession(projectId, sessionId)");
    expect(route).toContain("loadAgentTranscript");
    expect(route).toContain("transcript.messages");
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

  it("keeps the conversation list and title helpers only in agentConversations.ts", () => {
    const agent = source("src/lib/server/agent.ts");

    expect(agent).not.toMatch(
      /conversationTitle|storedConversationTitle|DEFAULT_CONVERSATION_TITLE/,
    );
    expect(agent).not.toMatch(/export function (list|create|delete)AgentConversation/);
    expect(agent).not.toMatch(/function (getActiveAgentSessionId|latestAgentSession)/);
    expect(agent).toContain("export function evictAgentSessionRuntime");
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

    // 事故与真实版本竞争回归：docs/fixlog/2026-09-30-audit-agent-chain.md。
    // 此处仅守接线形态；agentStoryboardApproval.audit.test.ts 验证实际拒绝与零写入。
    expect(agent).toContain("async write(kind, data, action, options)");
    expect(agent).toContain("current?.stateVersion !== options.expectedApprovalVersion");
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

    // 已退役的 XML 捕获路径（Phase 3）不得再出现在 captureStructured 里。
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

    // 两个按剧集作用域的捕获点都必须走带守卫的解析器。
    expect(capture).toContain("resolveCaptureEpisode(db, projectId, inferredRef)");
    // 旧的静默兜底（写进最近更新的剧集）必须消失。
    expect(capture).not.toContain("orderBy(desc(scriptEpisodes.updatedAt))");
    // 守卫只在恰好一个剧集时才兜底。
    expect(agent).toContain("return all.length === 1 ? all[0] : undefined;");
  });
});
