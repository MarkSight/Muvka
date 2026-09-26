/**
 * 单行衍生资产的编辑入口：名称、提示词、用途，或把参考图重新对齐到基础资产。
 *
 * 数据通道：资产详情页的变体行 → 本路由 → `updateDerivedAsset`（`assetCommands`）。
 * 隔离：`requireProject`；衍生行与它的基础资产都按项目查。
 * 边界：字段校验与写入在 owner 里，本文件只处理 `resyncReference` 的取图优先级。
 */

import { serverContext } from "@/lib/server/context";
import { deleteDerivedAssets, updateDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

const PatchBody = z.object({
  name: z.string().optional(),
  prompt: z.string().optional(),
  usageScenario: z.string().optional(),
  tags: z.array(z.string()).optional(),
  /** 重新拉一次基础资产当前的图当本变体的参考图，用于基础资产被重画后重新对齐。 */
  resyncReference: z.boolean().optional(),
});

/**
 * 改一行衍生资产。
 *
 * 鉴权与隔离：`requireProject`；衍生行与基础资产都按项目查。
 * 输入：body 由 `PatchBody` 校验，字段都可选；`resyncReference` 不是表字段，而是「重拉基础资产
 * 当前图」的动作开关。
 * 成功：`{derivedAsset}`；owner 失败时这里仍回 200 且值为 null，与基础资产 PATCH 同一形态。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；`resyncReference` 时衍生行或基础资产查不到
 * 返回 404 `not_found`。
 * 副作用与幂等：写一行 `derivedAssets`；`resyncReference` 把参考图指向「基础资产的生成图 → 参考图」
 * 里先有的那个，两者都为空则置 null。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const { resyncReference, ...fields } = parsed.data;
  const patch: Record<string, unknown> = { ...fields };

  if (resyncReference) {
    const row = db
      .select({ baseAssetId: derivedAssets.baseAssetId })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const base = db
      .select({ generated: assets.generatedImagePath, reference: assets.referenceImagePath })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
      .get();
    if (!base) return NextResponse.json({ error: "not_found" }, { status: 404 });
    patch.referenceImagePath = base.generated ?? base.reference ?? null;
  }

  const result = updateDerivedAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    derivedId,
    patch,
  );
  return NextResponse.json({ derivedAsset: result.ok ? result.value : null });
}
