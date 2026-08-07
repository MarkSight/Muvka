import { join } from "node:path";
import { assets, createDb, runMigrations } from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { FeatureCardCacheKey } from "./featureCards";
import { buildTextFallbackCard, getOrCreateFeatureCard } from "./featureCards";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  return db;
}

function insertAsset(db: ReturnType<typeof makeDb>, id = "asset-1", projectId = "project-1") {
  db.insert(assets)
    .values({
      id,
      projectId,
      type: "character",
      name: "Hero",
      description: "A portal-bound scout.",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db.select().from(assets).where(eq(assets.id, id)).get();
}

const baseKey: FeatureCardCacheKey = {
  imageSha256: "a".repeat(64),
  visionModelId: "vision-model-a",
  featurePromptVersion: "feature-card-v1",
};

function makeCard(key: FeatureCardCacheKey) {
  return {
    subjectType: "character",
    silhouette: "hooded scout",
    palette: ["indigo"],
    costumeDetails: ["layered cloak"],
    props: ["compass"],
    signatureMarks: ["silver clasp"],
    negativeTraits: ["no extra limbs"],
    recommendedShotSizes: ["medium"],
    lightingNotes: "cool rim light",
    source: "vision" as const,
    confidence: "high" as const,
    modelId: key.visionModelId,
    imageSha256: key.imageSha256,
    promptVersion: key.featurePromptVersion,
  };
}

describe("feature-card cache", () => {
  it("reuses the same card, but invalidates on image, model, or prompt changes", async () => {
    const db = makeDb();
    const asset = insertAsset(db);
    if (!asset) throw new Error("test asset was not inserted");
    let calls = 0;
    const create = async (key: typeof baseKey) => {
      calls += 1;
      return makeCard(key);
    };

    const first = await getOrCreateFeatureCard({ db, asset, key: baseKey, create });
    const second = await getOrCreateFeatureCard({
      db,
      asset: db.select().from(assets).where(eq(assets.id, asset.id)).get()!,
      key: baseKey,
      create,
    });
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(calls).toBe(1);

    const changedImage = { ...baseKey, imageSha256: "b".repeat(64) };
    await getOrCreateFeatureCard({ db, asset, key: changedImage, create });
    const changedPrompt = { ...baseKey, featurePromptVersion: "feature-card-v2" };
    await getOrCreateFeatureCard({ db, asset, key: changedPrompt, create });
    const changedModel = { ...baseKey, visionModelId: "vision-model-b" };
    await getOrCreateFeatureCard({ db, asset, key: changedModel, create });
    expect(calls).toBe(4);
  });

  it("builds a low-confidence text card from the asset identity", () => {
    const card = buildTextFallbackCard({
      assetName: "Portal Scout",
      assetDescription: "A hooded scout carrying a silver compass.",
      imageSha256: "",
      visionModelId: "vision-unavailable",
      featurePromptVersion: "feature-card-v1",
    });

    expect(card.source).toBe("text_fallback");
    expect(card.confidence).toBe("low");
    expect(card.silhouette).toContain("Portal Scout");
    expect(card.costumeDetails.join(" ")).toContain("silver compass");
  });

  it("turns a vision error into a persisted low-confidence card", async () => {
    const db = makeDb();
    const asset = insertAsset(db);
    if (!asset) throw new Error("test asset was not inserted");

    const result = await getOrCreateFeatureCard({
      db,
      asset,
      key: baseKey,
      create: async () => {
        throw new Error("vision_model_unavailable");
      },
      fallback: (key) =>
        buildTextFallbackCard({
          assetName: asset.name,
          assetDescription: asset.description,
          imageSha256: key.imageSha256,
          visionModelId: key.visionModelId,
          featurePromptVersion: key.featurePromptVersion,
        }),
    });

    expect(result.degraded).toBe(true);
    expect(result.card.source).toBe("text_fallback");
    expect(result.card.confidence).toBe("low");
    expect(
      db.select().from(assets).where(eq(assets.id, asset.id)).get()?.structured.featureCard,
    ).toEqual(result.card);
  });

  it("reuses a source project's card without calling vision and records its origin", async () => {
    const db = makeDb();
    const source = insertAsset(db, "asset-source", "project-a");
    const target = insertAsset(db, "asset-target", "project-b");
    if (!source || !target) throw new Error("test assets were not inserted");
    const sourceResult = await getOrCreateFeatureCard({
      db,
      asset: source,
      key: baseKey,
      create: async (key) => makeCard(key),
    });

    let calls = 0;
    const targetResult = await getOrCreateFeatureCard({
      db,
      asset: target,
      key: baseKey,
      create: async () => {
        calls += 1;
        throw new Error("cross-project cache miss");
      },
    });
    expect(sourceResult.cacheHit).toBe(false);
    expect(targetResult.cacheHit).toBe(true);
    expect(targetResult.reusedFromAssetId).toBe(source.id);
    expect(targetResult.card.reusedFrom).toBe(source.id);
    expect(calls).toBe(0);

    await getOrCreateFeatureCard({
      db,
      asset: target,
      key: { ...baseKey, visionModelId: "vision-model-b" },
      create: async (key) => {
        calls += 1;
        return makeCard(key);
      },
    });
    expect(calls).toBe(1);
  });
});
