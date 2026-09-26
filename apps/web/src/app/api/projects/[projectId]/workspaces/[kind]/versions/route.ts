/**
 * 工作区版本历史的只读出口（分集剧本与广告域工作区共用），消费者是 `components/ad/*` 等面板。
 *
 * 数据通道：`versionSnapshots`（`documentCommands` 等命令层在覆盖前追加）→ 本模块 → 版本列表。
 * `dataObjects/ownership.ts` 把本文件登记为 `version_records` 聚合（表 `versionSnapshots`，只追加）的
 * 查询 owner，所以这里只读、不写。
 * 边界：`kind` 不限于 `[kind]/route.ts` 的三个脚本种类——广告域的工作区种类也走这里，因此本模块不做
 * kind 白名单，未知 kind 只会查到空列表。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { versionSnapshots } from "@markartland/db";
import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; kind: string }> };

/**
 * 读一个工作区的版本快照，按版本号倒序取最近 50 条。
 *
 * 鉴权与隔离：`requireProject`；查询按 `projectId` 与 `objectKind = workspace:<kind>` 过滤，
 * 别家项目的快照不可见。
 * 输出：`{ versions }`；未知 kind 或没有快照时是空数组，不是错误。
 * 错误：项目不可见 404 `not_found`。
 * 副作用：无。上限 50 是展示约束，不是分页入口——更早的版本当前取不到。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId, kind } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db
    .select()
    .from(versionSnapshots)
    .where(
      and(
        eq(versionSnapshots.projectId, projectId),
        eq(versionSnapshots.objectKind, `workspace:${kind}`),
      ),
    )
    .orderBy(desc(versionSnapshots.version))
    .limit(50)
    .all();
  return NextResponse.json({ versions: rows });
}
