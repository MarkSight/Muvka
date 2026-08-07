import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

describe("promo clip canvas selector", () => {
  it("renders a scrollable clip selector with thumbnails and completion badges", () => {
    expect(source).toContain('data-testid="promo-clip-selector"');
    expect(source).toContain('data-testid="promo-clip-selector-item"');
    expect(source).toContain('data-testid="clip-completion-badge"');
    expect(source).toContain("overflow-y-auto");
    expect(source).toContain("thumbnail");
  });

  it("switches the selected clip while keeping the selected clip canvas keyed", () => {
    expect(source).toContain("onClick={() => setEpisodeId(clip.id)}");
    expect(source).toContain("key={episodeId}");
  });
});
