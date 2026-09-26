/**
 * 跨项目导入资产：把当前用户名下另一个项目里的一行资产复制到本项目。
 *
 * 数据通道：资产库的导入动作 → 本路由 → `importAsset`（`assetCommands`）。
 * 隔离：`requireProject` 查两次，目标项目与源项目都必须属于当前用户；源项目不可见回
 * 403 `forbidden`——源项目 id 由调用方给出，不是路径上的资源，所以刻意与 404 区分。
 * 边界：只复制资产行，刻意不带分集/分镜关联，副本在目标项目里从「未挂载」开始；媒体路径原样复用
 * （媒体路由按 data root 提供文件，与项目无关），不复制字节。
 */

import { serverContext } from "@/lib/server/context";
import { importAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 导入请求：源项目与源资产，两个都必填。 */
const Body = z.object({
  sourceProjectId: z.string().min(1),
  sourceAssetId: z.string().min(1),
});

/**
 * 把源项目的一行资产复制进当前项目。
 *
 * 鉴权与隔离：`requireProject`(目标) 与 `requireProject`(源) 都必须通过；源资产按
 * 「源项目 + 源资产 id」读，跨项目 id 取不到。
 * 输入：body 由 `Body` 校验。
 * 成功：`{asset}`——新行换新 id，清空 `relatedScriptIds`/`relatedStoryboardIds`，来源标为
 * `imported`。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；源项目不属于当前用户 403 `forbidden`；
 * 源资产不存在 404 `not_found`；owner 失败 400 `{error: code}`。
 * 副作用与幂等：写一行 `assets`；刻意不去重，每次调用都新建一行。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { sourceProjectId, sourceAssetId } = parsed.data;

  // 源项目也必须属于当前用户。
  const sourceProject = await requireProject(sourceProjectId);
  if (!sourceProject) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const { db } = serverContext();
  const source = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, sourceAssetId), eq(assets.projectId, sourceProjectId)))
    .get();
  if (!source) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = importAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    source,
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 400 });
  return NextResponse.json({ asset: result.value });
}
