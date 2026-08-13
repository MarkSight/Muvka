import { describe, expect, it } from "vitest";
import {
  PER_SHOT_PROMPT_VERSION,
  decodePerShotPromptDocument,
  encodePerShotPromptDocument,
  pendingPromoShots,
} from "./promoShotGeneration";

describe("per-shot promo prompt documents", () => {
  it("preserves the legacy single-shot prompt", () => {
    const text = encodePerShotPromptDocument({ shots: [{ durationSec: 4, prompt: "One shot" }] });
    expect(text).toBe("One shot");
    expect(decodePerShotPromptDocument(text, 4)).toEqual([
      { index: 0, durationSec: 4, prompt: "One shot" },
    ]);
  });

  it("round-trips an ordered multi-shot plan without merging prompts", () => {
    const text = encodePerShotPromptDocument({
      narrative: "A coherent arc",
      shots: [
        { durationSec: 2.5, prompt: "First motion" },
        { durationSec: 3, prompt: "Second motion" },
      ],
    });
    expect(text.startsWith(PER_SHOT_PROMPT_VERSION)).toBe(true);
    expect(decodePerShotPromptDocument(text, 5.5)).toEqual([
      { index: 0, durationSec: 2.5, prompt: "First motion" },
      { index: 1, durationSec: 3, prompt: "Second motion" },
    ]);
  });

  it("resumes after successful shot checkpoints", () => {
    const shots = decodePerShotPromptDocument(
      encodePerShotPromptDocument({
        shots: [
          { durationSec: 2, prompt: "one" },
          { durationSec: 2, prompt: "two" },
          { durationSec: 2, prompt: "three" },
        ],
      }),
      6,
    );
    expect(pendingPromoShots(shots, 2).map((shot) => shot.prompt)).toEqual(["three"]);
  });

  it("rejects malformed versioned documents", () => {
    expect(() =>
      decodePerShotPromptDocument(
        `${PER_SHOT_PROMPT_VERSION}\n[SHOT 2 duration=2]\nx\n[/SHOT 2]`,
        2,
      ),
    ).toThrow("promo_shot_prompt_invalid");
  });
});
