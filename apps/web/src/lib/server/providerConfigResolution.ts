/**
 * 「个人连接覆盖系统默认」的 provider 配置分层 owner
 * （docs/designs/2026-08-20-用户绑定LLM连接隔离.md）。
 *
 * 所有要拿 provider 凭证的调用点都经过本文件，不得各自再实现一层 tier 查找。
 * 数据通道：`provider_configs` 行（`userId` 为 null 是系统行，否则是个人行）→ 本模块按 owner 折叠
 * → `llm.ts` / `defaultModels.ts` / 设置页路由。
 * 不变量：同一个 providerId 只有一个生效行，个人行压过系统行；停用的行一律不可见。
 */
import {
  type DbTransaction,
  type MarkArtLandDb,
  and,
  eq,
  isNull,
  or,
  projects,
  providerConfigs,
} from "@markartland/db";

/** 配置行所属层：`user` 是个人连接，`system` 是共享的系统连接。 */
export type ProviderConfigTier = "user" | "system";

/** 一个 providerId 的生效配置行及其所属层。 */
export interface TieredProviderConfig {
  config: typeof providerConfigs.$inferSelect;
  tier: ProviderConfigTier;
}

/**
 * 项目异步工作的归属用户。项目行已删除或 id 非法时返回 null——调用方按「只看系统层」解析，
 * 这比在一个被许多调用方期望「查不到就返回 null」的共享解析器里深处抛错更安全。
 */
export function resolveOwnerIdForProject(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): string | null {
  const row = db
    .select({ userId: projects.userId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return row?.userId ?? null;
}

/**
 * ownerId 可见的全部已启用配置行，每个 providerId 只留一条：同一 provider 的个人行压过系统行。
 *
 * ownerId 为 null 时只看系统行。返回顺序取决于查询返回的行序（无显式排序），调用方不要依赖它；
 * 需要稳定优先级时应显式排序（例如 `defaultModels` 用定义顺序）。
 */
export function enabledProviderConfigsForOwner(
  db: MarkArtLandDb | DbTransaction,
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

/** 取单个 providerId 对 ownerId 生效的已启用配置行；没有可用行返回 null。 */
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
 * 某个 owner 层为 providerId 持有的精确那一行——不看 `enabled`，与上面两个函数相反。
 *
 * 设置页的写入/测试/发现路由用它（`/api/providers/*` 的 `scope=null` 与 `/api/me/providers/*` 的
 * `scope=userId`）：这些操作必须在连接启用之前就能作用到对应层的那一行。
 * `scope` 为 null 表示系统层。
 */
export function configRowForScope(
  db: MarkArtLandDb | DbTransaction,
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
