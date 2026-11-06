/**
 * 「作为参考」：把拉片镜头映射到某一集的分镜，只生成待处理建议，不改分镜（D-806 / D-807）。
 *
 * 数据通道：拉片报告页 → 本路由 → `createStoryboardSuggestions`（单事务写建议表）。分镜值只在用户采纳时
 * 经 `storyboard-suggestions/resolve` 与 `applyStoryboardEdit` 写入，本路由不新增分镜写路径。
 * 鉴权与隔离：`requireProject`；他人项目与不存在 404。
 * 输入：{@link ApplyBreakdownBody}。输出：`201 { created, superseded, skipped }`。
 * 错误：400 `invalid_input`；409 `breakdown_not_ready`（还没有镜头）、409 `suggestion_storyboard_mismatch`
 * （分镜不在该集或不属于本项目）、409 `suggestion_shot_mismatch`（镜头不属于这次拉片）。
 * 幂等：同一分镜已有待处理建议时旧建议被替代，重复提交不会堆出多条待处理建议。
 */
import { serverContext } from "@/lib/server/context";
import { createStoryboardSuggestions } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { requireProject } from "@/lib/server/guard";
import { getReferenceBreakdown } from "@/lib/server/referenceBreakdownView";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { ApplyBreakdownBody, breakdownFailure } from "../../contract";

type Params = { params: Promise<{ projectId: string; breakdownId: string }> };

export async function POST(req: Request, ctx: Params) {
  const { projectId, breakdownId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = ApplyBreakdownBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const view = getReferenceBreakdown(db, projectId, breakdownId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (view.shots.length === 0) {
    return NextResponse.json({ error: "breakdown_not_ready" }, { status: 409 });
  }

  const result = createStoryboardSuggestions(db, {
    projectId,
    breakdownId,
    scriptEpisodeId: parsed.data.scriptEpisodeId,
    mapping: parsed.data.mapping,
    fields: parsed.data.fields,
  });
  if (!result.ok) {
    const failure = breakdownFailure(result);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  return NextResponse.json(result.value, { status: 201 });
}
