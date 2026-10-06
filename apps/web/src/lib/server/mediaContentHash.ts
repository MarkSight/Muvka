/**
 * 按媒体位置（Data Root 内的 `dataRef`）反查内容 sha256，连贯性准入、解析器和提示词编译共用。
 *
 * 规则：该位置在 `mediaAssetVersions` 里恰好只有一个不同 sha256 时返回它；多个不同哈希返回 `null`
 * （哈希是内容身份，猜错等于把别人的字节认成这条素材）。查询只按 `dataRef`，不带 `projectId`——取的是
 * 内容摘要，不是项目数据。
 * 没有这条位置的版本行时按内容回退：版本按内容哈希去重，两个路径字节相同时只登记了先到的那条；
 * 这里读文件算哈希，只在该哈希确实已登记为版本时才认，文件读不到或从未登记仍返回 `null`。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type MarkArtLandDb, materializeForProvider, mediaAssetVersions } from "@markartland/db";
import { eq } from "drizzle-orm";

export function contentHashForLocation(db: MarkArtLandDb, location: string | null): string | null {
  if (!location) return null;
  const hashes = [
    ...new Set(
      db
        .select({ sha256: mediaAssetVersions.sha256 })
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, location))
        .all()
        .map((row) => row.sha256),
    ),
  ];
  if (hashes.length === 1) return hashes[0] ?? null;
  if (hashes.length > 1) return null;
  try {
    const sha256 = createHash("sha256")
      .update(readFileSync(materializeForProvider(location)))
      .digest("hex");
    const known = db
      .select({ id: mediaAssetVersions.id })
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.sha256, sha256))
      .get();
    return known ? sha256 : null;
  } catch {
    return null;
  }
}
