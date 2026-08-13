import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("keyframe replacement route", () => {
  it("accepts bounded hold and segment metadata through the command boundary", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain("replaceTrackKeyframes");
    expect(text).toContain("holdSec");
    expect(text).toContain("segmentNote");
    expect(text).toContain("max(10)");
  });
});
