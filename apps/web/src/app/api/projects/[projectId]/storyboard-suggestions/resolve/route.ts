/**
 * 批量采纳 / 忽略分镜参考建议（D-806 / D-807）：整批一个事务，全成或全不成。
 *
 * 数据通道：分镜表的建议 popover 或批量确认对话框 → 本路由 → 逐条 `resolveStoryboardSuggestion`
 * → `applyStoryboardEdit`（采纳只写所选字段，不新增分镜写路径，不重置提示词状态）。
 * 鉴权与隔离：`requireProject`；他人项目 404。
 * 输入：{@link ResolveSuggestionsBody}（≤ 200 条，同一建议只出现一次）。输出：`{ results: [{ suggestionId, previous }] }`，
 * `previous` 是采纳前一刻的分镜值（撤销用）。
 * 错误：400 `invalid_input`；404 `suggestion_not_found`；409 `suggestion_not_pending`、
 * 409 `suggestion_storyboard_mismatch`；422 `suggestion_edit_rejected`（分镜写入 owner 拒绝）。
 * 副作用：任何一条失败，此前各条的分镜写入与建议状态一并回滚；成功后广播分镜变更。
 */
import { serverContext } from "@/lib/server/context";
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import { resolveStoryboardSuggestion } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { requireProject } from "@/lib/server/guard";
import { publishProjectChanges } from "@/lib/server/projectChangeEvents";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import type { ProjectChange } from "@muvka/shared";
import { NextResponse } from "next/server";
import { ResolveSuggestionsBody, breakdownFailure } from "../../breakdowns/contract";

/** 用异常让整个批量事务回滚，同时把第一条失败带出事务外。 */
class BatchRejected extends Error {
  constructor(readonly failure: DomainFailure) {
    super("suggestion batch rejected");
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = ResolveSuggestionsBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const changes: ProjectChange[] = [];
  try {
    const results = db.transaction((tx) =>
      parsed.data.items.map((item) => {
        const result = resolveStoryboardSuggestion(tx, { projectId, ...item });
        if (!result.ok) throw new BatchRejected(result);
        changes.push(...result.changes);
        return { suggestionId: item.suggestionId, previous: result.value.previous };
      }),
    );
    publishProjectChanges({ projectId, changes });
    return NextResponse.json({ results });
  } catch (error) {
    if (!(error instanceof BatchRejected)) throw error;
    const failure = breakdownFailure(error.failure);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
}
