/**
 * 手工造变体：在基础资产下新建一行衍生资产（服装、表情、受伤、年龄、时辰、破损、姿势等）。
 *
 * 数据通道：资产详情页的新建变体动作 → 本路由 → `deriveAsset`（`assetCommands`）写一行
 * `derivedAssets`。
 * 隔离：`requireProject`；基础资产按 `projectId + assetId` 读，别的项目的资产按不存在处理。
 * 边界：只建行，不排队生成——生成由调用方随后走 `assets/generate`。三个一键模板路由则会顺手入队。
 */

import { serverContext } from "@/lib/server/context";
import { deriveAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/** `kind` 是变体的分类键，参与去重；展示名由 `name` 给，两者互不相干。 */
const Body = z.object({
  kind: z.enum([
    "outfit",
    "expression",
    "injured",
    "age",
    "time_of_day",
    "damaged",
    "pose",
    "other",
  ]),
  name: z.string().min(1),
  prompt: z.string().default(""),
  usageScenario: z.string().default(""),
});

/**
 * 建一行衍生资产。
 *
 * 鉴权与隔离：`requireProject`；基础资产只在当前项目里查。
 * 输入：body 由 `Body` 校验：`kind` 取 8 种变体类型，`name` 非空，`prompt`/`usageScenario`
 * 缺省空串。
 * 成功：`{derivedAsset}`。
 * 错误：参数不合法 400 `invalid_input`（带 `fields`）；基础资产不存在 404 `base_asset_not_found`；
 * owner 失败时 `invalid_relation` 映射 404，其余 400，body 为 `{error: code}`。
 * 副作用与幂等：写一行 `derivedAssets`；去重键是「项目 + 基础资产 + kind + name」，命中直接复用原行
 * （响应里看不出是新建还是复用）。`prompt` 为空时继承基础资产的提示词，参考图优先取基础资产的生成图，
 * 让变体和本体对得上。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  if (!base) return NextResponse.json({ error: "base_asset_not_found" }, { status: 404 });

  const result = deriveAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      baseAssetId: assetId,
      ...parsed.data,
      // 变体继承基础资产的身份提示词，一致性才保得住。
      prompt: parsed.data.prompt || base.prompt,
      referenceImagePath: base.generatedImagePath ?? base.referenceImagePath,
    },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "invalid_relation" ? 404 : 400 },
    );
  return NextResponse.json({ derivedAsset: result.value });
}
