/**
 * 候选回填入口：把同一分集里另一条轨上已成功的候选复制成目标轨的候选。
 *
 * 边界：本层不复制媒体字节，只挂一条指向同一文件的候选行；判定与写入都在
 * `dataObjects/trackCommands.backfillCandidate`。被 `route.test.ts` 按源码文本扫描：必须仍走
 * 项目作用域的 `backfillCandidate`，并保留 `result.code` 的错误透出。
 * 鉴权与隔离：`requireProject`；命令层再按 `projectId` 复查目标轨、源候选与源轨，跨项目按
 * `invalid_relation` 或 `candidate_not_backfillable` 拒绝。
 */
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { backfillCandidate } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ sourceCandidateId: z.string().min(1) });

/**
 * 把源候选回填到目标轨。
 *
 * 输入：body 为上方 `Body`；`trackId` 取自路径。
 * 输出：`{candidate, warning}`——`warning` 在源轨与目标轨画幅（或分辨率）不一致时给一句提示文本，
 * 一致时字段缺省，前端按「可以无视的提示」处理。
 * 错误：404 `not_found`（项目不可见或目标轨不存在）；400 `invalid_input`（body 缺 `sourceCandidateId`）、
 * `invalid_relation`（源候选不属于本项目）、`candidate_not_backfillable`（源候选不在同一分集，或源候选
 * 未成功、没有媒体文件）；状态码由 {@link domainErrorStatus} 决定。
 * 副作用：插入一条候选行（复用同一份媒体文件路径）；不建任务、不调 provider。
 * 幂等：按「目标轨 + 源候选」判重，已有同一来源的候选时原样返回既有行；operationId 用
 * `backfill:{trackId}:{sourceCandidateId}` 拼出，同一对 id 的重复请求共享这个键。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = backfillCandidate(
    serverContext().db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: `backfill:${trackId}:${parsed.data.sourceCandidateId}`,
    },
    trackId,
    parsed.data.sourceCandidateId,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  return NextResponse.json(result.value);
}
