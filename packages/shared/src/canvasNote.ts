/**
 * 画布备注：用户在无限画布上贴的纯文本批注，前后端共用同一份 schema。
 *
 * 备注存在每集画布布局行的 `structured.notes`，位置放 `structured.positions["nt:<id>"]`。
 * 备注只给用户自己看：不进任何 Agent 上下文、不进 provider 请求，读取方只有画布界面。
 */
import { z } from "zod";

/** 单条备注的文本上限，单位字符。 */
export const CANVAS_NOTE_TEXT_MAX = 4000;

/** 每集画布的备注条数上限（自评：远超人工批注的实际用量，只防失控写入）。 */
export const CANVAS_NOTES_MAX = 500;

/** 一条备注；时间为 epoch ms。 */
export const CanvasNoteSchema = z
  .object({
    id: z.string().min(1).max(64),
    text: z.string().min(1).max(CANVAS_NOTE_TEXT_MAX),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict();

/** 备注类型。 */
export type CanvasNote = z.infer<typeof CanvasNoteSchema>;

/** 一集的全部备注。 */
export const CanvasNotesSchema = z.array(CanvasNoteSchema).max(CANVAS_NOTES_MAX);

/** 新建或修改备注的请求体。 */
export const CanvasNoteTextInputSchema = z
  .object({ text: z.string().min(1).max(CANVAS_NOTE_TEXT_MAX) })
  .strict();

/** 布局里备注位置键的前缀：`nt:<id>`。 */
export const CANVAS_NOTE_POSITION_PREFIX = "nt:";

/** 备注 id 对应的位置键。 */
export function canvasNotePositionKey(noteId: string): string {
  return `${CANVAS_NOTE_POSITION_PREFIX}${noteId}`;
}
