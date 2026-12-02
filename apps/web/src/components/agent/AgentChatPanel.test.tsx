/** 项目导航中的助手按钮将会话放入编辑器旁的检查区。 */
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

describe("project assistant panel", () => {
  let host: HTMLDivElement;
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement("div");
    document.body.appendChild(host);
  });
  afterEach(() => {
    cleanup();
    host.remove();
    localStorage.clear();
  });

  it("opens next to the workspace, closes with Escape and gives focus back", () => {
    render(<AgentChatPanel projectId="test-p" panelHost={host} />);
    const trigger = screen.getByRole("button", { name: DICTIONARIES.zh.openAgentPanel });
    fireEvent.click(trigger);
    const panel = screen.getByRole("complementary");
    expect(host.contains(panel)).toBe(true);
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(host.childElementCount).toBe(0);
    expect(document.activeElement).toBe(trigger);
    expect(localStorage.getItem("agentPanelOpen")).toBe("0");
  });

  it("restores an open assistant from the saved preference", () => {
    localStorage.setItem("agentPanelOpen", "1");
    render(<AgentChatPanel projectId="test-p" panelHost={host} />);
    expect(host.contains(screen.getByTestId("agent-conversation"))).toBe(true);
  });
});
