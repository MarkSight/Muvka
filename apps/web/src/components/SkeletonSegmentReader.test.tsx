import type { GenerationLive } from "@/lib/generationStreamLive";
// @vitest-environment jsdom
/** 真实阅读交互守住单段挂载与追加不打断；仅模拟上游工作区/流 props，不模拟渲染器。 */
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkeletonSegmentReader } from "./SkeletonSegmentReader";

const content = "## One\n\nFIRST_BODY\n\n## Two\n\nSECOND_BODY";
const props = { content, heading: "Skeleton", generating: false, preview: "", onEdit: vi.fn() };
const live: GenerationLive = {
  preview: "",
  reasoning: "",
  stage: { kind: "source", position: 3, total: 84, state: "thinking" },
};

afterEach(() => {
  cleanup();
  window.localStorage.removeItem("mal_locale");
  delete document.documentElement.dataset.theme;
});

describe("SkeletonSegmentReader", () => {
  it("lists 84 stages while mounting only the selected markdown body", () => {
    render(
      <SkeletonSegmentReader
        {...props}
        content={Array.from(
          { length: 84 },
          (_, index) => `## Stage ${index + 1}\n\nBODY_${index + 1}`,
        ).join("\n\n")}
      />,
    );
    expect(screen.getByText("84 saved")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "42 Stage 42" }));
    expect(screen.getByText("BODY_42")).toBeTruthy();
    expect(screen.queryByText("BODY_1")).toBeNull();
    expect(document.querySelectorAll(".markdown-view")).toHaveLength(1);
  });

  it.each(["dark", "light"])(
    "%s: appending saved entries preserves selection and mounts only one body",
    (theme) => {
      document.documentElement.dataset.theme = theme;
      const view = render(<SkeletonSegmentReader {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "2 Two" }));
      expect(screen.queryByText("FIRST_BODY")).toBeNull();
      view.rerender(
        <SkeletonSegmentReader {...props} content={`${content}\n\n## Three\n\nTHIRD_BODY`} />,
      );
      expect(screen.getByText("SECOND_BODY")).toBeTruthy();
      expect(screen.getByRole("button", { name: "3 Three" }).getAttribute("aria-pressed")).toBe(
        "false",
      );
      expect(document.querySelectorAll(".markdown-view")).toHaveLength(1);
      expect(screen.queryByText("THIRD_BODY")).toBeNull();
    },
  );

  it.each([
    ["en", "Generated Sections", "Current stage", "2 saved"],
    ["zh", "生成段落", "当前生成段", "已保存 2 段"],
    ["ja", "生成済みの段落", "生成中の段落", "2 段落を保存済み"],
  ] as const)(
    "%s: renders localized directory, count and current-stage entry",
    (locale, label, current, count) => {
      window.localStorage.setItem("mal_locale", locale);
      render(
        <I18nProvider>
          <SkeletonSegmentReader {...props} generating live={live} />
        </I18nProvider>,
      );
      expect(screen.getByRole("navigation", { name: label })).toBeTruthy();
      expect(screen.getByText(count)).toBeTruthy();
      expect(screen.getByRole("button", { name: new RegExp(current) })).toBeTruthy();
    },
  );

  it("shows the current stage before tokens and clears the preview after failure", () => {
    const view = render(<SkeletonSegmentReader {...props} generating live={live} />);
    fireEvent.click(screen.getByRole("button", { name: /Current stage/ }));
    expect(document.querySelector(".markdown-view")).toBeNull();
    expect(screen.getAllByText(/Generating/).length).toBeGreaterThan(0);
    view.rerender(
      <SkeletonSegmentReader
        {...props}
        generating
        live={{ ...live, preview: "LIVE_BODY" }}
        preview="LIVE_BODY"
      />,
    );
    expect(screen.getByText("LIVE_BODY")).toBeTruthy();
    view.rerender(
      <SkeletonSegmentReader
        {...props}
        live={{ ...live, preview: "LIVE_BODY" }}
        preview="LIVE_BODY"
      />,
    );
    expect(screen.queryByText("LIVE_BODY")).toBeNull();
    expect(screen.getByText("FIRST_BODY")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Current stage/ })).toBeNull();
  });
});
