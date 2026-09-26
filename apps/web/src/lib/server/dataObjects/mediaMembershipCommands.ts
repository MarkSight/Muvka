/**
 * 媒体版本的可见性查询与跨范围归档：会话/私人/项目三个标签页的列表，以及归档预览与提交。
 *
 * 数据通道：媒体库页面与检查器 → 本模块 → `mediaAssetMemberships`（可见性关系）+ `mediaAssetVersions`
 * 元数据；归档只用 `ensureScopeMembership` 加 membership，绝不复制字节。
 * 边界：本模块不做 HTTP 鉴权；`listProjectMediaVersions`/归档的调用方必须先 `requireProject`。
 * DTO 只暴露不透明版本 id 与技术元数据——Data Root 路径、provider URL、hash 当位置用，都留在服务端。
 * 不变量：
 *   1. 可见性 = active membership；归档是加一条项目 membership（+ 血缘），原来的私人 membership 不动；
 *   2. 列表游标是 `<createdAt>:<id>` 复合比较，同一毫秒多行也不会漏或重；
 *   3. 归档到项目只增加可见范围，不搬字节、不改版本行。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件只写 `mediaAssetMemberships`（经 `ensureScopeMembership`），注释里不得出现调用形态的表写入。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-008/D-014/D-023）
 */
import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ensureScopeMembership } from "./mediaVersionCommands.js";

/** 媒体库的标签页：某个会话内产出、用户私人空间、某个项目。 */
export type MediaAssetTab = "session" | "private" | "project";

/** 列表里的版本摘要：只带前端渲染需要的元数据，不含路径与 URL。 */
export interface MediaVersionSummaryDto {
  id: string;
  mediaKind: string;
  /** MIME 类型。 */
  mediaType: string;
  /** 字节数。 */
  byteLength: number;
  width: number | null;
  height: number | null;
  /** 时长，单位 ms；图片为 null。 */
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  /** 创建时刻，epoch ms。 */
  createdAt: number;
  /** 这条可见性来自哪里（如 `archive`、`archive_lineage`）；没有 membership 上下文时为 null。 */
  sourceKind: string | null;
  /** 上传时的原始文件名；生成产物为 null（界面用 `mediaType` 兜底显示）。 */
  displayName: string | null;
}

/** 一页版本；`nextCursor` 为 null 表示没有下一页。 */
export interface MediaVersionPage {
  items: MediaVersionSummaryDto[];
  nextCursor: string | null;
}

/** 把版本行转成列表 DTO；`sourceKind` 由调用方从 join 到的 membership 行取。 */
export function toMediaVersionSummaryDto(
  version: typeof mediaAssetVersions.$inferSelect,
  sourceKind: string | null,
): MediaVersionSummaryDto {
  return {
    id: version.id,
    mediaKind: version.mediaKind,
    mediaType: version.mediaType,
    byteLength: version.byteLength,
    width: version.width,
    height: version.height,
    durationMs: version.durationMs,
    fps: version.fps,
    hasAudioTrack: version.audioCodec !== null || version.audioSampleRateHz !== null,
    createdAt: version.createdAt,
    sourceKind,
    displayName: version.displayName,
  };
}

/**
 * 解析列表游标 `<createdAt>:<id>`；形状不对、时间戳非安全非负整数或 id 为空返回 null。
 *
 * 调用方遇到 null 时按「无法解析」处理（列表退化为空页，不报错）。
 */
function decodeVersionCursor(cursor: string): { createdAt: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0) return null;
  const createdAt = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id) return null;
  return { createdAt, id };
}

/** 把一行的「创建时间 + id」编成游标；解析规则见 {@link decodeVersionCursor}。 */
function encodeVersionCursor(version: { createdAt: number; id: string }): string {
  return `${version.createdAt}:${version.id}`;
}

/** 每页默认条数；单次上限 100，见各列表函数。 */
const PAGE_LIMIT_DEFAULT = 40;

/** 私人标签页：当前用户私有范围里的 active membership，按创建时间倒序。 */
export function listPrivateMediaVersions(
  db: MarkArtLandDb,
  input: { userId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const privateScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, input.userId)))
    .get();
  if (!privateScope) return { items: [], nextCursor: null };
  return listScopeMediaVersionsPage(db, {
    scopeId: privateScope.id,
    cursor: input.cursor,
    limit,
    mediaKind: input.mediaKind,
  });
}

