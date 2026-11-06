/**
 * 继续一次失败或被取消的拉片（D-807）：换新画面任务，worker 从 checkpoint 续跑。
 *
 * 鉴权与隔离：`requireProject`；他人项目与不存在 404。
 * 错误：409 `breakdown_not_resumable`（只有 failed / cancelled 可继续，并发的第二次继续也落在这里）。
 * 副作用：只建（或复用）一个 `reference_breakdown` 任务并把拉片挂回 `queued`；参数与已完成段保持不变。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须保留
 * `createOrReuseActive` 与 `assertTaskEntrypoint`。
 */
import { serverContext } from "@/lib/server/context";
import { attachBreakdownTask } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { getReferenceBreakdown } from "@/lib/server/referenceBreakdownView";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { NextResponse } from "next/server";
import { breakdownFailure } from "../../contract";

type Params = { params: Promise<{ projectId: string; breakdownId: string }> };

/** 输出：`202 { taskId }`。 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, breakdownId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const view = getReferenceBreakdown(db, projectId, breakdownId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { state } = view.breakdown;
  if (state !== "failed" && state !== "cancelled") {
    return NextResponse.json({ error: "breakdown_not_resumable" }, { status: 409 });
  }

  assertTaskEntrypoint("reference_breakdown", "page_route");
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "reference_breakdown",
    relatedObject: { kind: "reference_breakdown", id: breakdownId },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Reference breakdown: ${view.breakdown.title}`,
    payload: { desc: { key: "reference_breakdown", params: {} } },
  });
  const attached = attachBreakdownTask(db, { projectId, breakdownId, taskId: task.task.id });
  if (!attached.ok) {
    // 命令层的 compare-and-swap 拒绝（另一次继续抢先）：新建的任务没有归属，取消掉。
    if (!task.reused) taskCenter.cancel(task.task.id);
    const failure = breakdownFailure(attached);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  return NextResponse.json({ taskId: task.task.id }, { status: 202 });
}
