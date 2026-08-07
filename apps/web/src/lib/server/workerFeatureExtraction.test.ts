import type { LlmCallInput, LlmResponse } from "@markartland/agent";
import { describe, expect, it, vi } from "vitest";
import { extractAssetFeatureCard, featureCardImageReference } from "./workers";

const modelCard = {
  subjectType: "playable character",
  silhouette: "angular silhouette",
  palette: ["blue", "amber"],
  costumeDetails: ["long coat"],
  props: ["compass"],
  signatureMarks: ["eyebrow scar"],
  negativeTraits: ["extra fingers"],
  recommendedShotSizes: ["medium close-up"],
  lightingNotes: "cool rim light",
  confidence: "high",
};

const callResponse: LlmResponse = {
  text: JSON.stringify(modelCard),
  toolCalls: [],
  usage: { promptTokens: 1, completionTokens: 1 },
  finishReason: "stop",
};

const input = {
  assetName: "Hero",
  assetDescription: "A portal-bound scout.",
  imageUrl: "data:image/png;base64,aGVybw==",
  model: "vision-model",
  imageSha256: "a".repeat(64),
  promptVersion: "feature-card-v1",
};

describe("asset feature extraction worker helpers", () => {
  it("sends the reference image and persists deterministic feature-card metadata", async () => {
    const call = vi.fn(async (request: LlmCallInput) => {
      expect(request.messages[0]?.content).toEqual([
        { type: "text", text: expect.stringContaining("Hero") },
        { type: "image_url", image_url: { url: input.imageUrl } },
      ]);
      return callResponse;
    });

    await expect(extractAssetFeatureCard({ ...input, call })).resolves.toMatchObject({
      ...modelCard,
      source: "vision",
      confidence: "high",
      modelId: input.model,
      imageSha256: input.imageSha256,
      promptVersion: input.promptVersion,
    });
  });

  it("returns a deterministic visual-model-unavailable error", async () => {
    const call = vi.fn(async () => {
      throw new Error("No enabled text model");
    });

    await expect(extractAssetFeatureCard({ ...input, call })).rejects.toThrow(
      "vision_model_unavailable",
    );
  });

  it("prefers generated imagery and rejects assets without an image", () => {
    expect(
      featureCardImageReference({
        generatedImagePath: "storage/generated.png",
        referenceImagePath: "storage/reference.png",
      }),
    ).toBe("storage/generated.png");
    expect(() =>
      featureCardImageReference({ generatedImagePath: null, referenceImagePath: null }),
    ).toThrow("feature_image_missing");
  });
});
