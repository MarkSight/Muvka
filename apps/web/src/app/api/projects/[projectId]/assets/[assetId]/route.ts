/**
 * 单个资产的行操作：改字段（PATCH）与删除（DELETE）。
 *
 * 数据通道：资产详情页 → 本路由 → `assetCommands` 的 `updateAsset` / `deleteAssets`。
 * 隔离：`requireProject`；更新与删除都按 `projectId + assetId` 定位，别的项目的资产改不到删不掉。
 * 边界：级联清理（派生行、关联行、活动任务）都在 `deleteAssetRows` 里，本文件只补项目边界。
 * 被 `apps/web/src/lib/server/mediaMutationArchitecture.test.ts` 按源码文本扫描：UI、画布与 agent
 * 的删除都必须经过 `deleteAssets` 这一个入口。
 */

import { serverContext } from "@/lib/server/context";
import { deleteAssets, updateAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, normalizeStoredRef } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/** 允许改的字段；`id`/`projectId`/`createdAt` 不在其中，行的身份与归属改不掉。 */
const PatchBody = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  referenceImagePath: z.string().nullable().optional(),
  voiceId: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
});

/**
 * 改一行资产的字段。
 *
 * 鉴权与隔离：`requireProject`；更新按项目定位。
 * 输入：body 由 `PatchBody` 校验，全部字段可选。
 * 成功：`{asset}`；owner 失败时这里仍然回 200 且 `asset` 为 null，调用方必须自己判空。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；`referenceImagePath` 不是合法本地引用时
 * 400 `invalid_local_ref`。
 * 副作用与幂等：写一行 `assets`；patch 与现值相同时 owner 不写库。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const patch = { ...parsed.data };
  if ("referenceImagePath" in patch) {
    try {
      patch.referenceImagePath = normalizeStoredRef(patch.referenceImagePath);
    } catch {
      return NextResponse.json({ error: "invalid_local_ref" }, { status: 400 });
    }
  }
  const result = updateAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    assetId,
    patch,
  );
  return NextResponse.json({ asset: result.ok ? result.value : null });
}

/**
 * 删一个资产。
 *
 * 鉴权与隔离：`requireProject`；删除按项目定位。
 * 输入：无 body，目标在路径参数 `assetId`。
 * 成功：`{ok: true, count}`；`count` 为 0 表示本项目里没有这个 id，同样算成功。
 * 错误：项目不可见 404 `not_found`；owner 失败也被压成 `count: 0`，不单独报错。
 * 副作用：级联删派生资产、剧集/分镜关联行，并取消指向它的活动任务（`deleteAssetRows` 负责）。
 * 注意：`ok` 恒为 true，别拿它判断是否真的删到了行——看 `count`。
 */
export async function DELETE(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const result = deleteAssets(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    [assetId],
    taskCenter,
  );
  return NextResponse.json({ ok: true, count: result.ok ? result.value.count : 0 });
}
