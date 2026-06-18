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
    expect(source).toContain("colSpan={9}");
    expect(source).toContain("!data.isLoading && rows.length === 0");
    expect(source).toContain("!data.isLoading && tracks.length === 0");
  });
});
