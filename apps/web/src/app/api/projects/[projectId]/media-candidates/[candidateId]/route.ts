/**
 * 媒体候选的免确认选中入口（PATCH）：等价于「点一下候选就当选中」。
 *
 * 数据通道：候选条 → 本路由 → `selectMediaCandidate`（候选本身与选中投影的唯一 owner）。
 * 边界与取舍：本路由不读请求体，因此拿不到人工确认——只有门自动放行的候选能在这里选中；`warn` /
 * `unavailable` 的候选会返回 `visual_gate_confirmation_required`，需要走同级的 select 路由带上确认。
 * 鉴权：`requireProject`；候选与目标行都按 `projectId` 收窄，跨项目 id 查不到。
 * 输出：`{ candidate }`；错误：404 `candidate_not_found`、400 其余选中失败 code。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { deleteMediaCandidate, selectMediaCandidate } from "@/lib/server/mediaCandidates";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

const DeleteBody = z.object({ confirmed: z.literal(true) }).strict();

/**
 * 已确认的单张图片删除：requireProject 隔离项目，DeleteBody 拒绝隐式确认。
 * deleteMediaCandidate 的薄适配层；成功 {deleted:true}，无候选404、状态不允许409、请求无效400。
 * 只移除候选与当前投影，不创建任务或回收媒体字节；重复删除404且无副作用。
 */
export async function DELETE(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = DeleteBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  const { db } = serverContext();
  const result = deleteMediaCandidate(db, { projectId, candidateId });
  if ("error" in result) {
    return NextResponse.json(
      { error: result.error },
      {
        status: result.error === "candidate_not_found" ? 404 : 409,
      },
    );
  }
  return NextResponse.json(result);
}

/**
 * 选中一个媒体候选（不需要人工确认）。
 *
 * 鉴权：`requireProject`；命令层按项目查候选，查不到按 `candidate_not_found` 处理。
 * 输入：无请求体——这也是它无法承载「人工确认」的原因。
 * 输出：`{ candidate }`，已写 `selectedAt` 的行。
 * 错误：404 `candidate_not_found`；400 `candidate_not_selectable`、`visual_gate_confirmation_required`、
 * `candidate_visual_mismatch`、`selected_candidate_conflict`（都要用带确认的 select 路由重试）。
 * 副作用：在一个事务里取消同一目标其它候选的选中状态，并把文件路径投影到目标行；重复选中当前候选是
 * 幂等的，不重写 `selectedAt`。
 */
export async function PATCH(_req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const result = selectMediaCandidate(db, { projectId, candidateId });
  if ("error" in result) {
    const status = result.error === "candidate_not_found" ? 404 : 400;
    return NextResponse.json({ error: result.error }, { status });
  }
  return NextResponse.json({ candidate: result.candidate });
}
