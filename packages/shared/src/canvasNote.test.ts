import { describe, expect, it } from "vitest";
import {
  CANVAS_NOTES_MAX,
  CanvasNoteSchema,
  CanvasNoteTextInputSchema,
  CanvasNotesSchema,
  canvasNotePositionKey,
} from "./canvasNote.js";

const note = { id: "nt_1", text: "备注", createdAt: 1, updatedAt: 2 };

describe("CanvasNoteSchema", () => {
  it("接受正常备注，文本上限 4000 字符", () => {
    expect(CanvasNoteSchema.safeParse(note).success).toBe(true);
    expect(CanvasNoteSchema.safeParse({ ...note, text: "字".repeat(4000) }).success).toBe(true);
    expect(CanvasNoteSchema.safeParse({ ...note, text: "字".repeat(4001) }).success).toBe(false);
  });

  it("拒绝空文本、非整数时间与多余字段", () => {
    expect(CanvasNoteSchema.safeParse({ ...note, text: "" }).success).toBe(false);
    expect(CanvasNoteSchema.safeParse({ ...note, createdAt: 1.5 }).success).toBe(false);
    expect(CanvasNoteSchema.safeParse({ ...note, extra: 1 }).success).toBe(false);
  });
});

describe("CanvasNotesSchema", () => {
  it("每集最多 500 条", () => {
    const many = Array.from({ length: CANVAS_NOTES_MAX }, (_, index) => ({
      ...note,
      id: `nt_${index}`,
    }));
    expect(CanvasNotesSchema.safeParse(many).success).toBe(true);
    expect(CanvasNotesSchema.safeParse([...many, note]).success).toBe(false);
  });

  it("请求体只接受 text，位置键带 nt: 前缀", () => {
    expect(CanvasNoteTextInputSchema.safeParse({ text: "x" }).success).toBe(true);
    expect(CanvasNoteTextInputSchema.safeParse({ text: "x", id: "a" }).success).toBe(false);
    expect(canvasNotePositionKey("nt_1")).toBe("nt:nt_1");
  });
});
