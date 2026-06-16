import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("storyboard panel row layout", () => {
  it("keeps per-storyboard action buttons in the original row and right-aligns them", () => {
    const source = readFileSync(fileURLToPath(new URL("./production/page.tsx", import.meta.url)), "utf8");
    const panel = source.slice(
      source.indexOf("function EpisodeStoryboardsPanel"),
      source.indexOf("interface Track"),
    );

    expect(panel).toContain('className="flex min-w-0 items-center gap-3"');
    expect(panel).toContain('className="ml-auto flex shrink-0 items-center gap-2"');
    expect(panel).not.toContain('className="flex flex-wrap items-center gap-2"');
  });
});
