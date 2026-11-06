/**
 * 资产引用目录的唯一 owner：项目的底资产 + 衍生资产。引用解析、校验与 `@图N` 编号都以这份目录为
 * 依据，不按 id 前缀猜类型。其他模块不得再写同名实现（见 assetMentionCatalog.test.ts）。
 */

import { type MuvkaDb, assets, derivedAssets } from "@muvka/db";
import { type AssetMentionCatalogItem, canonicalizeAssetMentionTokens } from "@muvka/shared";
import { eq } from "drizzle-orm";

/** 目录只需要查询表面；事务与根连接都能满足。 */
type CatalogDb = Pick<MuvkaDb, "select">;

/**
 * 衍生资产的 `type` 继承其底资产，取不到时按角色处理（只影响 `@图N` 后面的类型措辞）。
 * 顺序为先底资产后衍生资产；消费者按名称反查时，靠后的同名项会覆盖靠前的。
 */
export function assetMentionCatalog(db: CatalogDb, projectId: string): AssetMentionCatalogItem[] {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

/** 规范化后仍无法确定 id 的名称 token；不阻断写入，由结果的 `details.mentionIssues` 带出。 */
export interface MentionIssues {
  unresolved: string[];
  ambiguous: string[];
}

const MENTION_MARK = "@[asset:";

/**
 * 写入边界：把一组文本字段里的 `@[asset:名称]` 规范为 `@[asset:id]`，只改 token、不改其他字符。
 * 只有字段含 token 时才查目录，纯文本写入不付查询代价；`undefined` / `null` 字段原样返回。
 * 残留的未解析与歧义名称保持原样并汇总到 `issues`（跨字段去重）。
 */
export function canonicalizeMentionFields<T extends Record<string, string | null | undefined>>(
  db: CatalogDb,
  projectId: string,
  fields: T,
  hints?: { pinned?: ReadonlyMap<string, string>; preferredIds?: ReadonlySet<string> },
): { fields: T; issues: MentionIssues; changed: boolean } {
  const issues: MentionIssues = { unresolved: [], ambiguous: [] };
  let catalog: AssetMentionCatalogItem[] | undefined;
  let changed = false;
  const out: Record<string, string | null | undefined> = { ...fields };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== "string" || !value.includes(MENTION_MARK)) continue;
    catalog ??= assetMentionCatalog(db, projectId);
    const result = canonicalizeAssetMentionTokens(value, catalog, hints);
    out[key] = result.text;
    changed ||= result.changed;
    for (const token of result.unresolved) {
      if (!issues.unresolved.includes(token)) issues.unresolved.push(token);
    }
    for (const token of result.ambiguous) {
      if (!issues.ambiguous.includes(token)) issues.ambiguous.push(token);
    }
  }
  return { fields: out as T, issues, changed };
}

/** 有残留问题时给命令结果的 `details`；没有则不带，避免多出空键。 */
export function mentionIssueDetails(
  issues: MentionIssues,
): { mentionIssues: MentionIssues } | undefined {
  return issues.unresolved.length > 0 || issues.ambiguous.length > 0
    ? { mentionIssues: issues }
    : undefined;
}
