import { describe, expect, it } from "vitest";
import { PromoClipScriptSchema } from "../script.js";

const shot = {
  shotSize: "medium",
  cameraMovement: "push_in",
  character: "the player character",
  scene: "the crystal arena",
  action: "activates the portal",
  soundEffect: "a low portal pulse",
};

const validScript = {
  hook: { shot, form: "unexpected_visual" },
  body: [shot, { ...shot, action: "dodges the incoming strike" }],
  payoff: [{ ...shot, action: "stands before the opened portal" }],
  muteReadable: "The player opens a dangerous portal and survives the reveal.",
  audioDirection: "Sync the portal pulse, footstep, and impact; no music bed.",
  aspectNotes: {
    "16:9": "Keep the portal and player centered with room for the lower overlay.",
    "9:16": "Stack the player above the portal and preserve the face-safe center.",
  },
  hookVariants: [
    { id: "hook-01", summary: "The portal opens under the player.", independent: true },
    { id: "hook-02", summary: "The strike freezes one step from impact.", independent: true },
  ],
  gameplayProofBeat: {
    beat: "Body shot two shows the dodge causing the portal to unlock.",
    assetId: "gameplay-arena-portal-01",
  },
  hookPromise: "The player can turn an incoming strike into a portal opening.",
  promiseFulfilledAtSec: 9.5,
  overlayText: [
    { text: { zh: "打开不可能", en: "Open the impossible" }, startSec: 10, endSec: 12.5 },
  ],
  cta: { zh: "立即体验", en: "Play now" },
};

describe("PromoClipScriptSchema", () => {
  it("accepts the complete three-part clip contract", () => {
    expect(PromoClipScriptSchema.parse(validScript)).toMatchObject({
      hookPromise: validScript.hookPromise,
      promiseFulfilledAtSec: 9.5,
      gameplayProofBeat: validScript.gameplayProofBeat,
      hookVariants: validScript.hookVariants,
      overlayText: validScript.overlayText,
    });
  });

  it.each([
    "hookVariants",
    "gameplayProofBeat",
    "hookPromise",
    "promiseFulfilledAtSec",
    "overlayText",
    "cta",
  ])("rejects a script missing %s", (field) => {
    const incomplete = { ...validScript } as Record<string, unknown>;
    delete incomplete[field];
    expect(PromoClipScriptSchema.safeParse(incomplete).success).toBe(false);
  });

  it("keeps visual text in the deterministic overlay contract instead of a model prompt", () => {
    expect(
      PromoClipScriptSchema.safeParse({ ...validScript, prompt: "draw readable words in frame" })
        .success,
    ).toBe(false);
    expect(validScript.overlayText[0]).toEqual({
      text: { zh: "打开不可能", en: "Open the impossible" },
      startSec: 10,
      endSec: 12.5,
    });
  });

  it("rejects a locale copy with no English text instead of translating it", () => {
    expect(
      PromoClipScriptSchema.safeParse({
        ...validScript,
        cta: { zh: "立即体验" },
      }).success,
    ).toBe(false);
    expect(
      PromoClipScriptSchema.safeParse({
        ...validScript,
        overlayText: [{ text: { zh: "打开不可能" }, startSec: 10, endSec: 12.5 }],
      }).success,
    ).toBe(false);
  });

  it("rejects shot-size and camera values outside the shared video enums", () => {
    expect(
      PromoClipScriptSchema.safeParse({
        ...validScript,
        hook: { ...validScript.hook, shot: { ...shot, shotSize: "近景" } },
      }).success,
    ).toBe(false);
    expect(
      PromoClipScriptSchema.safeParse({
        ...validScript,
        hook: { ...validScript.hook, shot: { ...shot, cameraMovement: "slow push-in" } },
      }).success,
    ).toBe(false);
  });
});
