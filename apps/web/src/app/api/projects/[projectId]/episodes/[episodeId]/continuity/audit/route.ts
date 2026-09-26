/**
 * 连续性审计的只读投影：把一集的确定性审计结果（聚合状态 + 全部 finding）回给连续性面板。
 *
 * 鉴权：路径参数先过 `RouteParams`，再 `requireProject`；审计本身只读，不改任何状态。
 * 边界：本路由不做判断，判断在 {@link auditEpisodeContinuity}；审计读不出来时返回单条
 * `continuity_audit_unavailable` 的 `unavailable` 结果——调用方必须按「不可用」处理，不得当成通过。
 * 输入：无请求体与查询参数。
 */
import { serverContext } from "@/lib/server/context";
import { auditEpisodeContinuity } from "@/lib/server/continuityAudit";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };

/** 路径参数校验；`strict` 让多余的参数也算非法输入。 */
const RouteParams = z
  .object({
    projectId: z.string().trim().min(1),
    episodeId: z.string().trim().min(1),
  })
  .strict();

/**
 * 读一集的连续性审计结果。
 *
 * 鉴权：`RouteParams` 不过返回 400 `invalid_input`；`requireProject` 不过返回 404 `not_found`。
 * 输出：`{ audit }`，含聚合状态与 findings；审计不可用时也是一条 finding，不是空结果。
 * 副作用：无；只读。
 */
export async function GET(_req: Request, ctx: Params) {
  const parsed = RouteParams.safeParse(await ctx.params);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { projectId, episodeId } = parsed.data;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const audit = auditEpisodeContinuity(serverContext().db, { projectId, episodeId });
  return NextResponse.json({ audit });
}
