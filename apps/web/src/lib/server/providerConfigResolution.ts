import {
  type MarkArtLandDb,
  and,
  eq,
  isNull,
  or,
  projects,
  providerConfigs,
} from "@markartland/db";

export type ProviderConfigTier = "user" | "system";

export interface TieredProviderConfig {
  config: typeof providerConfigs.$inferSelect;
  tier: ProviderConfigTier;
}

/**
 * Owner of the "user override → system default" provider-config decision
 * pipeline (docs/designs/2026-08-20-用户绑定LLM连接隔离.md). Every call site
 * that resolves a provider credential goes through this file rather than
 * re-implementing the tier lookup.
 */

/**
 * Which user owns a project's async work. Returns null when the project row
 * is gone (hard delete / bad id) — callers fall back to system-tier-only
 * resolution rather than guessing an owner, which is a safer default than
 * throwing deep inside a shared resolver that many call sites expect to
 * return null on a miss.
 */
export function resolveOwnerIdForProject(db: MarkArtLandDb, projectId: string): string | null {
  const row = db
    .select({ userId: projects.userId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return row?.userId ?? null;
}

/**
 * Every enabled provider_configs row visible to ownerId, one per providerId:
 * the personal row wins over the system row for the same provider.
 */
export function enabledProviderConfigsForOwner(
  db: MarkArtLandDb,
  ownerId: string | null,
): TieredProviderConfig[] {
  const rows = db
    .select()
    .from(providerConfigs)
    .where(
      and(
        eq(providerConfigs.enabled, true),
        ownerId
          ? or(eq(providerConfigs.userId, ownerId), isNull(providerConfigs.userId))
          : isNull(providerConfigs.userId),
      ),
    )
    .all();
  const byProvider = new Map<string, TieredProviderConfig>();
  for (const config of rows) {
    const tier: ProviderConfigTier = config.userId ? "user" : "system";
    const existing = byProvider.get(config.providerId);
    if (!existing || (existing.tier === "system" && tier === "user")) {
      byProvider.set(config.providerId, { config, tier });
    }
  }
  return [...byProvider.values()];
}

/** Resolve a single providerId's winning ENABLED config row for ownerId. */
export function resolveProviderConfigForOwner(
  db: MarkArtLandDb,
  providerId: string,
  ownerId: string | null,
): TieredProviderConfig | null {
  return (
    enabledProviderConfigsForOwner(db, ownerId).find(
      (entry) => entry.config.providerId === providerId,
    ) ?? null
  );
}

/**
 * The exact row a given owner scope manages for providerId — regardless of
 * `enabled`, unlike the two functions above. Used by the settings-page
 * write/test/discover routes (both `/api/providers/*` with `scope=null` and
 * `/api/me/providers/*` with `scope=userId`), which must operate on that
 * specific tier's row even before it's enabled.
 */
export function configRowForScope(
  db: MarkArtLandDb,
  providerId: string,
  scope: string | null,
): typeof providerConfigs.$inferSelect | undefined {
  return db
    .select()
    .from(providerConfigs)
    .where(
      and(
        eq(providerConfigs.providerId, providerId),
        scope ? eq(providerConfigs.userId, scope) : isNull(providerConfigs.userId),
      ),
    )
    .get();
}
