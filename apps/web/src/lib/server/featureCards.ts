import { type MarkArtLandDb, assets } from "@markartland/db";
import {
  type AssetFeatureCard,
  AssetFeatureCardSchema,
  AssetStructuredSchema,
  now,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";

export type FeatureCardCacheKey = {
  imageSha256: string;
  visionModelId: string;
  featurePromptVersion: string;
};

type FeatureCardAsset = Pick<typeof assets.$inferSelect, "id" | "projectId" | "structured">;

export type FeatureCardLookup = {
  assetId: string;
  projectId: string;
  card: AssetFeatureCard;
};

export function buildTextFallbackCard(input: {
  assetName: string;
  assetDescription?: string;
  imageSha256: string;
  visionModelId: string;
  featurePromptVersion: string;
}): AssetFeatureCard {
  const name = input.assetName.trim() || "Unnamed asset";
  const description = input.assetDescription?.trim() || "visual details unavailable";
  const identity = `${name}: ${description}`;
  return {
    subjectType: `asset identity for ${name}`,
    silhouette: `visual silhouette unavailable; use text identity ${name}`,
    palette: ["visual palette unavailable"],
    costumeDetails: [identity],
    props: [identity],
    signatureMarks: [identity],
    negativeTraits: ["visual details unavailable; verify manually"],
    recommendedShotSizes: ["medium"],
    lightingNotes: "visual lighting unavailable; verify manually",
    source: "text_fallback",
    confidence: "low",
    modelId: input.visionModelId,
    imageSha256: input.imageSha256,
    promptVersion: input.featurePromptVersion,
  };
}

function readStoredFeatureCard(structured: unknown): AssetFeatureCard | null {
  if (!structured || typeof structured !== "object") return null;
  const candidate = (structured as { featureCard?: unknown }).featureCard;
  const parsed = AssetFeatureCardSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function matchesKey(card: AssetFeatureCard, key: FeatureCardCacheKey): boolean {
  return (
    card.imageSha256 === key.imageSha256 &&
    card.modelId === key.visionModelId &&
    card.promptVersion === key.featurePromptVersion
  );
}

export function findCachedFeatureCard(
  db: MarkArtLandDb,
  key: FeatureCardCacheKey,
): FeatureCardLookup | null {
  for (const candidate of db.select().from(assets).all()) {
    const card = readStoredFeatureCard(candidate.structured);
    if (card && matchesKey(card, key)) {
      return { assetId: candidate.id, projectId: candidate.projectId, card };
    }
  }
  return null;
}

export function persistFeatureCard(
  db: MarkArtLandDb,
  asset: FeatureCardAsset,
  card: AssetFeatureCard,
): void {
  const structured = AssetStructuredSchema.parse(asset.structured);
  db.update(assets)
    .set({ structured: { ...structured, featureCard: card }, updatedAt: now() })
    .where(and(eq(assets.id, asset.id), eq(assets.projectId, asset.projectId)))
    .run();
}

export async function getOrCreateFeatureCard(input: {
  db: MarkArtLandDb;
  asset: FeatureCardAsset;
  key: FeatureCardCacheKey;
  create: (key: FeatureCardCacheKey) => Promise<AssetFeatureCard>;
  fallback?: (key: FeatureCardCacheKey, error: unknown) => AssetFeatureCard;
}): Promise<{
  card: AssetFeatureCard;
  cacheHit: boolean;
  degraded?: boolean;
  reusedFromAssetId?: string;
}> {
  const ownCard = readStoredFeatureCard(input.asset.structured);
  if (ownCard && matchesKey(ownCard, input.key)) {
    return { card: ownCard, cacheHit: true };
  }

  const cached = findCachedFeatureCard(input.db, input.key);
  if (cached) {
    const card =
      cached.assetId === input.asset.id
        ? cached.card
        : { ...cached.card, reusedFrom: cached.card.reusedFrom ?? cached.assetId };
    persistFeatureCard(input.db, input.asset, card);
    return {
      card,
      cacheHit: true,
      ...(cached.assetId === input.asset.id ? {} : { reusedFromAssetId: cached.assetId }),
    };
  }

  let card: AssetFeatureCard;
  let degraded = false;
  try {
    card = AssetFeatureCardSchema.parse(await input.create(input.key));
  } catch (error) {
    if (!input.fallback) throw error;
    card = AssetFeatureCardSchema.parse(input.fallback(input.key, error));
    degraded = true;
  }
  persistFeatureCard(input.db, input.asset, card);
  return { card, cacheHit: false, ...(degraded ? { degraded: true } : {}) };
}
