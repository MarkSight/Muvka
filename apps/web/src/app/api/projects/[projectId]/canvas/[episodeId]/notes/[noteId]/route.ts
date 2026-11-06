/**
 * 单条画布备注：修改文本（`PATCH`）与删除（`DELETE`，同时删它的位置）。
 * 隔离：`requireProject` 再按项目校验分集归属，项目 / 分集 / 备注任一不存在都是 404。
 */
import { deleteCanvasNote, updateCanvasNoteText } from "@/lib/server/canvasNodes";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CanvasNoteTextInputSchema } from "@muvka/shared";
import { NextResponse } from "next/server";

type Context = { params: Promise<{ projectId: string; episodeId: string; noteId: string }> };

/**
 * 输入：`{ text }`，1～4000 字符。成功 200：`{ note }`。
 * 错误：404 `not_found`；400 `invalid_input`。
 */
export async function PATCH(req: Request, ctx: Context) {
  const { projectId, episodeId, noteId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = CanvasNoteTextInputSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const result = updateCanvasNoteText(serverContext().db, {
    projectId,
    episodeId,
    noteId,
    text: parsed.data.text,
  });
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  }
  return NextResponse.json({ note: result.note });
}

/** 删除备注与它的位置。成功 204；错误：404 `not_found`。 */
export async function DELETE(_req: Request, ctx: Context) {
  const { projectId, episodeId, noteId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const result = deleteCanvasNote(serverContext().db, { projectId, episodeId, noteId });
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 404 });
  return new NextResponse(null, { status: 204 });
}
