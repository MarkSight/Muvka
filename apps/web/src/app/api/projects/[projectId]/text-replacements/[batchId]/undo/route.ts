/**
 * 撤销一次术语替换：全有或全无，把被替换字段逐字节写回原值。
 *
 * 数据通道：替换历史面板 → 本路由 → `undoProjectTextReplacement`（批次记录 → 既有领域命令）。
 * 鉴权与隔离：`requireProject`；批次不属于本项目或不存在均为 404。
 * 不变量：必须显式 `confirmDestructive: true`，否则 400 `confirmation_required`。
 * 错误：404 `not_found`；409 `replace_already_undone` / `replace_undo_conflict` / `replace_targets_busy`；
 * 422 `replace_target_rejected`。
 * 副作用：写回字段并追加撤销记录；成功后推送各命令上报的项目变更。
 * @see docs/designs/2026-11-05-书稿导入与术语替换.md D-615 / D-617
 */
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { undoProjectTextReplacement } from "@/lib/server/dataObjects/projectTextReplace";
import { requireProject } from "@/lib/server/guard";
import { publishProjectChanges } from "@/lib/server/projectChangeEvents";
import { TextReplaceError } from "@/lib/server/projectTextSearch";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ confirmDestructive: z.boolean().optional() }).strict();

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; batchId: string }> },
) {
  const { projectId, batchId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  if (parsed.data.confirmDestructive !== true) {
    return NextResponse.json({ error: "confirmation_required" }, { status: 400 });
  }
  try {
    const result = undoProjectTextReplacement(
      serverContext().db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      batchId,
    );
    if (!result.ok) {
      return NextResponse.json(
        { error: result.code, details: result.details },
        { status: domainErrorStatus(result.code) },
      );
    }
    publishProjectChanges({ projectId, changes: result.changes });
    return NextResponse.json({ restored: { objects: result.value.objects } });
  } catch (error) {
    if (error instanceof TextReplaceError) {
      return NextResponse.json(
        { error: error.code, details: error.details },
        { status: error.code === "replace_target_rejected" ? 422 : 409 },
      );
    }
    throw error;
  }
}
