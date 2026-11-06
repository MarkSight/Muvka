/**
 * 文本 / Markdown 抽取（D-603）：D-602 解码后按空行切段；Markdown 的 ATX 标题行记为 heading，
 * 其他 Markdown 语法原样保留（导入要的是正文，不渲染）。
 */
import type { DocumentTextEncoding } from "@muvka/shared";
import { DocumentEncodingError, detectTextEncoding } from "../documentEncoding";
import type { ExtractedDocument } from "../documentText";
import { DocumentTextError } from "../documentText";

const ATX_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;

export function extractPlainText(input: {
  bytes: Uint8Array;
  markdown: boolean;
  encodingOverride?: DocumentTextEncoding;
}): ExtractedDocument {
  let detection: ReturnType<typeof detectTextEncoding>;
  try {
    detection = detectTextEncoding(
      input.bytes,
      input.encodingOverride ? { override: input.encodingOverride } : {},
    );
  } catch (error) {
    if (error instanceof DocumentEncodingError) throw new DocumentTextError(error.code);
    throw error;
  }

  const blocks: ExtractedDocument["blocks"] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const text = paragraph.join("\n").trim();
    paragraph = [];
    if (text) blocks.push({ kind: "paragraph", text });
  };
  for (const line of detection.text.split("\n")) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = input.markdown ? ATX_HEADING.exec(line) : null;
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      flush();
      const text = heading[2].trim();
      if (text) blocks.push({ kind: "heading", level: heading[1].length, text });
      continue;
    }
    paragraph.push(line.replace(/[ \t]+$/, ""));
  }
  flush();

  return {
    format: input.markdown ? "markdown" : "text",
    text: blocks.map((block) => block.text).join("\n\n"),
    blocks,
    structure: null,
    metadata: {},
    encoding: detection,
    warnings: [],
  };
}
