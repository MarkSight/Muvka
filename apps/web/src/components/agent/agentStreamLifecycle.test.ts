/**
 * Agent 轮次生命周期与流式事件的源码守卫：断线不算取消、取消先于删除、事件先落库再写流、用量必落、重连回放。
 *
 * 为什么用源码断言：守的几乎都是「顺序」——删除前先 `cancelAndWait`、转写 → 轮次缓冲 → 写流的先后、终态
 * 路径上 `persistUsage()` 的位置。端到端验证要真起 agent 运行时与 SSE，且顺序错乱往往只在并发与失败路径上
 * 暴露；读源码文本能把顺序钉死。
 * 被扫描文件：`apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts` 等 5 个文件——
 * 流路由、会话删除路由、`components/agent/AgentConversation.tsx`、`components/canvas/InfiniteCanvas.tsx`
 * 与 `lib/server/agentStreamWriter.ts`；它们的文件头各自登记了注释禁区。
 * 守护的契约：
 *   1. 浏览器断流不得 abort 服务端轮次，取消只走 DELETE；
 *   2. 停止一轮先发 DELETE 再停本地流；删会话必须先 `cancelAndWait` 再软删，否则运行中的轮次会把死会话写活；
 *   3. 每个可见事件先落转写、再进轮次缓冲、最后写流；
 *   4. 每条终态路径（含 catch）都要先落用量再收尾；
 *   5. 已流过 `assistant_delta` 时抑制 `assistant_text`，否则同一段内容出现两遍；
 *   6. 重连保留 GET `?chatId=` 且按会话 id 复位；画布命令栏没有确切会话 id 不得提交或取消；
 *   7. 草稿挂在稳定的宿主作用域上，不用服务端每次响应重发的会话 id。
 * 来源：`docs/designs/2026-06-19-agent-interruption-transcript-recovery.md` 第 5 步的
 * POST/GET/DELETE 契约清单。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("agent stream lifecycle", () => {
  it("does not abort the server turn just because the browser stream disconnects", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).not.toContain('req.signal.addEventListener("abort", () => turn.abort())');
    expect(route).toContain("export async function DELETE");
  });

  it("sends an explicit cancel request before stopping the local chat stream", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("cancelAgentTurn");
    expect(component).toContain('method: "DELETE"');
    expect(component).toContain("onStop={cancelAgentTurn}");
  });

  it("never lets the canvas command bar submit or cancel without an exact conversation id", () => {
    const component = source("src/components/canvas/InfiniteCanvas.tsx");

    expect(component).toContain("agentConversations.ensureActiveSession");
    expect(component).toContain("body: { sessionId }");
    expect(component).toContain(
      "`/api/projects/${projectId}/agent/stream?sessionId=${encodeURIComponent(sessionId)}`",
    );
    expect(component).not.toContain(
      'api(`/api/projects/${projectId}/agent/stream`, { method: "DELETE" })',
    );
  });

  it("stops a running conversation before deleting its durable state", () => {
    const route = source(
      "src/app/api/projects/[projectId]/agent/conversations/[sessionId]/route.ts",
    );

    expect(route).toContain("await agentTurnRegistry.cancelAndWait(projectId, sessionId)");
    const handler = route.slice(route.indexOf("export async function DELETE"));
    expect(handler.indexOf("cancelAndWait")).toBeLessThan(
      handler.indexOf("deleteAgentConversation("),
    );
  });

  it("forwards final assistant text events when a client cannot stream deltas", () => {
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(writer).toContain('case "assistant_text"');
    expect(writer).toContain("writeTextDelta(writer, state, event.text)");
  });

  it("re-attaches to an in-flight turn via a resumable GET stream", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    // `resumeStream()` 发的是 GET `?chatId=<sessionId>`：处理器先回放活动事件缓冲，再一直跟到轮次结算。
    expect(route).toContain("export async function GET");
    expect(route).toContain('searchParams.get("chatId")');
    expect(route).toContain("agentTurnRegistry.attach");
    expect(route).toContain("turn.settled");
  });

  it("resumes the chat against the conversation id so it reconnects to the right turn", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("resumeStream");
    expect(component).toContain("id: sessionId ?? undefined");
    // v5 默认的重连端点不一样，必须保留 GET `?chatId=`。
    expect(component).toContain("prepareReconnectToStreamRequest");
    expect(component).toContain("?chatId=");
  });

  it("keeps an explicit route decision for every agent session event family", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain("STREAM_EVENT_ROUTE_DECISIONS");
    for (const eventType of [
      "turn_started",
      "assistant_delta",
      "assistant_text",
      "reasoning_delta",
      "tool_call",
      "tool_result",
      "approval",
      "usage",
      "state_changed",
      "user_question",
      "compressed",
      "prewarmed",
    ]) {
      expect(route).toContain(`${eventType}:`);
    }
  });

  it("persists each visible transcript event before buffering and streaming it", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const handler = route.slice(
      route.indexOf("const handler ="),
      route.indexOf("const unsubscribe = session.subscribe(handler)"),
    );

    expect(handler.indexOf("transcriptPersistence.record")).toBeGreaterThanOrEqual(0);
    expect(handler.indexOf("agentTurnRegistry.record")).toBeGreaterThan(
      handler.indexOf("transcriptPersistence.record"),
    );
    expect(handler.indexOf("writeAgentStreamEvent")).toBeGreaterThan(
      handler.indexOf("agentTurnRegistry.record"),
    );
  });

  it("keeps approval events in the shared stream writer path for post and resume", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(route).toContain('approval: "serialize"');
    expect(writer).toContain('case "approval"');
    expect(writer).toContain("toAgentApprovalDataPart");
  });

  it("persists accumulated usage before every terminal transcript outcome", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const execute = route.slice(
      route.indexOf("async execute({ writer })"),
      route.indexOf("onError("),
    );

    expect(execute).toContain("persistUsage()");
    expect(execute.indexOf("const persistUsage")).toBeLessThan(
      execute.indexOf("await auditOwner.runInTrace(auditTrace, () =>"),
    );
    const catchBlock = execute.slice(execute.indexOf("} catch (err)"));
    expect(catchBlock.indexOf("persistUsage()")).toBeGreaterThanOrEqual(0);
    expect(catchBlock.indexOf("persistUsage()")).toBeLessThan(
      catchBlock.indexOf("transcriptPersistence.finish"),
    );
  });

  it("removes a superseded queued turn and settles only after runtime cleanup", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const execute = route.slice(
      route.indexOf("async execute({ writer })"),
      route.indexOf("onError("),
    );
    const abortedBeforeStart = execute.slice(
      execute.indexOf("if (turn.signal.aborted)"),
      execute.indexOf("const state ="),
    );
    const finallyBlock = execute.slice(execute.indexOf("} finally {"));

    expect(abortedBeforeStart).toContain(
      "agentTurnRegistry.finish(projectId, session.sessionId, turn)",
    );
    expect(finallyBlock.indexOf("agentTurnRegistry.finish")).toBeLessThan(
      finallyBlock.indexOf("release()"),
    );
  });

  it("suppresses assistant_text when streaming deltas were already forwarded to avoid doubling", () => {
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(writer).toContain("sawAssistantDelta");
    // `assistant_text` 分支必须先查这个标记再写。
    const textCase = writer.slice(
      writer.indexOf('case "assistant_text":'),
      writer.indexOf('case "reasoning_delta":'),
    );
    expect(textCase).toContain("state.sawAssistantDelta");
    expect(textCase).toContain("if (!state.sawAssistantDelta)");
  });

  it("persists the unsent draft under a stable scope so it survives navigation", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("agentDraft:");
    expect(component).toContain("localStorage.setItem(draftKey");
    expect(component).toContain("localStorage.removeItem(draftKey)");
    // 草稿必须挂在稳定的宿主作用域上，不能用服务端解析出的 `sessionId`——轮次落库前，服务端每次响应都会
    // 重发一个新 id。
    expect(component).toContain("draftScope");
    expect(component).toContain("`agentDraft:${projectId}:${draftScope}`");
  });

  it("only applies a durable history revision after local streaming settles", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("setMessages(toUIMessages(initialMessages))");
    expect(component).toContain("shouldApplyHistorySnapshot");
    expect(component).toContain("localTurnStartedRevisionRef");
    expect(component).toContain("historyRevision");
  });
});
