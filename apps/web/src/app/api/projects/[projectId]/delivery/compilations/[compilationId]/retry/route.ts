/**
 * 重试合集装配：失败或已取消的合集换绑一条新的 `delivery_assembly`（series 变体）任务，回到 queued。
 *
 * 数据通道与错误同 `start`，命令换成 `retryDeliveryCompilation`（清上次的输出、错误码与起止时间）。
 * 隔离：`requireProject`；合集按项目定位，别的项目 404。
 * 成功：202 标准任务提交结构。
 * 错误：404 `not_found`；409 `invalid_transition`（只有 failed / cancelled 可重试）/ `series_blocked`（带
 * `missingEpisodeIds`）/ `compilation_stale`；命令失败时刚建的任务立即取消。
 */
import { serverContext } from "@/lib/server/context";
import {
  compilationFailureResponse,
  submitSeriesAssembly,
} from "@/lib/server/deliveryAssemblyEntry";
import { getDeliveryCompilation } from "@/lib/server/deliveryCompilation";
import { requireProject } from "@/lib/server/guard";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; compilationId: string }> },
) {
  const { projectId, compilationId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const context = {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
  };
  const snapshot = getDeliveryCompilation(db, context, compilationId);
  if (!snapshot.ok) return compilationFailureResponse(snapshot);

  const submitted = submitSeriesAssembly(db, taskCenter, context, snapshot.value, "retry");
  if (!submitted.ok) return compilationFailureResponse(submitted.failure);
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, submitted.result);
  return NextResponse.json(submission, { status: 202 });
}
