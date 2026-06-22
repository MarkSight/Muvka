import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StreamingTextView } from "./StreamingOutput";

describe("流式文本空缓冲可见契约", () => {
  it("regression: 首个正文前必须渲染生成中提示（2026-06-22）", () => {
    const html = renderToStaticMarkup(<StreamingTextView text="" />);

    expect(html).toContain("Generating");
    expect(html).toContain("animate-spin");
  });
});
