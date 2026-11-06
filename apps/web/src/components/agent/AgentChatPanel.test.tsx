import { readFileSync } from "node:fs";
import { resolve } from "node:path";
/**
 * AgentChatPanel 行为与工具栏避让状态测试：收起态在文档根挂标记，工具栏据此为右上角开关留出空位。
 *
 * 验证目标：
 * 1. 收起态时在 document.documentElement 上挂载 data-agent-panel-collapsed="true" 状态标记；
 * 2. 展开态时移除该状态标记；
 * 3. 本地存储记录已展开时挂载不带标记；
 * 4. 组件卸载时清理标记；
 * 5. globals.css 中存在针对该标记给 .toolbar 增加右内边距的样式规则。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChatPanel } from "./AgentChatPanel";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.zh, locale: "zh" }) };
});

vi.mock("./AgentSurfaceContext", () => ({
  useAgentSurfaceContext: () => ({ stage: "novel" }),
}));

vi.mock("./AgentConversation", () => ({
  AgentConversation: () => <div data-testid="agent-conversation" />,
}));

describe("AgentChatPanel toolbar overlap avoidance", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.agentPanelCollapsed;
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    delete document.documentElement.dataset.agentPanelCollapsed;
  });

  it("sets data-agent-panel-collapsed on document root when collapsed and clears when open", () => {
    const { unmount } = render(<AgentChatPanel projectId="test-p" />);

    // 收起态（默认）：文档根应有 data-agent-panel-collapsed="true"
    expect(document.documentElement.dataset.agentPanelCollapsed).toBe("true");

    // 点击打开按钮
    const openBtn = screen.getByRole("button", { name: DICTIONARIES.zh.openAgentPanel });
    fireEvent.click(openBtn);

    // 展开态：文档根标记应被清除
    expect(document.documentElement.dataset.agentPanelCollapsed).toBeUndefined();

    // 点击关闭按钮
    const closeBtn = screen.getByRole("button", { name: DICTIONARIES.zh.closeAgentPanel });
    fireEvent.click(closeBtn);

    // 重新收起：标记恢复
    expect(document.documentElement.dataset.agentPanelCollapsed).toBe("true");

    // 卸载组件：标记必须清理
    unmount();
    expect(document.documentElement.dataset.agentPanelCollapsed).toBeUndefined();
  });

  it("does not set collapsed marker when agentPanelOpen is stored as open", () => {
    localStorage.setItem("agentPanelOpen", "1");
    const { unmount } = render(<AgentChatPanel projectId="test-p" />);

    expect(document.documentElement.dataset.agentPanelCollapsed).toBeUndefined();
    expect(screen.getByText(DICTIONARIES.zh.agentPanel)).toBeDefined();

    unmount();
    expect(document.documentElement.dataset.agentPanelCollapsed).toBeUndefined();
  });

  it("defines right padding on .toolbar under [data-agent-panel-collapsed='true'] in globals.css", () => {
    const cssPath = resolve(__dirname, "../../app/globals.css");
    const css = readFileSync(cssPath, "utf8");

    // 验证 globals.css 包含该选择器和预留右边距的工具类
    expect(css).toMatch(/\[data-agent-panel-collapsed="true"\]\s+\.toolbar/);
    expect(css).toMatch(/\[data-agent-panel-collapsed="true"\]\s+\.toolbar\s*\{[^}]*pr-14[^}]*\}/);
  });
});
