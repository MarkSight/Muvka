import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("../production/page.tsx", import.meta.url)),
  "utf8",
);

describe("production progressive panels", () => {
  it("keeps storyboard and track subframes visible while their data loads", () => {
    expect(source).toContain("data.isLoading");
    expect(source).toContain("<LoadingPanel label={t.loading}");
    // The storyboard table renders a full-width skeleton row while loading.
    expect(source).toContain("colSpan={columnCount}");
    // Empty states for the storyboard table and the track list.
    expect(source).toContain("rows.length === 0");
    expect(source).toContain("!data.isLoading && tracks.length === 0");
  });
});
