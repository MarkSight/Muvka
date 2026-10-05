/**
 * 首页创作空间的资产列表与私人 membership 移除出口：会话产物 / 私人库 / 项目库共用列表读取，
 * 私人条目通过 DELETE 结束当前用户的 membership。
 *
 * 数据通道：首页资产面板 → 本模块（作用域与归属校验）→ `mediaMembershipCommands` 的三个列表
 * owner（按 membership 关系读 `mediaAssetVersions`）→ `MediaVersionPage` DTO。
 * 边界：响应就是 `MediaVersionPage`（`{ items, nextCursor }`），只有不透明的版本 id 与技术元数据
 * ——Data Root 物理路径、provider URL、当位置用的 hash 都不出服务端。归档预览/入库在
 * `/api/media-versions/[id]/copy-to-project`，不在本模块。
 * 隔离：全部按当前登录用户解析归属，客户端传入的 id 一律先过归属校验。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveProjectCreationScopeForUser } from "@/lib/server/creationScopeGuard";
import {
  getCreationThreadForUser,
  resolveCreationScope,
} from "@/lib/server/dataObjects/creationThreadCommands";
import {
  listPrivateMediaVersions,
  listProjectMediaVersions,
  listThreadMediaVersions,
} from "@/lib/server/dataObjects/mediaMembershipCommands";
import { removeScopeMembership } from "@/lib/server/dataObjects/mediaVersionCommands";
import { syncProjectProductionMedia } from "@/lib/server/dataObjects/projectProductionMedia";
import type { MarkArtLandDb } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

const AssetsQuerySchema = z.object({
  /** 可见性标签页：`session` 会话产物、`private` 私人库、`project` 项目库。 */
  tab: z.enum(["session", "private", "project"]),
  /** `tab=session` 必填；归属校验不通过按 404。 */
  threadId: z.string().min(1).max(128).optional(),
  /** `tab=project` 必填；归属校验不通过按 404。 */
  projectId: z.string().min(1).max(128).optional(),
  /** 上一页的 `nextCursor`，不透明字符串。 */
  cursor: z.string().min(1).max(256).optional(),
  /** 每页条数，1..100；省略时由列表 owner 用默认值 40。 */
  limit: z.coerce.number().int().min(1).max(100).optional(),
  mediaKind: z.enum(["image", "video", "audio"]).optional(),
});

const MEDIA_VERSION_ID_MAX_LENGTH = 128;
const RemovePrivateAssetBodySchema = z
  .object({ mediaVersionId: z.string().min(1).max(MEDIA_VERSION_ID_MAX_LENGTH) })
  .strict();

/**
 * 项目是否属于该用户且未删（统一 404 判据的一部分）。
 *
 * 直接用 raw SQL 读 `projects`：列表 owner 只暴露 DTO，这里只需要 `user_id` 与 `deleted_at` 两个
 * 判定列，不读整行也不改状态。
 */
function ownsLiveProject(db: MarkArtLandDb, userId: string, projectId: string): boolean {
  const row = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(projectId) as { user_id: string; deleted_at: number } | undefined;
  return !!row && row.deleted_at === 0 && row.user_id === userId;
}

/**
 * 按 `tab` 列出媒体版本。
 *
 * 鉴权与隔离：`currentUserId`，未登录 401 `unauthorized`；会话标签页走 owner 校验的
 * `getCreationThreadForUser`，项目标签页走 `resolveProjectCreationScopeForUser`，别家、已删与不存在
 * 的对象统一 404（不泄露存在性）。
 * 输入：query 由 `AssetsQuerySchema` 校验，含 `tab`、`threadId`、`projectId`、`cursor`、`limit`、
 * `mediaKind`。
 * 输出：`{ items, nextCursor }`（即 `MediaVersionPage` DTO）；`nextCursor` 为 null 表示没有下一页。
 * 错误：401 `unauthorized`；400 `invalid_input`（query 不合法附 `fields`；缺 `projectId` 或
 * `threadId` 时不带 `fields`）；404 `not_found`（对象不可见）。
 * 副作用：项目标签页仅首页（没有 `cursor`）会把该项目的生产图片同步进媒体成员关系
 * （`syncProjectProductionMedia`），其余只读。
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const parsed = AssetsQuerySchema.safeParse({
    tab: url.searchParams.get("tab") ?? undefined,
    threadId: url.searchParams.get("threadId") ?? undefined,
    projectId: url.searchParams.get("projectId") ?? undefined,
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    mediaKind: url.searchParams.get("mediaKind") ?? undefined,
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { tab, threadId, projectId, cursor, limit, mediaKind } = parsed.data;
  const { db } = serverContext();

  if (tab === "project") {
    if (!projectId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    // 等价于 requireProject：他人、已删、不存在的项目在碰任何 membership 行之前就统一读作 404
    // （D-004，统一 404）。
    let guard = resolveProjectCreationScopeForUser(db, userId, projectId);
    if (!guard.ok && ownsLiveProject(db, userId, projectId)) {
      // 从没在创作首页用过的项目还没有作用域行；项目所有者打开标签页时惰性建行，
      // 而不是永久返回 404。
      const created = resolveCreationScope(db, userId, { kind: "project", projectId });
      if (created.ok) guard = resolveProjectCreationScopeForUser(db, userId, projectId);
    }
    if (!guard.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    // 只在第一页做：把项目的生产图片补进这个标签页的成员关系里。
    if (!cursor) {
      syncProjectProductionMedia(db, { projectId, scopeId: guard.scope.id, ownerUserId: userId });
    }
    return NextResponse.json(listProjectMediaVersions(db, { projectId, cursor, limit, mediaKind }));
  }

  if (tab === "session") {
    if (!threadId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    // 带归属校验的会话读取：他人、不存在与已软删的会话都读作 404，跨用户探测不出东西。
    const thread = getCreationThreadForUser(db, userId, threadId);
    if (!thread.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json(listThreadMediaVersions(db, { threadId, cursor, limit, mediaKind }));
  }

  return NextResponse.json(listPrivateMediaVersions(db, { userId, cursor, limit, mediaKind }));
}

/**
 * 结束当前用户私人库中的一个 membership（D-015）：不删除媒体版本或 Data Root 字节。
 * scopeId 始终从登录用户解析，body 只接受 mediaVersionId；不存在或不属于该 private scope 的条目统一 404。
 * 私人 scope 不存在时由既有 resolver 惰性创建；这不会创建 membership，目标仍返回 404。
 */
export async function DELETE(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const parsed = RemovePrivateAssetBodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const scope = resolveCreationScope(db, userId, { kind: "private" });
  if (!scope.ok) return NextResponse.json({ error: "operation_failed" }, { status: 500 });

  const result = removeScopeMembership(db, {
    scopeId: scope.value.id,
    mediaVersionId: parsed.data.mediaVersionId,
  });
  if (!result.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ removed: result.removed });
}
