/**
 * 媒体版本归档到项目：同一个端点承担「预览」与「提交」两步（C-008）。
 *
 * 数据通道：创建页/资产选择器 → 本路由 → `mediaMembershipCommands` 的预览与提交 → `mediaAssetMemberships`。
 * 边界：归档只加可见性关系（主版本一条，可选血缘若干），既不复制字节也不改版本行——媒体版本不可变
 * （D-026）；本路由不创建生成任务，也不搬动任何文件。
 * 不变量：
 *   1. 用量通过显式 membership 行挂接，版本行内部不记「属于哪个项目」，同一版本可被多个项目同时看到；
 *   2. 提交的幂等键是 `(scope, version)` 唯一对，重放返回 `reused: true` 与同一个 `membershipId`；
 *   3. 目标项目与版本都先过归属/可见性校验，他人的、已删的与不存在的统一 404，越权探测拿不到区别。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（C-008）
 */

import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveProjectCreationScopeForUser } from "@/lib/server/creationScopeGuard";
import {
  commitArchiveToProject,
  previewArchiveToProject,
} from "@/lib/server/dataObjects/mediaMembershipCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  type MarkArtLandDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ id: string }> };

const CopyToProjectBodySchema = z
  .object({
    targetProjectId: z.string().min(1).max(128),
    // 只作客户端关联（与线程集合路由同一口径）：去重靠 `(scope, version)` 唯一对，
    // `requestId` 本身不幂等任何东西。
    requestId: z.string().min(1).max(128).optional(),
    /** 为真时把血缘版本（同请求用到的兄弟输入，只查一层）一起挂到目标项目，缺省为假。 */
    includeLineage: z.boolean().optional(),
    /** 只有显式 `true` 才写 membership 行；缺省或 `false` 是只读预览。 */
    confirm: z.boolean().optional(),
  })
  .strict();

/**
 * 归档前先确认调用者看得见这个媒体版本：自己是 owner，或在某个有效作用域里有 active membership
 * ——本人的私人作用域，或项目未删且属于本人的项目作用域。
 *
 * 与 `media-versions/[id]` 的可见性判据同一口径；看不见与不存在都返回 false，由路由统一成 404，
 * 跨用户探测不出区别。只读，不改数据。
 */
function isMediaVersionVisibleToUser(
  db: MarkArtLandDb,
  userId: string,
  mediaVersionId: string,
): boolean {
  const version = db
    .select({ ownerUserId: mediaAssetVersions.ownerUserId })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, mediaVersionId))
    .get();
  if (!version) return false;
  if (version.ownerUserId === userId) return true;
  const memberships = db
    .select({
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
      ownerUserId: creationScopes.ownerUserId,
    })
    .from(mediaAssetMemberships)
    .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
    .where(
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaVersionId),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .all();
  return memberships.some((membership) => {
    if (membership.kind === "private") return membership.ownerUserId === userId;
    if (!membership.projectId) return false;
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(membership.projectId) as { user_id: string; deleted_at: number } | undefined;
    return project !== undefined && project.deleted_at === 0 && project.user_id === userId;
  });
}

/**
 * 把一个媒体版本归档到目标项目；不带 `confirm` 时只返回计划。
 *
 * 鉴权与隔离：当前用户；目标项目过 `resolveProjectCreationScopeForUser`（等价于 `requireProject`），
 * 版本过 {@link isMediaVersionVisibleToUser}，两者不可见都返回 404 `not_found`。
 * 输入：body 为 `CopyToProjectBodySchema`（strict）；非法输入 400 `invalid_input` 并带 `fields`。
 * 成功返回：预览为 `{ preview }`（含 `newMembership`、`noByteCopy: true`、`lineageVersionIds`）；
 * 提交为 `{ commit }`（含 `membershipId`、`reused`、`lineageCommitted`）。
 * 副作用：只有提交写 `mediaAssetMemberships`，按 `(scope, version)` 唯一对幂等，重放不重复写。
 * 本 handler 只做鉴权、解析与转发，业务在 {@link previewArchiveToProject} / {@link commitArchiveToProject}。
 */
export async function POST(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const parsed = CopyToProjectBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const { targetProjectId, includeLineage = false, confirm = false } = parsed.data;

  // 先授权目标项目（等价于 requireProject）：他人的、已删的与不存在的目标项目都读作 404，
  // 与资产的项目标签页同一规则（该设计文档 D-004）。
  const guard = resolveProjectCreationScopeForUser(db, userId, targetProjectId);
  if (!guard.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // 版本必须在计划或提交之前对调用者可见；他人的版本读作不存在，不返回 403。
  if (!isMediaVersionVisibleToUser(db, userId, id)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (!confirm) {
    // C-008 的预览步：只读计划，一行 membership 都不写。
    const preview = previewArchiveToProject(db, {
      mediaVersionId: id,
      targetProjectId,
      includeLineage,
    });
    if (!preview.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ preview: preview.preview });
  }

  // 提交步：由 `(scope, version)` 唯一对保证幂等——重放已提交的归档返回 reused=true 与同一个 membershipId。
  const commit = commitArchiveToProject(db, {
    mediaVersionId: id,
    targetProjectId,
    includeLineage,
  });
  if (!commit.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ commit: commit.commit });
}
