import { createHash } from "node:crypto";
import { type MarkArtLandDb, settings } from "@markartland/db";
import type { DiscoveredProviderModel } from "@markartland/providers";
import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { eq } from "drizzle-orm";

interface CachedModelsPayload {
  updatedAt: number;
  models: DiscoveredProviderModel[];
}

const SETTINGS_PREFIX = "model_discovery:";

export function modelDiscoveryCacheKey(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  kind: ModelKind,
): string {
  const baseUrl = config?.inputValues.baseUrl || def.endpoints.baseUrl;
  const apiKey = config?.inputValues.apiKey ?? "";
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        providerId: def.id,
        kind,
        baseUrl,
        authHeader: def.endpoints.authHeader,
        authPrefix: def.endpoints.authPrefix,
        apiKey,
      }),
    )
    .digest("hex");
  return `${def.id}:${kind}:${fingerprint}`;
}

export async function cachedModelDiscovery(
  db: MarkArtLandDb,
  key: string,
  discover: () => Promise<DiscoveredProviderModel[]>,
  options: {
    forceRefresh?: boolean;
  } = {},
): Promise<DiscoveredProviderModel[]> {
  const settingsKey = `${SETTINGS_PREFIX}${key}`;
  const cached = readCachedModels(db, settingsKey);
  if (!options.forceRefresh && cached) {
    return cached;
  }

  const models = await discover();
  if (models.some((model) => model.source === "remote")) {
    writeCachedModels(db, settingsKey, {
      updatedAt: Date.now(),
      models,
    });
  }
  return models;
}

function readCachedModels(
  db: MarkArtLandDb,
  settingsKey: string,
): DiscoveredProviderModel[] | null {
  const row = db.select().from(settings).where(eq(settings.key, settingsKey)).get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as CachedModelsPayload;
    return Array.isArray(parsed.models) ? parsed.models : null;
  } catch {
    return null;
  }
}

function writeCachedModels(
  db: MarkArtLandDb,
  settingsKey: string,
  payload: CachedModelsPayload,
): void {
  const value = JSON.stringify(payload);
  db.insert(settings)
    .values({ key: settingsKey, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}
