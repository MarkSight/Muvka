/**
 * 取消合集装配：合集转 cancelled，并取消它持有的排队 / 运行中的任务。
 *
 * 数据通道：合集面板「取消」→ 本路由 → `cancelDeliveryCompilation` + `TaskCenter.cancel`。
 * 隔离：`requireProject`；合集按项目定位，别的项目 404。preview 合集没有任务，只改合集；重复取消幂等。
 * 成功：合集快照。错误：404 `not_found`；409 `invalid_transition`（已成功或已过期的合集不可取消）。
 */
import { serverContext } from "@/lib/server/context";
import {
  cancelDeliveryCompilation,
  getDeliveryCompilation,
} from "@/lib/server/deliveryCompilation";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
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
  const before = getDeliveryCompilation(db, context, compilationId);
  if (!before.ok) return domainFailureResponse(before);
  const result = cancelDeliveryCompilation(db, context, compilationId);
  if (!result.ok) return domainFailureResponse(result);
  const { status, taskId } = before.value.compilation;
  if (taskId && (status === "queued" || status === "running")) taskCenter.cancel(taskId);
  return NextResponse.json(result.value);
}
