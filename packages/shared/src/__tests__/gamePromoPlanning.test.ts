import { describe, expect, it } from "vitest";
import {
  GamePromoStrategySchema,
  GamePromoWorldBibleSchema,
  normalizeGamePromoStrategy,
} from "../script.js";

describe("game promo planning schemas", () => {
  it("parses the world bible with stable empty-list defaults", () => {
    expect(
      GamePromoWorldBibleSchema.parse({
        worldPremise: "A city survives beneath a glass sky.",
      }),
    ).toEqual({
      worldPremise: "A city survives beneath a glass sky.",
      factions: [],
      toneKeywords: [],
      visualAnchors: [],
      forbidden: [],
      signatureMoments: [],
    });
  });

  it("parses strategy defaults and supports explicit delivery configuration", () => {
    expect(GamePromoStrategySchema.parse({ audience: "players" })).toMatchObject({
      durationTiers: [15, 30, 45, 60],
      aspectSet: ["16:9", "9:16"],
      platforms: [],
    });
  });

  it("falls legacy missing aspectSet back to the project videoRatio", () => {
    expect(normalizeGamePromoStrategy({ audience: "players" }, "9:16").aspectSet).toEqual(["9:16"]);
  });
});
