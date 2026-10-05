/**
 * PageToolbar 契约：标题、标签、操作按槽位渲染；开发态下 `actions` 里有多于一个 CTA 时告警一次
 * （D-032 一视图一 CTA），只有一个 CTA 或其余都是次要按钮时不告警（D-028 按钮变体的层级）。
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { PageToolbar } from "./PageToolbar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PageToolbar", () => {
  it("renders the title, tabs, children and actions in their slots", () => {
    const { container } = render(
      <PageToolbar
        title="Assets"
        tabs={<button type="button">Tab A</button>}
        actions={<button type="button">Do it</button>}
      >
        <span>Episode picker</span>
      </PageToolbar>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Assets" })).toHaveClass("page-title");
    expect(screen.getByText("Tab A")).toBeInTheDocument();
    expect(screen.getByText("Episode picker")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Do it" })).toBeInTheDocument();
    expect(container.querySelector("header")).toHaveClass("toolbar");
  });

  it("omits the actions container when no actions are given", () => {
    const { container } = render(<PageToolbar title="Only title" className="extra" />);
    expect(container.querySelector("header")).toHaveClass("toolbar", "extra");
    expect(container.querySelectorAll("header > div")).toHaveLength(1);
  });

  it("adds the layout-cancelling negative margins only when bleed is set", () => {
    const { container, rerender } = render(<PageToolbar title="Plain" className="extra" />);
    expect(container.querySelector("header")).not.toHaveClass("-mx-3");
    rerender(<PageToolbar title="Plain" bleed className="extra" />);
    expect(container.querySelector("header")).toHaveClass(
      "toolbar",
      "-mx-3",
      "-mt-3",
      "sm:-mx-6",
      "sm:-mt-6",
      "extra",
    );
  });

  it("warns once when actions hold more than one CTA", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <PageToolbar
        title="Two CTAs"
        actions={
          <>
            <button type="button" className="btn">
              One
            </button>
            <button type="button" className="btn">
              Two
            </button>
          </>
        }
      />,
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("more than one CTA");
  });

  it("does not warn for a single CTA next to secondary, outline, ghost and danger buttons", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <PageToolbar
        title="One CTA"
        actions={
          <>
            <button type="button" className="btn">
              Primary
            </button>
            <button type="button" className="btn btn-secondary">
              Secondary
            </button>
            <button type="button" className="btn btn-outline">
              Outline
            </button>
            <button type="button" className="btn btn-ghost">
              Ghost
            </button>
            <button type="button" className="btn btn-danger">
              Danger
            </button>
          </>
        }
      />,
    );
    expect(warn).not.toHaveBeenCalled();
  });
});
