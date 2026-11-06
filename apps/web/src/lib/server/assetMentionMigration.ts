/**
 * 存量资产引用的一次性格式迁移：把已落库的 `@[asset:名称]` 改写成 `@[asset:id]`。
 *
 * 为什么直写而不走领域命令：这是保持引用语义不变的格式迁移，走命令会递增文档版本、写版本快照、
 * 重置提示词状态并广播变更，制造并不存在的「内容修改」。与分镜维护的引用规范化同一先例：
 * 保留 `updatedAt`、只改 token 字符。
 *
 * 边界：只改写「名称恰好唯一确定一个本项目资产」的 token（分镜按其关联资产、视频轨按其参考优先消歧）；
 * 同名歧义与未知名称原样保留，计入报告。历史转写与版本快照不迁移：它们不参与引用解析。
 * 幂等：第二遍 `fieldsRewritten = 0`；残留只有未知或歧义名称。
 * 数据通道：启动数据修复（`maintenanceAdapters.runStartupDataRepairs`）→ 本模块；按项目一个事务。
 * 日志只记计数不记正文：本函数不打印，返回报告由调用方决定是否记录。
 */
import {
  type MuvkaDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  scriptEpisodes,
  scriptWorkspaces,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import { type AssetMentionCatalogItem, canonicalizeAssetMentionTokens } from "@muvka/shared";
import { and, eq, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { assetMentionCatalog } from "./assetMentionCatalog";

/** 一次迁移的计数报告，不含任何正文。 */
export interface AssetMentionMigrationReport {
  projectsScanned: number;
  fieldsRewritten: number;
  tokensRewritten: number;
  /** 规范化后仍是未知名称的 token 个数（按字段去重后累加）。 */
  unresolved: number;
  /** 规范化后仍是同名歧义的 token 个数（按字段去重后累加）。 */
  ambiguous: number;
}

const MENTION_PATTERN = "%@[asset:%";
const TOKEN_RE = /@\[asset:([^\]]*)\]/g;

/** 取出文本里全部 token 的内容，用来数被改写的个数。 */
function mentionTokens(text: string): string[] {
  return [...text.matchAll(TOKEN_RE)].map((match) => (match[1] ?? "").trim());
}

/** 含 token 的行才需要处理：先在 SQL 里预筛，纯文本行不进内存。 */
function hasMention(column: SQLiteColumn) {
  return sql`${column} LIKE ${MENTION_PATTERN}`;
}

/** 单次迁移的运行上下文：目录按项目惰性取一次，计数累加。 */
class Migration {
  readonly report: AssetMentionMigrationReport = {
    projectsScanned: 0,
    fieldsRewritten: 0,
    tokensRewritten: 0,
    unresolved: 0,
    ambiguous: 0,
  };
  private catalog: AssetMentionCatalogItem[] | undefined;

  constructor(
    private readonly db: MuvkaDb,
    private readonly projectId: string,
  ) {}

  /** 目录只有第一个含 token 的字段才会查询。 */
  private catalogItems(): AssetMentionCatalogItem[] {
    this.catalog ??= assetMentionCatalog(this.db, this.projectId);
    return this.catalog;
  }

  /** 规范化一个字段；没有变化返回 null，有变化返回新文本并累计计数。 */
  rewrite(text: string, preferredIds?: ReadonlySet<string>): string | null {
    const result = canonicalizeAssetMentionTokens(
      text,
      this.catalogItems(),
      preferredIds ? { preferredIds } : {},
    );
    this.report.unresolved += result.unresolved.length;
    this.report.ambiguous += result.ambiguous.length;
    if (!result.changed) return null;
    const before = mentionTokens(text);
    const after = mentionTokens(result.text);
    this.report.fieldsRewritten += 1;
    this.report.tokensRewritten += after.filter((token, index) => token !== before[index]).length;
    return result.text;
  }
}

/**
 * 改写全部项目里的存量名称 token，按项目分批、每个项目一个事务；返回计数报告。
 *
 * 覆盖字段：资产说明与提示词、衍生资产提示词、分镜视觉提示词与视频描述里的字符串值、视频轨提示词、
 * 三类剧本 / 制作工作区正文。
 */
export function migrateAssetMentionIds(db: MuvkaDb): AssetMentionMigrationReport {
  const total: AssetMentionMigrationReport = {
    projectsScanned: 0,
    fieldsRewritten: 0,
    tokensRewritten: 0,
    unresolved: 0,
    ambiguous: 0,
  };
  for (const { id: projectId } of db.select({ id: projects.id }).from(projects).all()) {
    const migration = new Migration(db, projectId);
    db.transaction((tx) => {
      const scoped = tx as unknown as MuvkaDb;
      rewriteAssets(scoped, projectId, migration);
      rewriteStoryboards(scoped, projectId, migration);
      rewriteTracks(scoped, projectId, migration);
      rewriteDocuments(scoped, projectId, migration);
    });
    total.projectsScanned += 1;
    total.fieldsRewritten += migration.report.fieldsRewritten;
    total.tokensRewritten += migration.report.tokensRewritten;
    total.unresolved += migration.report.unresolved;
    total.ambiguous += migration.report.ambiguous;
  }
  return total;
}

/** 底资产与衍生资产：说明与提示词。 */
function rewriteAssets(db: MuvkaDb, projectId: string, migration: Migration): void {
  const rows = db
    .select({ id: assets.id, description: assets.description, prompt: assets.prompt })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        sql`(${hasMention(assets.description)} OR ${hasMention(assets.prompt)})`,
      ),
    )
    .all();
  for (const row of rows) {
    const description = migration.rewrite(row.description);
    const prompt = migration.rewrite(row.prompt);
    const patch = {
      ...(description === null ? {} : { description }),
      ...(prompt === null ? {} : { prompt }),
    };
    if (Object.keys(patch).length > 0)
      db.update(assets).set(patch).where(eq(assets.id, row.id)).run();
  }
  const derived = db
    .select({ id: derivedAssets.id, prompt: derivedAssets.prompt })
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), hasMention(derivedAssets.prompt)))
    .all();
  for (const row of derived) {
    const prompt = migration.rewrite(row.prompt);
    if (prompt !== null) {
      db.update(derivedAssets).set({ prompt }).where(eq(derivedAssets.id, row.id)).run();
    }
  }
}

