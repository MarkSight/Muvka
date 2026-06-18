import { type ConnectionStatus, checkConnection } from "@markartland/providers";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";

interface HealthStatusCacheOptions {
  ttlMs: number;
  now?: () => number;
}

interface CacheEntry {
  status: ConnectionStatus;
  checkedAt: number;
  promise?: Promise<ConnectionStatus>;
}

export interface HealthStatusCache {
  get(key: string, probe: () => Promise<ConnectionStatus>): Promise<ConnectionStatus>;
  getStaleWhileRefresh(
    key: string,
    fallback: ConnectionStatus,
    probe: () => Promise<ConnectionStatus>,
  ): ConnectionStatus;
  peek(key: string): ConnectionStatus | undefined;
  clear(): void;
}

export function createHealthStatusCache(options: HealthStatusCacheOptions): HealthStatusCache {
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, CacheEntry>();

  return {
    async get(key, probe) {
      const existing = entries.get(key);
      if (existing && now() - existing.checkedAt < options.ttlMs) return existing.status;
      if (existing?.promise) return existing.checkedAt > 0 ? existing.status : existing.promise;

      const promise = probe()
        .then((status) => {
          entries.set(key, { status, checkedAt: now() });
          return status;
        })
        .catch((err) => {
          if (existing) {
            entries.set(key, { status: existing.status, checkedAt: existing.checkedAt });
            console.warn(`[health] ${key} refresh failed`, err);
            return existing.status;
          }
          throw err;
        });
      entries.set(key, {
        status: existing?.status ?? {
          providerId: key,
          providerName: key,
          state: "unknown",
          detail: "checking",
        },
        checkedAt: existing?.checkedAt ?? 0,
        promise,
      });
      return existing ? existing.status : promise;
    },
    getStaleWhileRefresh(key, fallback, probe) {
      const existing = entries.get(key);
      if (existing && now() - existing.checkedAt < options.ttlMs) return existing.status;
      if (existing?.promise) return existing.status;

      const promise = probe()
        .then((status) => {
          entries.set(key, { status, checkedAt: now() });
          return status;
        })
        .catch((err) => {
          if (existing) {
            entries.set(key, { status: existing.status, checkedAt: existing.checkedAt });
            console.warn(`[health] ${key} refresh failed`, err);
            return existing.status;
          }
          entries.set(key, { status: fallback, checkedAt: now() });
          console.warn(`[health] ${key} initial refresh failed`, err);
          return fallback;
        });
      entries.set(key, {
        status: existing?.status ?? fallback,
        checkedAt: existing?.checkedAt ?? 0,
        promise,
      });
      return existing?.status ?? fallback;
    },
    peek(key) {
      return entries.get(key)?.status;
    },
    clear() {
      entries.clear();
    },
  };
}

const sharedHealthCache = createHealthStatusCache({
  ttlMs: Number(process.env.MARKARTLAND_HEALTH_TTL_MS ?? 30_000),
});

function cacheKey(def: ProviderDef, config: ProviderConfig): string {
  return `${def.id}:${JSON.stringify(config.inputValues ?? {})}`;
}

export function cachedCheckConnection(
  def: ProviderDef,
  config: ProviderConfig,
): Promise<ConnectionStatus> {
  return sharedHealthCache.get(cacheKey(def, config), () =>
    checkConnection(
      def,
      config,
      undefined,
      Number(process.env.MARKARTLAND_HEALTH_TIMEOUT_MS ?? 2500),
    ),
  );
}

export function cachedConnectionSnapshot(
  def: ProviderDef,
  config: ProviderConfig,
): ConnectionStatus {
  return sharedHealthCache.getStaleWhileRefresh(
    cacheKey(def, config),
    {
      providerId: def.id,
      providerName: def.name,
      state: "unknown",
      detail: "checking",
    },
    () =>
      checkConnection(
        def,
        config,
        undefined,
        Number(process.env.MARKARTLAND_HEALTH_TIMEOUT_MS ?? 2500),
      ),
  );
}

export function clearSharedHealthCache(): void {
  sharedHealthCache.clear();
}
