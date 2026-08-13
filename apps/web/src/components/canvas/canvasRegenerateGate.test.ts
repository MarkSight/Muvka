import { describe, expect, it } from "vitest";
import { resolveRegenerateFlow } from "./canvasRegenerateGate";

describe("canvas regenerate gate", () => {
  it("falls back to legacy confirmation until the G1 contract exists", () => {
    expect(resolveRegenerateFlow(undefined)).toBe("legacy-confirm");
    expect(resolveRegenerateFlow({ stage: async () => "accept" })).toBe("buffered");
  });
});
