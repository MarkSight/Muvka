/**
 * 会话持久化的所有权契约：Agent 页与画布都从 `useAgentConversations` 取选中会话，不自己拼键或建会话。
 *
 * 为什么用源码断言：要守的是「键的拼法与创建请求只此一处」这条所有权约束；渲染两个重型页面才能验证成本
 * 太高，而且看不出所有权。`agentConversationSelectionKey` 是纯函数，照常调用断言。
 * 被扫描文件：`app/p/[projectId]/agent/page.tsx` 与 `components/canvas/InfiniteCanvas.tsx`，两者文件头各自
 * 登记了注释禁区。
 * 守护的契约：持久化键形如 `agentSelectedSession:<项目 id>`；两个调用方都只 import 本 hook，页面里不得
 * 出现该键的前缀字面量，画布也不得自己发创建会话的请求。
 */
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
