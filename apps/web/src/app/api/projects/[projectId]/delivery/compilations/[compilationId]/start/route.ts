/**
 * 启动合集装配：把 preview 合集交给一条 `delivery_assembly`（series 变体）任务。
 *
 * 数据通道：合集面板「装配合集」→ 本路由 → `submitSeriesAssembly`（建 / 复用任务 + `startDeliveryCompilation`）
 * → worker 拼接各集成片。本层不写业务行（INV-4）。
 * 隔离：`requireProject`；合集按项目定位，别的项目 404。
 * 成功：已成功且未过期的合集 → 200 `{compilationId, outputCandidateId, reused: true}`，不建任务；否则 202 标准任务提交结构
 * （`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`），任务活动中再次启动复用同一任务。
 * 错误：404 `not_found`；409 `series_blocked`（带 `missingEpisodeIds`，项目里还有集不在合集内）/ `compilation_stale`
 * （成员成片已变，需新建合集）/ `invalid_transition` / `already_exists`；命令失败时刚建的任务立即取消。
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

  const { compilation, stale, effectiveStatus } = snapshot.value;
  if (!stale && effectiveStatus === "succeeded" && compilation.outputCandidateId)
    return NextResponse.json({
      compilationId: compilation.id,
      outputCandidateId: compilation.outputCandidateId,
      reused: true,
    });

  const submitted = submitSeriesAssembly(db, taskCenter, context, snapshot.value, "start");
  if (!submitted.ok) return compilationFailureResponse(submitted.failure);
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, submitted.result);
  return NextResponse.json(submission, { status: 202 });
}
