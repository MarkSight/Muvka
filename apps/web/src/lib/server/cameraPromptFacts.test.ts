import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("camera prompt facts", () => {
  it("keeps camera intensity and motion-region facts in the canonical prompt assembly", () => {
    const text = readFileSync(
      fileURLToPath(new URL("./promptGeneration.ts", import.meta.url)),
      "utf8",
    );
    expect(text).toContain("cameraIntensity");
    expect(text).toContain("motionRegions");
    expect(text).toContain("horizontal");
    expect(text).toContain("proximity");
  });
});