/** 项目标签页：某个已授权项目范围里的 active membership；`projectId` 的鉴权由调用方完成。 */
export function listProjectMediaVersions(
  db: MarkArtLandDb,
  input: { projectId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.projectId)))
    .get();
  if (!scope) return { items: [], nextCursor: null };
  return listScopeMediaVersionsPage(db, {
    scopeId: scope.id,
    cursor: input.cursor,
    limit,
    mediaKind: input.mediaKind,
  });
}

/**
 * 会话标签页：某个创建会话里产出（`ready` 输出）的版本，按创建时间倒序。
 *
 * 这条路径不要求 membership——会话内产出天然可见；`sourceKind` 取本项目/私人范围上的 membership
 * （左连，可能为 null）。游标解不开时忽略游标，返回第一页。
 */
export function listThreadMediaVersions(
  db: MarkArtLandDb,
  input: { threadId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const cursorConditions = input.cursor
    ? (() => {
        const decoded = decodeVersionCursor(input.cursor);
        if (!decoded) return [];
        return [
          sql`(${mediaAssetVersions.createdAt} < ${decoded.createdAt} OR (${mediaAssetVersions.createdAt} = ${decoded.createdAt} AND ${mediaAssetVersions.id} < ${decoded.id}))`,
        ];
      })()
    : [];
  const rows = db
    .select({ version: mediaAssetVersions, sourceKind: mediaAssetMemberships.sourceKind })
    .from(generationRequestOutputs)
    .innerJoin(generationRequests, eq(generationRequests.id, generationRequestOutputs.requestId))
    .innerJoin(
      mediaAssetVersions,
      eq(mediaAssetVersions.id, generationRequestOutputs.mediaVersionId),
    )
    .leftJoin(
      mediaAssetMemberships,
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaAssetVersions.id),
        eq(mediaAssetMemberships.scopeId, generationRequests.scopeId),
      ),
    )
    .where(
      and(
        eq(generationRequests.threadId, input.threadId),
        eq(generationRequestOutputs.state, "ready"),
        ...(input.mediaKind ? [eq(mediaAssetVersions.mediaKind, input.mediaKind)] : []),
        ...cursorConditions,
      ),
    )
    .orderBy(desc(mediaAssetVersions.createdAt), desc(mediaAssetVersions.id))
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toMediaVersionSummaryDto(row.version, row.sourceKind ?? null)),
    nextCursor:
      hasMore && last
        ? encodeVersionCursor({
            createdAt: last.version.createdAt,
            id: last.version.id,
          })
        : null,
  };
}

/**
 * 按范围列出 active membership 对应的版本（私人/项目两个标签页共用）。
 *
 * 游标解不开时返回空页（与私人/项目入口的返回值一致）；`limit + 1` 用于判断是否还有下一页。
 */
function listScopeMediaVersionsPage(
  db: MarkArtLandDb,
  input: { scopeId: string; cursor?: string; limit: number; mediaKind?: string },
): MediaVersionPage {
  const conditions = [
    eq(mediaAssetMemberships.scopeId, input.scopeId),
    eq(mediaAssetMemberships.state, "active"),
    ...(input.mediaKind ? [eq(mediaAssetVersions.mediaKind, input.mediaKind)] : []),
  ];
  if (input.cursor) {
    const decoded = decodeVersionCursor(input.cursor);
    if (!decoded) return { items: [], nextCursor: null };
    conditions.push(
      sql`(${mediaAssetVersions.createdAt} < ${decoded.createdAt} OR (${mediaAssetVersions.createdAt} = ${decoded.createdAt} AND ${mediaAssetVersions.id} < ${decoded.id}))`,
    );
  }
  const rows = db
    .select({ version: mediaAssetVersions, sourceKind: mediaAssetMemberships.sourceKind })
    .from(mediaAssetMemberships)
    .innerJoin(mediaAssetVersions, eq(mediaAssetVersions.id, mediaAssetMemberships.mediaVersionId))
    .where(and(...conditions))
    .orderBy(desc(mediaAssetVersions.createdAt), desc(mediaAssetVersions.id))
    .limit(input.limit + 1)
    .all();
  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toMediaVersionSummaryDto(row.version, row.sourceKind)),
    nextCursor:
      hasMore && last
        ? encodeVersionCursor({
            createdAt: last.version.createdAt,
            id: last.version.id,
          })
        : null,
  };
}

// ── 归档预览与提交（C-008） ────────────────────────────────────────────────

