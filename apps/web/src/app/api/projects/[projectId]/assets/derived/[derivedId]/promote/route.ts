/**
 * 把衍生资产的生成图提升为基础资产的主图（某个变体比本体更好时用）。
 *
 * 数据通道：变体行的「设为主图」→ 本路由 → `promoteDerivedAsset`（`assetCommands`）。
 * 隔离：`requireProject`；衍生行与基础资产都按项目校验。
 * 边界：只把图路径与状态写回基础资产，不删变体行——提升可重复、也可被后续提升覆盖。
 */

import { serverContext } from "@/lib/server/context";
import { promoteDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

/**
 * 提升一行变体：把它的生成图写回基础资产当主图。
 *
 * 鉴权与隔离：`requireProject`；基础资产由 owner 按项目校验。
 * 输入：不读 body，目标在路径参数 `derivedId`。
 * 成功：`{ok: true, baseAssetId}`。
 * 错误：衍生行或基础资产不存在 404 `not_found`；变体还没有生成图 400
 * `variation_not_generated`（owner 的 `invalid_transition` 对外的说法）。
 * 副作用与幂等：经 `updateAsset` 落基础资产，同一张图重复提升幂等（patch 无变化时不写库）。
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const result = promoteDerivedAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    derivedId,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code === "invalid_transition" ? "variation_not_generated" : result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true, baseAssetId: result.value.baseAssetId });
}
