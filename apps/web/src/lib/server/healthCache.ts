/**
 * 连接状态探测的进程内缓存：带 TTL，并区分「等一下探测结果」与「先给旧值、后台刷新」两种读法。
 *
 * 数据通道：`checkConnection`（`packages/providers`）→ 本模块 → `/api/status/connections` 与状态灯。
 * 不变量：缓存 key 里含 `inputValues` 指纹，凭证一改就落到新 key（旧值不再被读到）；
 *   同一 key 同时只跑一个探测，后来的调用复用进行中的 promise，避免状态灯并发打爆 provider。
 * 降级：刷新失败保留上一次的状态与时间戳（到点自然过期），首次探测失败才把错误抛给调用方。
 * 单位：所有时间量都是毫秒。
 */
import { type ConnectionStatus, checkConnection } from "@markartland/providers";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";

interface HealthStatusCacheOptions {
  /** 缓存有效期，毫秒；超过就从上游重新探测。 */
  ttlMs: number;
  /** 取当前时间，测试可替换。 */
  now?: () => number;
}

interface CacheEntry {
  status: ConnectionStatus;
  /** 上次拿到真实结果的时刻（epoch ms）；0 表示只有占位值、还没有结果。 */
  checkedAt: number;
  /** 进行中的探测；有它时不再发第二个探测。 */
  promise?: Promise<ConnectionStatus>;
}

/** 缓存读法：`get` 等结果、`getStaleWhileRefresh` 不等待、`peek` 只看缓存。 */
export interface HealthStatusCache {
  /** 命中未过期的缓存直接返回；否则探测并等结果（在途探测会被复用）。 */
  get(key: string, probe: () => Promise<ConnectionStatus>): Promise<ConnectionStatus>;
  /** 命中就返回，否则立刻返回旧值（或 `fallback`）并在后台刷新，绝不等待。 */
  getStaleWhileRefresh(
    key: string,
    fallback: ConnectionStatus,
    probe: () => Promise<ConnectionStatus>,
  ): ConnectionStatus;
  /** 只看缓存，不触发探测；没有缓存返回 undefined。 */
  peek(key: string): ConnectionStatus | undefined;
  /** 清空全部条目。 */
  clear(): void;
}

/**
 * 建一个连接状态缓存。`probe` 由调用方提供，缓存只负责去重、计时与失败兜底。
 *
 * `get` 会等在途探测；`getStaleWhileRefresh` 绝不等待，先回旧值再在后台刷新。
 */
export function createHealthStatusCache(options: HealthStatusCacheOptions): HealthStatusCache {
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, CacheEntry>();

  return {
    async get(key, probe) {
      const existing = entries.get(key);
      if (existing && now() - existing.checkedAt < options.ttlMs) return existing.status;
      // 已有探测在跑：有旧值就先给旧值，没有就把进行中的 promise 交出去（首次冷启动的等待）。
      if (existing?.promise) return existing.checkedAt > 0 ? existing.status : existing.promise;

      const promise = probe()
        .then((status) => {
          entries.set(key, { status, checkedAt: now() });
          return status;
        })
        .catch((err) => {
          if (existing) {
            // 刷新失败不清掉旧值：保留原状态和时间戳，让 TTL 自己去决定还能用多久。
            entries.set(key, { status: existing.status, checkedAt: existing.checkedAt });
            console.warn(`[health] ${key} refresh failed`, err);
            return existing.status;
          }
          throw err;
        });
      // 先落一条「探测中」占位：带旧值时沿用它，冷启动时 checkedAt 记 0 表示尚无结果。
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
          // 首次探测就失败：把调用方给的 fallback 当成结果并记时间，避免每次请求都重试。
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

/**
 * 缓存 key：provider id + 凭证相关输入值的序列化。凭证一变 key 就变，旧缓存自然读不到；
 * 目的只是避免同配置的重复探测，不承担隔离责任。
 */
function cacheKey(def: ProviderDef, config: ProviderConfig): string {
  return `${def.id}:${JSON.stringify(config.inputValues ?? {})}`;
}

/** 探测一次连接状态并等结果（2.5s 超时，走 TTL 缓存）；状态灯走的是不等待的 {@link cachedConnectionSnapshot}。 */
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

/**
 * 同步拿一份连接状态快照：命中缓存直接返回，否则先返回占位（首次）或旧值（有过结果）并在后台刷新。
 * 状态灯走这条路径，页面渲染不被探测拖住。
 */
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

/** 清掉共享缓存的全部条目，下一次读取重新探测；当前调用方只有路由测试（用来隔离用例）。 */
export function clearSharedHealthCache(): void {
  sharedHealthCache.clear();
}
