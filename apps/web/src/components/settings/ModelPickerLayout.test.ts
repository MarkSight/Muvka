import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("ModelPicker compact layout", () => {
  it("uses enough select height and smaller text to avoid clipping", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./ModelPicker.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("h-9");
    expect(source).toContain("text-[10px]");
    expect(source).toContain("!py-0");
  });
});
