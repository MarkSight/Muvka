import { describe, expect, it } from "vitest";
import { GenerationState, isActiveGenerationState } from "./enums.js";

describe("isActiveGenerationState", () => {
  it("classifies only queued and generating as active", () => {
    for (const state of GenerationState.options) {
      expect(isActiveGenerationState(state), state).toBe(
        state === "queued" || state === "generating",
      );
    }
  });

  it("treats missing and unknown boundary values as inactive", () => {
    for (const state of [null, undefined, "", "running", "QUEUED", 1, {}]) {
      expect(isActiveGenerationState(state), String(state)).toBe(false);
    }
  });
});
