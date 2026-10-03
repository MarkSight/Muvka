/**
 * 资产引用反查入口：查一个资产（或衍生资产）被哪些剧集、分镜、视频轨引用。
 *
 * 数据通道：`assetReverseLookup` 按三张 join 表聚合、按剧集分组 → 本路由 → 资产库的引用面板。
 * 隔离：`requireProject` 先挡项目可见性；将其可信 userId 传给反查 owner，仅保留同用户可见项目
 * 的跨项目引用（见 `assetReverseLookup` 文件头的不变量 2）。
 * 边界：只读，不修 join 行，也不判定引用该不该存在。
 */

import { resolveAssetReferences } from "@/lib/server/assetReverseLookup";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string }> };

/** 反查的 query：目标资产 id 与类型，两者都必填。 */
const Query = z.object({
  assetId: z.string().min(1),
  assetKind: z.enum(["asset", "derived_asset"]),
});

/**
 * 反查一个资产的引用关系，按剧集分组。
 *
 * 鉴权与隔离：`requireProject`；目标、关系和展示信息限制在当前用户未删除的项目域，结果可以带
 * 同用户别的项目的引用（`cross_project` 状态）。
 * 输入：query 由 `Query` 校验：`assetId` 非空，`assetKind` 取 `asset` 或 `derived_asset`。
 * 成功：`{found: true, byEpisode}`；`found: false` 表示资产根本不存在，与「存在但没有引用」不同，
 * 后者返回空的分组列表，两者都是 200。
 * 错误：参数不合法 400 `invalid_input`（带 `fields`）；owner 抛错时 500 `lookup_failed`。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const parsed = Query.safeParse({
    assetId: url.searchParams.get("assetId"),
    assetKind: url.searchParams.get("assetKind"),
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  try {
    // `found: false`（资产不存在）是合法的 200 答案，与「确认没有任何引用」不是一回事。
    // 读库抛错则是真失败，绝不能吞成空列表。
    const result = resolveAssetReferences(db, {
      projectId,
      userId: project.userId,
      ...parsed.data,
    });
    return NextResponse.json(result);
  } catch {
    return NextResponse.json({ error: "lookup_failed" }, { status: 500 });
  }
}
