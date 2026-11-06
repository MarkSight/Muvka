/**
 * 画布剪贴板 / 拖放载荷分发与落点：把 paste / drop 事件抽成中立描述后，决定哪些文件进媒体、哪段文本成备注。
 *
 * 纯函数，不碰 DOM；`File` 对象由调用方保留，这里只用元数据（名称、MIME、字节数）判定。
 * 分发顺序：有文件只处理文件，忽略同时存在的文本（网页复制图片常附带文本）；无文件才看文本。
 * 文本只读纯文本，是网址也照常成备注，不抓取远端内容（出站 fail-closed）。
 * 上限：单文件有效上限 = min(种类上限, 写请求体上限)，两者来自 `UPLOAD_LIMITS` 与
 * `API_MUTATION_MAX_BYTES`；超出由前端先拦，提示改用资产页导入。
 * 设计：docs/designs/2026-11-05-画布与项目归档.md D-1101。
 */

import { API_MUTATION_MAX_BYTES } from "@/lib/server/requestSecurity";
import { UPLOAD_LIMITS, UPLOAD_MIME_KIND } from "@muvka/shared";

/** 单次粘贴 / 拖放最多处理的文件数；超出整批拒绝，不做部分处理。 */
export const CANVAS_PASTE_MAX_FILES = 10;
/** 备注正文字符数上限（按 UTF-16 码元计，与 `CanvasNoteSchema` 的 `max(4000)` 同口径）。 */
export const CANVAS_NOTE_MAX_CHARS = 4000;
/** 同一次粘贴的多个节点成行排开时的间距，单位世界坐标 px。 */
export const CANVAS_PASTE_GAP_PX = 24;

/** 从 paste / drop 事件抽出的文件元数据；`index` 是文件在原列表里的下标。 */
export interface ClipboardFileMeta {
  index: number;
  name: string;
  type: string;
  size: number;
}

export interface ClipboardPayload {
  files: ClipboardFileMeta[];
  text: string | null;
}

export type PasteAction =
  | { kind: "media"; fileIndex: number; mediaKind: "image" | "video" | "audio" }
  | { kind: "note"; text: string };

export type PasteRejection =
  | { kind: "unsupported_type"; fileIndex: number }
  | { kind: "file_too_large"; fileIndex: number; limitBytes: number }
  | { kind: "too_many_files"; limit: number }
  | { kind: "note_too_long"; limitChars: number };

/**
 * 把载荷分成可执行的动作与被拒绝的项。
 * 文件数超过上限整批拒绝；单个文件类型不支持或超限只拒绝该文件，其余照常执行。
 */
export function classifyClipboardPayload(payload: ClipboardPayload): {
  actions: PasteAction[];
  rejections: PasteRejection[];
} {
  const actions: PasteAction[] = [];
  const rejections: PasteRejection[] = [];
  if (payload.files.length > 0) {
    if (payload.files.length > CANVAS_PASTE_MAX_FILES) {
      return { actions, rejections: [{ kind: "too_many_files", limit: CANVAS_PASTE_MAX_FILES }] };
    }
    for (const file of payload.files) {
      const mediaKind = UPLOAD_MIME_KIND[file.type];
      if (!mediaKind) {
        rejections.push({ kind: "unsupported_type", fileIndex: file.index });
        continue;
      }
      const limitBytes = Math.min(UPLOAD_LIMITS[mediaKind], API_MUTATION_MAX_BYTES);
      if (file.size > limitBytes) {
        rejections.push({ kind: "file_too_large", fileIndex: file.index, limitBytes });
        continue;
      }
      actions.push({ kind: "media", fileIndex: file.index, mediaKind });
    }
    return { actions, rejections };
  }
  const text = payload.text?.trim() ?? "";
  if (!text) return { actions, rejections };
  if (text.length > CANVAS_NOTE_MAX_CHARS) {
    return { actions, rejections: [{ kind: "note_too_long", limitChars: CANVAS_NOTE_MAX_CHARS }] };
  }
  return { actions: [{ kind: "note", text }], rejections };
}

/** 落点：`anchor` 是世界坐标；多个节点自锚点起排成一行，间距 `CANVAS_PASTE_GAP_PX`。 */
export function pastePlacement(
  anchor: { x: number; y: number },
  sizes: { w: number; h: number }[],
): { x: number; y: number }[] {
  let cursor = anchor.x;
  return sizes.map((size) => {
    const position = { x: cursor, y: anchor.y };
    cursor += size.w + CANVAS_PASTE_GAP_PX;
    return position;
  });
}
