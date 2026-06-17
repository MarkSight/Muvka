import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("InfiniteCanvas media previews", () => {
  it("does not wrap media previews in buttons", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).not.toContain('<button type="button" className="block w-full"');
  });
});