/** 分镜：视觉提示词加视频描述的字符串值；同名时优先落到该分镜已关联的资产。 */
function rewriteStoryboards(db: MuvkaDb, projectId: string, migration: Migration): void {
  const rows = db
    .select({
      id: storyboards.id,
      visualPrompt: storyboards.visualPrompt,
      videoDesc: storyboards.videoDesc,
    })
    .from(storyboards)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        sql`(${hasMention(storyboards.visualPrompt)} OR ${hasMention(storyboards.videoDesc)})`,
      ),
    )
    .all();
  for (const row of rows) {
    const preferred = new Set(
      db
        .select({ assetId: storyboardAssets.assetId })
        .from(storyboardAssets)
        .where(eq(storyboardAssets.storyboardId, row.id))
        .all()
        .map((link) => link.assetId),
    );
    const visualPrompt = migration.rewrite(row.visualPrompt, preferred);
    let videoDesc: Record<string, unknown> | null = null;
    const current = row.videoDesc as Record<string, unknown> | null;
    if (current && typeof current === "object" && !Array.isArray(current)) {
      const next: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(current)) {
        if (typeof value !== "string" || !value.includes("@[asset:")) continue;
        const rewritten = migration.rewrite(value, preferred);
        if (rewritten !== null) {
          next[key] = rewritten;
          videoDesc = next;
        }
      }
    }
    const patch = {
      ...(visualPrompt === null ? {} : { visualPrompt }),
      ...(videoDesc === null ? {} : { videoDesc }),
    };
    if (Object.keys(patch).length > 0) {
      db.update(storyboards).set(patch).where(eq(storyboards.id, row.id)).run();
    }
  }
}

/** 视频轨提示词：同名时优先落到该轨已选的参考资产。 */
function rewriteTracks(db: MuvkaDb, projectId: string, migration: Migration): void {
  const rows = db
    .select({ id: videoTracks.id, prompt: videoTracks.prompt })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), hasMention(videoTracks.prompt)))
    .all();
  for (const row of rows) {
    const preferred = new Set(
      db
        .select({ sourceId: videoTrackReferences.sourceId })
        .from(videoTrackReferences)
        .where(eq(videoTrackReferences.videoTrackId, row.id))
        .all()
        .map((reference) => reference.sourceId),
    );
    const prompt = migration.rewrite(row.prompt, preferred);
    if (prompt !== null)
      db.update(videoTracks).set({ prompt }).where(eq(videoTracks.id, row.id)).run();
  }
}

/** 项目级剧本工作区、分集剧本与分集制作工作区的正文。 */
function rewriteDocuments(db: MuvkaDb, projectId: string, migration: Migration): void {
  for (const row of db
    .select({ id: scriptWorkspaces.id, content: scriptWorkspaces.content })
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), hasMention(scriptWorkspaces.content)))
    .all()) {
    const content = migration.rewrite(row.content);
    if (content !== null) {
      db.update(scriptWorkspaces).set({ content }).where(eq(scriptWorkspaces.id, row.id)).run();
    }
  }
  for (const row of db
    .select({ id: scriptEpisodes.id, content: scriptEpisodes.content })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), hasMention(scriptEpisodes.content)))
    .all()) {
    const content = migration.rewrite(row.content);
    if (content !== null) {
      db.update(scriptEpisodes).set({ content }).where(eq(scriptEpisodes.id, row.id)).run();
    }
  }
  for (const row of db
    .select({ id: episodeProductionWorkspaces.id, content: episodeProductionWorkspaces.content })
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        hasMention(episodeProductionWorkspaces.content),
      ),
    )
    .all()) {
    const content = migration.rewrite(row.content);
    if (content !== null) {
      db.update(episodeProductionWorkspaces)
        .set({ content })
        .where(eq(episodeProductionWorkspaces.id, row.id))
        .run();
    }
  }
}
