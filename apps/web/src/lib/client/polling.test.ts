import { describe, expect, it } from "vitest";
import { activeOnlyRefetchInterval, hasActiveGenerationState } from "./polling";

describe("active-only polling", () => {
  it("polls only while rows contain active generation states", () => {
    expect(
      activeOnlyRefetchInterval(
        [{ state: "succeeded" }, { writeState: "idle" }, { generationState: "failed" }],
        { intervalMs: 2000 },
      ),
    ).toBe(false);
    expect(
      activeOnlyRefetchInterval(
        [{ state: "succeeded" }, { writeState: "generating" }],
        { intervalMs: 2000 },
      ),
    ).toBe(2000);
  });

  it("checks custom selectors for nested response payloads", () => {
    expect(
      hasActiveGenerationState({
        storyboards: [{ generationState: "succeeded" }],
        mediaCandidates: [{ state: "queued" }],
      }),
    ).toBe(true);
  });
});
