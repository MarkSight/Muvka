import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

describe("global typography system", () => {
  it("loads local OpenHanako-inspired font families", () => {
    expect(css).toContain('font-family: "MAL Inter"');
    expect(css).toContain('font-family: "MAL Noto Serif SC"');
    expect(css).toContain('font-family: "MAL JetBrains Mono"');
    expect(css).toContain("font-display: swap");
    expect(css).toContain("/fonts/inter-regular.woff2");
    expect(css).toContain("/fonts/noto-serif-sc-regular.woff2");
    expect(css).toContain("/fonts/jetbrains-mono-regular.woff2");
  });

  it("defines role-based font tokens without loosening the compact global rhythm", () => {
    expect(css).toContain("--font-ui:");
    expect(css).toContain("--font-content:");
    expect(css).toContain("--font-mono:");
    expect(css).toContain("font-family: var(--font-ui)");
    expect(css).not.toContain("line-height: 1.7;");
  });

  it("provides compact content, table, and floating-surface typography hooks", () => {
    expect(css).toContain(".font-content");
    expect(css).toContain(".markdown-view");
    expect(css).toContain("table.compact-table");
    expect(css).toContain(".panel-popover");
    expect(css).toContain("padding: var(--control-padding-y) var(--control-padding-x)");
  });
});
