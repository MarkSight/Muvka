import { describe, expect, it } from "vitest";
import { createDocumentPreviewDecoder } from "./documentPreview";

describe("骨架正文参数的流式解码", () => {
  it("半个 JSON 期间逐字出现正文，转义和跨片 Unicode 不泄漏协议", () => {
    let preview = "";
    const decoder = createDocumentPreviewDecoder(false, (delta) => {
      preview += delta;
    });
    decoder.feed('{"kind":"script_workspace","data":{"kind":"skeleton","content":"第一');
    expect(preview).toBe("第一");
    decoder.feed('段\\n引用\\"');
    expect(preview).toBe('第一段\n引用"');
    decoder.feed("\\uD83");
    decoder.feed("D\\uDE");
    decoder.feed('00末尾"},"secret":"不得显示"}');
    expect(preview).toBe('第一段\n引用"😀末尾');
  });
  it("分集只显示每集正文，忽略批次标题和其他字段", () => {
    let preview = "";
    const decoder = createDocumentPreviewDecoder(true, (delta) => {
      preview += delta;
    });
    const json = JSON.stringify({
      data: {
        kind: "skeleton",
        content: "批次元数据",
        structured: {
          episodes: [
            { episode: 1, content: "### 集1\n剧情" },
            { episode: 2, content: "### 集2\n后续" },
          ],
          notes: "不得显示",
        },
      },
    });
    for (const character of json) decoder.feed(character);
    expect(preview).toBe("### 集1\n剧情\n\n### 集2\n后续");
  });
  it("相似 content 键与正文中的伪 JSON 不会被误提取", () => {
    let preview = "";
    const decoder = createDocumentPreviewDecoder(false, (delta) => {
      preview += delta;
    });
    decoder.feed(
      JSON.stringify({
        content: "错误路径",
        data: { notes: '"content":"伪内容"', content: "真实正文" },
        other: { content: "其他" },
      }),
    );
    expect(preview).toBe("真实正文");
  });
});
