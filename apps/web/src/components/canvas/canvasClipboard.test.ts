import { UPLOAD_LIMITS } from "@muvka/shared";
import { describe, expect, it, vi } from "vitest";
import {
  CANVAS_NOTE_MAX_CHARS,
  CANVAS_PASTE_GAP_PX,
  CANVAS_PASTE_MAX_FILES,
  type ClipboardFileMeta,
  classifyClipboardPayload,
  pastePlacement,
} from "./canvasClipboard";

const file = (index: number, type: string, size = 1000, name = `f${index}`): ClipboardFileMeta => ({
  index,
  name,
  type,
  size,
});

describe("classifyClipboardPayload", () => {
  it("有文件时只处理文件，同时存在的文本被忽略", () => {
    const result = classifyClipboardPayload({
      files: [file(0, "image/png"), file(1, "video/mp4"), file(2, "audio/mpeg")],
      text: "网页复制图片时附带的文本",
    });
    expect(result.actions).toEqual([
      { kind: "media", fileIndex: 0, mediaKind: "image" },
      { kind: "media", fileIndex: 1, mediaKind: "video" },
      { kind: "media", fileIndex: 2, mediaKind: "audio" },
    ]);
    expect(result.rejections).toEqual([]);
  });

  it("无文件时纯文本去首尾空白后成一条备注；空文本无动作；网址文本照常当备注且不抓取", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(classifyClipboardPayload({ files: [], text: "  第一行\n第二行  " })).toEqual({
      actions: [{ kind: "note", text: "第一行\n第二行" }],
      rejections: [],
    });
    expect(classifyClipboardPayload({ files: [], text: "   " })).toEqual({
      actions: [],
      rejections: [],
    });
    expect(classifyClipboardPayload({ files: [], text: null })).toEqual({
      actions: [],
      rejections: [],
    });
    expect(classifyClipboardPayload({ files: [], text: "https://example.com/a.png" })).toEqual({
      actions: [{ kind: "note", text: "https://example.com/a.png" }],
      rejections: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("拒绝不支持的类型、超限（种类上限与写请求上限取小）、超过 10 个文件、超过 4000 字的备注", () => {
    const mutationCap = 32 * 1024 * 1024;
    const mixed = classifyClipboardPayload({
      files: [
        file(0, "application/pdf"),
        file(1, "image/png", UPLOAD_LIMITS.image + 1),
        file(2, "video/mp4", mutationCap),
        file(3, "video/mp4", mutationCap + 1),
        file(4, "image/webp", 10),
      ],
      text: null,
    });
    expect(mixed.rejections).toEqual([
      { kind: "unsupported_type", fileIndex: 0 },
      {
        kind: "file_too_large",
        fileIndex: 1,
        limitBytes: Math.min(UPLOAD_LIMITS.image, mutationCap),
      },
      { kind: "file_too_large", fileIndex: 3, limitBytes: mutationCap },
    ]);
    expect(mixed.actions).toEqual([
      { kind: "media", fileIndex: 2, mediaKind: "video" },
      { kind: "media", fileIndex: 4, mediaKind: "image" },
    ]);

    const many = classifyClipboardPayload({
      files: Array.from({ length: CANVAS_PASTE_MAX_FILES + 1 }, (_, i) => file(i, "image/png")),
      text: null,
    });
    expect(many).toEqual({
      actions: [],
      rejections: [{ kind: "too_many_files", limit: CANVAS_PASTE_MAX_FILES }],
    });
    expect(
      classifyClipboardPayload({
        files: Array.from({ length: CANVAS_PASTE_MAX_FILES }, (_, i) => file(i, "image/png")),
        text: null,
      }).actions,
    ).toHaveLength(CANVAS_PASTE_MAX_FILES);

    const longNote = classifyClipboardPayload({
      files: [],
      text: "字".repeat(CANVAS_NOTE_MAX_CHARS + 1),
    });
    expect(longNote).toEqual({
      actions: [],
      rejections: [{ kind: "note_too_long", limitChars: CANVAS_NOTE_MAX_CHARS }],
    });
    expect(
      classifyClipboardPayload({ files: [], text: "字".repeat(CANVAS_NOTE_MAX_CHARS) }).actions,
    ).toHaveLength(1);
  });
});

describe("pastePlacement", () => {
  it("自锚点成一行，间距 24px", () => {
    expect(CANVAS_PASTE_GAP_PX).toBe(24);
    expect(
      pastePlacement({ x: 100, y: 50 }, [
        { w: 200, h: 100 },
        { w: 80, h: 60 },
        { w: 120, h: 90 },
      ]),
    ).toEqual([
      { x: 100, y: 50 },
      { x: 324, y: 50 },
      { x: 428, y: 50 },
    ]);
    expect(pastePlacement({ x: 0, y: 0 }, [])).toEqual([]);
  });
});
