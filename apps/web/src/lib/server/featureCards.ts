/**
 * 资产特征卡的缓存与降级：给分镜提示词与图像生成提供「这个资产长什么样」的结构化描述，
 * 同一张底图不重复调用视觉模型。
 *
 * 数据通道：`promptGeneration.ts` 与 worker → 本模块 → `assets.structured.featureCard`；
 * 命中判定键是 `imageSha256 + visionModelId + featurePromptVersion`。
 *
 * 不变量：
 *   1. 缓存键三项任一变化都算未命中，必须重新生成（换模型、换提示词版本都不复用旧卡）；
 *   2. 跨项目复用时只把来源资产 id 记进 `reusedFrom`，不改来源资产的 `structured`；
 *   3. 视觉调用失败且调用方给了 `fallback` 时降级成 `text_fallback` 卡并落库，同样标 low 置信度。
 *
 * 边界：不鉴权，`projectId` 归属由调用方校验。{@link findCachedFeatureCard} 会扫全表，
 * 只能放在一次性的生成路径上。
 */
import { type MarkArtLandDb, assets } from "@markartland/db";
import {
  type AssetFeatureCard,
  AssetFeatureCardSchema,
  AssetStructuredSchema,
  now,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";

/** 特征卡缓存键；三项全等才复用，任一项变化都视为不同的卡。 */
export type FeatureCardCacheKey = {
  /** 底图内容哈希（sha256 hex）：图换了，卡就失效。 */
  imageSha256: string;
  /** 看图用的视觉模型 id：换模型后同一张图可能得出不同描述。 */
  visionModelId: string;
  /** 特征卡提示词版本号：提示词改了要重刷历史卡。 */
  featurePromptVersion: string;
};

/** 写入特征卡只需要这三列，避免把整行 `assets` 传进来。 */
type FeatureCardAsset = Pick<typeof assets.$inferSelect, "id" | "projectId" | "structured">;

/** 缓存命中结果：卡，以及当前持有它的资产。 */
export type FeatureCardLookup = {
  /** 持有该卡的资产 id，不一定是请求的那个资产。 */
  assetId: string;
  /** 持有该卡的资产所属项目，用于跨项目复用判定。 */
  projectId: string;
  /** 已通过 zod 校验的卡。 */
  card: AssetFeatureCard;
};

/**
 * 视觉不可用时按资产名与描述拼一张低置信度文本卡：`source` 标 `text_fallback`、`confidence`
 * 标 `low`，让下游知道这些描述没经过看图。
 *
 * 名称或描述为空时填 `Unnamed asset` / `visual details unavailable` 之类的占位串——它们是进
 * 提示词的固定文案，不是 UI 文案，不参与 i18n。
 */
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

/** 从 `assets.structured.featureCard` 读卡并校验；没有缓存、形状不符或校验失败都返回 null。 */
function readStoredFeatureCard(structured: unknown): AssetFeatureCard | null {
  if (!structured || typeof structured !== "object") return null;
  const candidate = (structured as { featureCard?: unknown }).featureCard;
  const parsed = AssetFeatureCardSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** 缓存键三项全等判定；模型名或提示词版本不同都不算命中。 */
function matchesKey(card: AssetFeatureCard, key: FeatureCardCacheKey): boolean {
  return (
    card.imageSha256 === key.imageSha256 &&
    card.modelId === key.visionModelId &&
    card.promptVersion === key.featurePromptVersion
  );
}

/**
 * 扫全部资产，找一张缓存键相同的卡并返回持有它的资产；找不到返回 null。
 *
 * 跨项目复用是有意的：同一底图 + 同一模型 + 同一提示词版本在任何项目里都是同一张卡，
 * 所以来源资产可以属于别的项目。调用方负责把卡复制到目标资产并记 `reusedFrom`。
 * 性能：逐行读 `structured` 并 zod 解析，是 O(资产数) 的线性扫描，别放进列表渲染或高频循环。
 */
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

/**
 * 把卡写进该资产的 `structured.featureCard`，保留 `structured` 里其他键。同步写库。
 *
 * @throws zod 错误：传入的资产行 `structured` 不符合 `AssetStructuredSchema` 时。
 */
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

/**
 * 取一张卡：本资产命中就复用；别的资产命中就复制过来并记来源；都没有才调 `create` 生成，
 * 生成失败且给了 `fallback` 时降级。
 *
 * 返回值：`cacheHit` 是否走了缓存（含跨资产复用）；`degraded` 是否用了降级卡；
 * `reusedFromAssetId` 卡是从哪个资产复制来的。
 * 副作用：三条路径都会把最终卡写进 `input.asset` 的 `structured`；`create` 抛错且没有
 * `fallback` 时原样上抛，不落任何卡。
 */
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
  // 先查自己，避免为了同一张卡去扫全表。
  const ownCard = readStoredFeatureCard(input.asset.structured);
  if (ownCard && matchesKey(ownCard, input.key)) {
    return { card: ownCard, cacheHit: true };
  }

  const cached = findCachedFeatureCard(input.db, input.key);
  if (cached) {
    // 别人的卡：原样复制，`reusedFrom` 保留已有来源，不覆盖成当前资产 id。
    const card =
      cached.assetId === input.asset.id
        ? cached.card
        : { ...cached.card, reusedFrom: cached.card.reusedFrom ?? cached.assetId };
    // 只写目标资产，来源资产不动。
    persistFeatureCard(input.db, input.asset, card);
    return {
      card,
      cacheHit: true,
      ...(cached.assetId === input.asset.id ? {} : { reusedFromAssetId: cached.assetId }),
    };
  }

  let card: AssetFeatureCard;
  let degraded = false;
  // 视觉调用失败可降级：有 fallback 就写低置信度卡，让生成流程继续。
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
