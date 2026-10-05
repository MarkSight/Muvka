/**
 * 统一空态组件的接线 tripwire：五个设计变体（`action`、`education`、`template_gallery`、
 * `import`、`celebratory`）齐全，且 `EmptyState` 已接入四个空面：任务、资产、小说、剧本。
 *
 * 为什么用源码断言而不是运行时断言：要守护的是「哪些页面用上了统一空态」这类跨文件接线，
 * 逐个页面渲染成本高；源码断言能直接点名漏接的页面。
 *
 * 守护的契约与来源：docs/designs/2026-08-12-工作流引导与续接定位.md（统一空态的试点面清单）。
 * 渲染部分守 §5.8 空态外观（`.empty-state*` 类）与 `action` 插槽：D-032 一视图一 CTA 下，
 * 插槽只承载调用方给的次要按钮，没有按钮来源时不渲染按钮区。
 */
import { readFileSync } from "node:fs";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { EmptyState } from "./EmptyState";
import { EMPTY_STATE_VARIANTS, type EmptyStateSpec } from "./emptyStateContract";

afterEach(() => {
  cleanup();
});

/** 字典里不存在的 key 会原样显示，用它们断言文案走了 `titleKey` / `bodyKey`。 */
const baseSpec: EmptyStateSpec = {
  variant: "action",
  iconKey: "plus",
  titleKey: "empty.test.title",
  bodyKey: "empty.test.body",
};

describe("EmptyState rendering", () => {
  it("renders title and description with the empty-state classes and a 24px subtle icon", () => {
    const { container } = render(<EmptyState spec={baseSpec} />);
    const title = screen.getByRole("heading", { level: 2 });
    expect(title).toHaveClass("empty-state-title");
    expect(title).toHaveTextContent("empty.test.title");
    expect(screen.getByText("empty.test.body")).toHaveClass("empty-state-desc");
    expect(container.firstElementChild).toHaveClass("empty-state");
    expect(container.querySelector("svg")).toHaveClass("h-6", "w-6", "text-fg-subtle");
  });

  it("renders the action slot after the spec buttons", () => {
    render(
      <EmptyState
        spec={{ ...baseSpec, primaryCta: { labelKey: "empty.test.primary" } }}
        action={
          <button type="button" className="btn btn-secondary">
            Learn more
          </button>
        }
      />,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["empty.test.primary", "Learn more"]);
  });

  it("renders no button when neither action nor spec buttons are given", () => {
    render(<EmptyState spec={baseSpec} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("empty state contract", () => {
  it("contains the five design variants and supports both link and action CTAs", () => {
    expect(EMPTY_STATE_VARIANTS).toEqual([
      "action",
      "education",
      "template_gallery",
      "import",
      "celebratory",
    ]);
    const source = readFileSync(new URL("./EmptyState.tsx", import.meta.url), "utf8");
    expect(source).toContain("spec.primaryCta");
    expect(source).toContain("cta.href");
    expect(source).toContain("template_gallery");
  });

  it("is wired into the low-risk task, asset, novel, and script empty surfaces", () => {
    const files = [
      "../../app/p/[projectId]/tasks/page.tsx",
      "../../app/p/[projectId]/assets/page.tsx",
      "../../app/p/[projectId]/novel/page.tsx",
      "../EpisodeScriptsPanel.tsx",
    ];
    for (const file of files)
      expect(readFileSync(new URL(file, import.meta.url), "utf8")).toContain("EmptyState");
  });
});