/** 归档预览：告诉检查器这一步会做什么，不改任何状态。 */
export interface ArchivePreview {
  mediaVersionId: string;
  targetProjectId: string;
  targetScopeId: string;
  /** true 表示目标项目范围还没有这条 membership，提交会新建。 */
  newMembership: boolean;
  /** 恒为 true：归档不复制字节，这是给前端的显式提示。 */
  noByteCopy: true;
  /** 随行归档的血缘版本 id；未勾选时为空数组。 */
  lineageVersionIds: string[];
}

/** 归档检查器预览步骤的只读计划；版本或项目范围不存在分别返回对应错误。 */
export function previewArchiveToProject(
  db: MarkArtLandDb,
  input: { mediaVersionId: string; targetProjectId: string; includeLineage: boolean },
):
  | { ok: true; preview: ArchivePreview }
  | { ok: false; kind: "version_not_found" | "project_scope_missing" } {
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const projectScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(
      and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.targetProjectId)),
    )
    .get();
  if (!projectScope) return { ok: false, kind: "project_scope_missing" };
  const lineageVersionIds = input.includeLineage
    ? listLineageVersionIds(db, input.mediaVersionId)
    : [];
  const existing = db
    .select({ id: mediaAssetMemberships.id })
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, projectScope.id),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  return {
    ok: true,
    preview: {
      mediaVersionId: input.mediaVersionId,
      targetProjectId: input.targetProjectId,
      targetScopeId: projectScope.id,
      newMembership: !existing,
      noByteCopy: true,
      lineageVersionIds,
    },
  };
}

/**
 * 找出血缘版本：把本版本当输入用掉的请求，它们用到的其他输入都算血缘（不含本版本自身）。
 *
 * 只查一层——即与它同请求的兄弟输入，不递归上溯。
 */
function listLineageVersionIds(db: MarkArtLandDb, mediaVersionId: string): string[] {
  // 拿本版本当输入的请求 → 这些请求的其他输入就是血缘。
  const consumedBy = db
    .select({ requestId: generationRequestInputs.requestId })
    .from(generationRequestInputs)
    .where(eq(generationRequestInputs.mediaVersionId, mediaVersionId))
    .all();
  const requestIds = [...new Set(consumedBy.map((row) => row.requestId))];
  if (requestIds.length === 0) return [];
  const siblings = db
    .select({ mediaVersionId: generationRequestInputs.mediaVersionId })
    .from(generationRequestInputs)
    .where(inArray(generationRequestInputs.requestId, requestIds))
    .all();
  return [...new Set(siblings.map((row) => row.mediaVersionId))].filter(
    (id) => id !== mediaVersionId,
  );
}

/** 归档提交的结果。 */
export interface ArchiveCommitResult {
  mediaVersionId: string;
  targetScopeId: string;
  membershipId: string;
  /** true 表示目标项目范围本来就有这条 membership，本次没新建。 */
  reused: boolean;
  /** 本次新增的血缘 membership 条数（已存在的、或建立失败的都不计）。 */
  lineageCommitted: number;
}

/**
 * 提交归档：建项目 membership（勾选血缘时一并建血缘 membership）。
 *
 * 私人范围的 membership 保持不动——归档是加一层可见性，不是搬移。
 * 血缘里单条建立失败不影响主版本的结果，也不计入 `lineageCommitted`。
 */
export function commitArchiveToProject(
  db: MarkArtLandDb,
  input: { mediaVersionId: string; targetProjectId: string; includeLineage: boolean },
):
  | { ok: true; commit: ArchiveCommitResult }
  | { ok: false; kind: "version_not_found" | "project_scope_missing" } {
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const projectScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(
      and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.targetProjectId)),
    )
    .get();
  if (!projectScope) return { ok: false, kind: "project_scope_missing" };
  const membership = ensureScopeMembership(db, {
    scopeId: projectScope.id,
    mediaVersionId: input.mediaVersionId,
    sourceKind: "archive",
    sourceId: input.mediaVersionId,
  });
  if (!membership.ok) return { ok: false, kind: "version_not_found" };
  let lineageCommitted = 0;
  if (input.includeLineage) {
    for (const lineageId of listLineageVersionIds(db, input.mediaVersionId)) {
      const result = ensureScopeMembership(db, {
        scopeId: projectScope.id,
        mediaVersionId: lineageId,
        sourceKind: "archive_lineage",
        sourceId: input.mediaVersionId,
      });
      if (result.ok && !result.reused) lineageCommitted++;
    }
  }
  return {
    ok: true,
    commit: {
      mediaVersionId: input.mediaVersionId,
      targetScopeId: projectScope.id,
      membershipId: membership.membershipId,
      reused: membership.reused,
      lineageCommitted,
    },
  };
}
