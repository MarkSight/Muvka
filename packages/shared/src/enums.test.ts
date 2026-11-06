import { describe, expect, it } from "vitest";
import { GenerationState, ModelKind, isActiveGenerationState } from "./enums.js";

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

describe("ModelKind", () => {
  it("包含语音识别类别，且保持既有四类", () => {
    expect(ModelKind.options).toEqual(["text", "image", "video", "tts", "transcription"]);
  });
});
