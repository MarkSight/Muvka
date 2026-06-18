import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("episode selectors", () => {
  it("gives production and canvas episode selects enough width for names", () => {
    const production = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const canvas = readFileSync(
      fileURLToPath(new URL("./canvas/page.tsx", import.meta.url)),
      "utf8",
    );

    expect(production).not.toContain("max-w-44");
    expect(canvas).not.toContain("max-w-56");
    expect(production).toContain("w-[32rem]");
    expect(canvas).toContain("w-[32rem]");
  });
});
