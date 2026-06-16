import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

describe("global scrollbar style", () => {
  it("uses a thin rounded global scrollbar", () => {
    expect(css).toContain("scrollbar-width: thin");
    expect(css).toContain("::-webkit-scrollbar");
    expect(css).toContain("width: 12px");
    expect(css).toContain("height: 12px");
    expect(css).toContain("border: 4px solid transparent");
    expect(css).toContain("border-radius: 999px");
    expect(css).toContain("box-shadow: inset 0 0 0 999px");
    expect(css).toContain("::-webkit-scrollbar-thumb:hover");
  });
});
