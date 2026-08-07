import { describe, expect, it } from "vitest";
import { AssetFeatureCardSchema, AssetStructuredSchema } from "../asset.js";

const card = {
  subjectType: "playable character",
  silhouette: "tall, angular silhouette with a long coat",
  palette: ["deep blue", "warm amber"],
  costumeDetails: ["high collar", "brass fasteners"],
  props: ["folding compass"],
  signatureMarks: ["scar above the right eyebrow"],
  negativeTraits: ["extra fingers", "unreadable text"],
  recommendedShotSizes: ["medium close-up", "full shot"],
  lightingNotes: "cool rim light with a warm key light",
  source: "vision",
  confidence: "high",
  modelId: "vision-model",
  imageSha256: "a".repeat(64),
  promptVersion: "feature-card-v1",
};

describe("AssetFeatureCardSchema", () => {
  it("parses the complete vision feature-card contract", () => {
    expect(AssetFeatureCardSchema.parse(card)).toEqual(card);
  });

  it("rejects invalid provenance metadata and incomplete cards", () => {
    expect(AssetFeatureCardSchema.safeParse({ ...card, source: "model_guess" }).success).toBe(
      false,
    );
    expect(AssetFeatureCardSchema.safeParse({ ...card, confidence: "certain" }).success).toBe(
      false,
    );
    expect(AssetFeatureCardSchema.safeParse({ ...card, palette: "blue" }).success).toBe(false);
  });

  it("keeps legacy asset structured data unchanged when no feature card exists", () => {
    const legacy = { provenance: "imported", customLabel: "legacy asset" };
    expect(AssetStructuredSchema.parse(legacy)).toEqual(legacy);
  });
});
