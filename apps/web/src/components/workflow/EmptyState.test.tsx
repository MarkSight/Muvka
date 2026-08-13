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
