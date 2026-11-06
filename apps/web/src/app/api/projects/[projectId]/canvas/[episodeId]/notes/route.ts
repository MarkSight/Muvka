/**
 * 画布备注集合：新建备注（`POST …/canvas/[episodeId]/notes`）。
 *
 * 数据通道：画布粘贴 / 文本 → 本路由 → `canvasNodes.createCanvasNote` → 分集布局行的 `structured.notes`
 * 与 `positions["nt:<id>"]`。备注只给用户自己看，不进任何 Agent 上下文。
 * 隔离：`requireProject` 再按项目校验分集归属，任一不可见 404。
 */
import { createCanvasNote } from "@/lib/server/canvasNodes";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { CanvasNoteTextInputSchema } from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const CreateNoteBody = CanvasNoteTextInputSchema.extend({
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
});

/**
 * 输入：`{ text, position: { x, y } }`，文本 1～4000 字符，位置是世界坐标。
 * 成功 201：`{ note, positions }`。
 * 错误：404 `not_found`（项目 / 分集）；400 `invalid_input`；409 `notes_limit_reached`（每集 500 条）。
 * 副作用：写一行布局（没有则新建），同事务写备注与位置。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = CreateNoteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const result = createCanvasNote(serverContext().db, {
    projectId,
    episodeId,
    text: parsed.data.text,
    position: parsed.data.position,
  });
  if (!result.ok) {
    const status = result.code === "not_found" ? 404 : result.code === "invalid_input" ? 400 : 409;
    return NextResponse.json({ error: result.code }, { status });
  }
  return NextResponse.json({ note: result.note, positions: result.positions }, { status: 201 });
}
