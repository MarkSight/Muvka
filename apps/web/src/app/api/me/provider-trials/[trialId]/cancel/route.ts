/**
 * 取消一次进行中的试生成（模型参数设计 D-1212）。
 *
 * 鉴权与隔离：当前用户；非本人的、不存在的试生成 404 `not_found`。已终态 409 `trial_not_active`。
 * 语义：先取消任务中心里的任务；排队中的任务永远不会再被派发，所以由本路由直接把行结算为 `cancelled`；
 * 运行中的任务由 worker 收到中止信号后自己结算并删除半成品文件，响应里的 `state` 是此刻的行状态。
 * 成功 200 `{ state }`。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { getTrialForUser, settleTrial } from "@/lib/server/dataObjects/providerTrialCommands";
import { NextResponse } from "next/server";

export async function POST(_req: Request, ctx: { params: Promise<{ trialId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { trialId } = await ctx.params;
  const { db, taskCenter } = serverContext();

  const found = getTrialForUser(db, userId, trialId);
  if (!found.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const trial = found.value;
  if (trial.state !== "queued" && trial.state !== "running") {
    return NextResponse.json({ error: "trial_not_active" }, { status: 409 });
  }

  if (trial.taskId) taskCenter.cancel(trial.taskId);
  if (trial.state === "queued") {
    settleTrial(db, trial.id, { state: "cancelled", exchanges: [], omittedExchanges: 0 });
  }
  const after = getTrialForUser(db, userId, trialId);
  return NextResponse.json({ state: after.ok ? after.value.state : "cancelled" });
}
