import { describe, expect, it } from "vitest";

import { estimateTextareaRows } from "./textareaRows";

describe("estimateTextareaRows", () => {
  it("expands for explicit new lines and long wrapped content", () => {
    expect(estimateTextareaRows("short text", { minRows: 2, charsPerLine: 24 })).toBe(2);
    expect(estimateTextareaRows("one\ntwo\nthree", { minRows: 2, charsPerLine: 24 })).toBe(3);
    expect(
      estimateTextareaRows(
        "这是一段很长的设定文字，需要根据宽度估算换行后完整展示，而不是在文本框内部出现滚动条。",
        {
          minRows: 2,
          charsPerLine: 12,
        },
      ),
    ).toBeGreaterThan(3);
  });
});
