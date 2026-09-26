/**
 * Agent 上下文契约：每轮对话都带上当前舞台上下文；停靠面板从当前项目路由推导这份上下文。
 *
 * 为什么用源码断言：要守的是一条跨文件装配线——上下文字段有没有从 Provider 一路传进轮次请求体。端到端
 * 验证要真起 SSE 与模型链路；逐文件读源码文本足以确认字段没在中间被丢掉。
 * 被扫描文件：`AgentConversation.tsx`、`AgentChatPanel.tsx`、`AgentSurfaceContext.tsx` 与制作页
 * `app/p/[projectId]/production/page.tsx`，它们的文件头各自登记了注释禁区。
 * 守护的契约：`useChat` 的 `sendMessage` 请求体模板里带 `model` / `effort` / `context` / `sessionId`，且
 * `contextRef` 每次渲染同步；Provider 用 `usePathname` 解析阶段，解析不出回落 `"unknown"`；制作页用
 * `useAgentSurfaceOverrides` 顶入 `activeTab` 与 `scriptEpisodeId`。
 */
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
