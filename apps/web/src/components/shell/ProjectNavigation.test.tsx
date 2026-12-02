import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { BookOpen, Film } from "lucide-react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectNavigation } from "./ProjectNavigation";

vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: DICTIONARIES.zh }) }));
afterEach(cleanup);
const props = {
  stages: [{ id: "novel", href: "/p/demo/novel", label: "小说", icon: BookOpen }],
  tools: [{ id: "breakdowns", href: "/p/demo/breakdowns", label: "参考片拉片", icon: Film }],
  onWarmup: vi.fn(),
  status: <span>连接状态</span>,
};

describe("project navigation", () => {
  it("opens the tool index, identifies the parent of a report and returns focus on Escape", () => {
    render(<ProjectNavigation {...props} pathname="/p/demo/breakdowns/report" />);
    const trigger = screen.getByRole("button", { name: DICTIONARIES.zh.studioNavigationIndex });
    expect(screen.queryByRole("link", { name: "参考片拉片" })).toBeNull();
    fireEvent.click(trigger);
    const report = screen.getByRole("link", { name: "参考片拉片" });
    expect(report.getAttribute("aria-current")).toBe("page");
    report.focus();
    fireEvent.keyDown(report, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("warms a focused stage and closes the index after navigation or an outside press", () => {
    const { rerender } = render(<ProjectNavigation {...props} pathname="/p/demo/novel" />);
    const nav = screen.getByRole("navigation", { name: DICTIONARIES.zh.studioProjectStages });
    const novel = within(nav).getByRole("link", { name: "小说" });
    fireEvent.focus(novel);
    expect(props.onWarmup).toHaveBeenCalledWith("novel");
    const trigger = screen.getByRole("button", { name: DICTIONARIES.zh.studioNavigationIndex });
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    rerender(<ProjectNavigation {...props} pathname="/p/demo/breakdowns/report" />);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(novel.hasAttribute("aria-current")).toBe(false);
  });
});
