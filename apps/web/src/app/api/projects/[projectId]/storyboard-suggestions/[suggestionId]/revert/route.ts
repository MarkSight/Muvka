/**
 * 撤销已采纳的分镜参考建议字段（D-806 / D-807；单条采纳后 toast 的 5 s 撤销窗口调用）。
 *
 * 数据通道：toast「撤销」→ 本路由 → `revertStoryboardSuggestion` → `applyStoryboardEdit`（恢复采纳前一刻的值）。
 * 鉴权与隔离：`requireProject`；他人项目 404。
 * 输入：{@link RevertSuggestionBody}。输出：`{ suggestion }`（字段与建议回到 `pending`）。
 * 错误：400 `invalid_input`；404 `suggestion_not_found`；409 `suggestion_revert_conflict`（字段未采纳、
 * 分镜值在采纳后被改过、或同分镜期间已有新的待处理建议——三种情况分镜都不改）。
 */
import { serverContext } from "@/lib/server/context";
import { revertStoryboardSuggestion } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { requireProject } from "@/lib/server/guard";
import { publishProjectChanges } from "@/lib/server/projectChangeEvents";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { RevertSuggestionBody, breakdownFailure } from "../../../breakdowns/contract";

type Params = { params: Promise<{ projectId: string; suggestionId: string }> };

export async function POST(req: Request, ctx: Params) {
  const { projectId, suggestionId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = RevertSuggestionBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = revertStoryboardSuggestion(serverContext().db, {
    projectId,
    suggestionId,
    fields: parsed.data.fields,
  });
  if (!result.ok) {
    const failure = breakdownFailure(result);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  publishProjectChanges({ projectId, changes: result.changes });
  return NextResponse.json({ suggestion: result.value.suggestion });
}
