import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  activeCount: 0,
  failedCount: 0,
}));

vi.mock("@/lib/client/taskQueueStore", () => ({
  useTaskQueue: () => ({
    activeCount: mocks.activeCount,
    byFilter: (filter: string) =>
      filter === "failed" ? Array.from({ length: mocks.failedCount }, (_, i) => i) : [],
  }),
}));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ t: DICTIONARIES.en, locale: "en", setLocale: vi.fn() }),
}));
vi.mock("@/components/queue/GlobalQueueWidget", () => ({ GlobalQueueWidget: () => null }));
vi.mock("@/components/queue/ResumeRecapBanner", () => ({ ResumeRecapBanner: () => null }));
vi.mock("./ContinueBanner", () => ({ ContinueBanner: () => null }));
vi.mock("./WorkflowTodoPanel", () => ({ WorkflowTodoPanel: () => null }));

import { WorkspaceSupport } from "./WorkspaceSupport";

const t = DICTIONARIES.en;

function renderSupport() {
  return render(
    <WorkspaceSupport
      projectId="prj_1"
      entryStageId="novel"
      requestedTodo={false}
      onTodoHandled={() => {}}
    >
      <p>page</p>
    </WorkspaceSupport>,
  );
}

beforeEach(() => {
  mocks.activeCount = 0;
  mocks.failedCount = 0;
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WorkspaceSupport badge meaning and collapse (F-022)", () => {
  it("labels the running badge as a count of active tasks", () => {
    mocks.activeCount = 3;
    renderSupport();
    const label = interpolateMessage(t.workspaceSupportActiveTasks, { count: 3 });
    const badge = screen.getByLabelText(label);
    expect(badge).toHaveTextContent("3");
    expect(badge).toHaveAttribute("title", label);
  });

  it("collapses to a small dot, remembers it across remounts, and expands again", () => {
    mocks.activeCount = 2;
    const first = renderSupport();
    fireEvent.click(screen.getByRole("button", { name: t.workspaceSupportCollapse }));
    // 折叠后不再渲染完整的按钮文案，只剩一个可展开的小圆点。
    expect(screen.queryByRole("button", { name: t.workspaceSupport })).toBeNull();
    expect(screen.getByRole("button", { name: t.workspaceSupportExpand })).toBeInTheDocument();
    first.unmount();

    renderSupport();
    expect(screen.queryByRole("button", { name: t.workspaceSupport })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.workspaceSupportExpand }));
    expect(screen.getByRole("button", { name: t.workspaceSupport })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t.workspaceSupportCollapse })).toBeInTheDocument();
  });

  it("keeps the collapsed dot's hit area at least 44px while the visual dot stays small", () => {
    window.localStorage.setItem("mal.workspaceSupport.collapsed", "1");
    renderSupport();
    const button = screen.getByRole("button", { name: t.workspaceSupportExpand });
    // jsdom 没有布局，只能断言类名：按钮本体承担 44px 热区，圆点视觉由内层 span 保持 24px。
    expect(button.className).toMatch(/(^|\s)(min-)?h-11(\s|$)/);
    expect(button.className).toMatch(/(^|\s)(min-)?w-11(\s|$)/);
  });

  it("still works when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    renderSupport();
    fireEvent.click(screen.getByRole("button", { name: t.workspaceSupportCollapse }));
    expect(screen.getByRole("button", { name: t.workspaceSupportExpand })).toBeInTheDocument();
  });
});
