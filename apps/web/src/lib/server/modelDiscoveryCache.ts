import { createHash } from "node:crypto";
import { type MarkArtLandDb, settings } from "@markartland/db";
import { ModelDiscoveryError, type ModelDiscoveryFailureCode } from "@markartland/providers";
import type { DiscoveredProviderModel } from "@markartland/providers";
import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

interface CachedModelsPayload {
  updatedAt: number;
  models: DiscoveredProviderModel[];
}

const SETTINGS_PREFIX = "model_discovery:";
/** Discovered listings stay fresh for 15 minutes, then the next read re-fetches. */
export const MODEL_DISCOVERY_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * Cache key for one discovery result. It binds the owning scope ("system" or a
 * user id) and the config row id plus a fingerprint of baseURL + key material,
 * so two users on the same provider never read each other's listings and a
 * credential update naturally lands on a cold key (D-004).
 *
 * `definitionToken` additionally binds the DECLARATION (D-007): editing a
 * definition's models or transport must not keep serving the old listing. It
 * is an internal revision/counter — never key material.
 */
export function modelDiscoveryCacheKey(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  kind: ModelKind,
  scope: string,
  definitionToken?: string,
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
        // Absent for built-ins with no recorded revision — treated as a stable
        // constant so existing cache entries are not orphaned needlessly.
        definition: definitionToken ?? "static",
      }),
    )
    .digest("hex");
  return `${def.id}:${kind}:${scope}:${config?.id ?? "none"}:${fingerprint}`;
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
  const cached = options.forceRefresh ? null : readCachedModels(db, settingsKey);
  if (cached) {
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

/** Maps explicit discovery failures onto a stable HTTP error the UI can show. */
export function discoveryFailureResponse(error: unknown): NextResponse {
  const code: ModelDiscoveryFailureCode | null =
    error instanceof ModelDiscoveryError ? error.code : null;
  if (code) {
    return NextResponse.json(
      { error: code, detail: error instanceof Error ? error.message : "" },
      { status: 502 },
    );
  }
  throw error;
}

function readCachedModels(
  db: MarkArtLandDb,
  settingsKey: string,
): DiscoveredProviderModel[] | null {
  const row = db.select().from(settings).where(eq(settings.key, settingsKey)).get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as CachedModelsPayload;
    if (!Array.isArray(parsed.models)) return null;
    if (Date.now() - parsed.updatedAt > MODEL_DISCOVERY_CACHE_TTL_MS) return null;
    return parsed.models;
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
