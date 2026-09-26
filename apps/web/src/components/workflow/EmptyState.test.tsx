/**
 * 统一空态组件的接线 tripwire：五个设计变体（`action`、`education`、`template_gallery`、
 * `import`、`celebratory`）齐全，且 `EmptyState` 已接入四个空面：任务、资产、小说、剧本。
 *
 * 为什么用源码断言而不是运行时断言：要守护的是「哪些页面用上了统一空态」这类跨文件接线，
 * 逐个页面渲染成本高；源码断言能直接点名漏接的页面。
 *
 * 守护的契约与来源：docs/designs/2026-08-12-工作流引导与续接定位.md（统一空态的试点面清单）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EMPTY_STATE_VARIANTS } from "./emptyStateContract";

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
