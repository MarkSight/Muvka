/**
 * 文本编码识别用例（D-602）。东亚编码的字节用内置解码器反查出的码表现场编码，不提交二进制夹具。
 */
import { describe, expect, it } from "vitest";
import {
  DocumentEncodingError,
  detectTextEncoding,
  hasUtf16Signature,
  normalizeDocumentText,
} from "./documentEncoding";

const tableCache = new Map<string, Map<string, number[]>>();

/** 用 `TextDecoder` 暴力反查双字节码表；只覆盖本测试用到的汉字 / 假名 / 全角标点。 */
function encodeWith(encoding: string, text: string): Uint8Array {
  let table = tableCache.get(encoding);
  if (!table) {
    table = new Map();
    const decoder = new TextDecoder(encoding);
    for (let lead = 0x81; lead <= 0xfe; lead += 1) {
      for (let trail = 0x40; trail <= 0xfe; trail += 1) {
        if (trail === 0x7f) continue;
        const char = decoder.decode(Uint8Array.of(lead, trail));
        if (char.length === 1 && char !== "�" && !table.has(char)) table.set(char, [lead, trail]);
      }
    }
    tableCache.set(encoding, table);
  }
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code < 0x80) bytes.push(code);
    else {
      const pair = table.get(char);
      if (!pair) throw new Error(`cannot encode ${char} as ${encoding}`);
      bytes.push(...pair);
    }
  }
  return Uint8Array.from(bytes);
}

function utf16(text: string, order: "le" | "be", bom: boolean): Uint8Array {
  const out: number[] = bom ? (order === "le" ? [0xff, 0xfe] : [0xfe, 0xff]) : [];
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (order === "le") out.push(unit & 0xff, unit >> 8);
    else out.push(unit >> 8, unit & 0xff);
  }
  return Uint8Array.from(out);
}

describe("detectTextEncoding", () => {
  it("detects UTF-8, UTF-8/UTF-16LE/UTF-16BE BOMs and BOM-less UTF-16 with high confidence", () => {
    const text = "Hello 你好\nline two";
    const utf8 = detectTextEncoding(new TextEncoder().encode(text));
    expect(utf8).toMatchObject({ encoding: "utf-8", confidence: "high", text });

    const utf8Bom = detectTextEncoding(
      Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]),
    );
    expect(utf8Bom).toMatchObject({ encoding: "utf-8", confidence: "high", text });

    expect(detectTextEncoding(utf16(text, "le", true))).toMatchObject({
      encoding: "utf-16le",
      confidence: "high",
      text,
    });
    expect(detectTextEncoding(utf16(text, "be", true))).toMatchObject({
      encoding: "utf-16be",
      confidence: "high",
      text,
    });
    // 无 BOM：ASCII 为主，奇数位 / 偶数位 NUL 占比远高于 30%。
    const ascii = "plain ascii text without any bom marker ".repeat(4);
    expect(detectTextEncoding(utf16(ascii, "le", false))).toMatchObject({
      encoding: "utf-16le",
      confidence: "high",
      text: ascii,
    });
    expect(detectTextEncoding(utf16(ascii, "be", false))).toMatchObject({
      encoding: "utf-16be",
      confidence: "high",
      text: ascii,
    });
    expect(hasUtf16Signature(utf16(ascii, "le", false))).toBe(true);
    expect(hasUtf16Signature(new TextEncoder().encode(ascii))).toBe(false);
  });

  it("decodes GB18030 text with high confidence and returns samples for alternatives", () => {
    const text = "这是一段用于测试编码识别的中文文本，包含常见汉字。\n第二行内容也是中文。".repeat(
      5,
    );
    const result = detectTextEncoding(encodeWith("gb18030", text));
    expect(result).toMatchObject({ encoding: "gb18030", confidence: "high" });
    expect(result.text).toBe(text);
    for (const alternative of result.alternatives) {
      expect(alternative.encoding).not.toBe("gb18030");
      expect([...alternative.sample].length).toBeLessThanOrEqual(200);
    }
    // 同一份字节按繁体 Big5 也能严格解码，必须作为候选带样本给预览比对。
    expect(result.alternatives.map((alternative) => alternative.encoding)).toContain("big5");
  });

  it("reports low confidence for ambiguous Shift_JIS vs GB18030 bytes and honors an override", () => {
    const text = "これは文字コード判定のためのテスト文章です。日本語の漢字も含みます。".repeat(5);
    const bytes = encodeWith("shift_jis", text);
    const guessed = detectTextEncoding(bytes);
    expect(guessed.confidence).toBe("low");
    const encodings = [guessed.encoding, ...guessed.alternatives.map((item) => item.encoding)];
    expect(encodings).toEqual(expect.arrayContaining(["gb18030", "shift_jis"]));

    const forced = detectTextEncoding(bytes, { override: "shift_jis" });
    expect(forced).toMatchObject({ encoding: "shift_jis", confidence: "high", text });
  });

  it("fails with document_encoding_unknown when no candidate decodes strictly", () => {
    const bytes = Uint8Array.from([0x81, 0x20, 0x81, 0x20, 0x81, 0x20]);
    expect(() => detectTextEncoding(bytes)).toThrowError(DocumentEncodingError);
    try {
      detectTextEncoding(bytes);
    } catch (error) {
      expect((error as DocumentEncodingError).code).toBe("document_encoding_unknown");
    }
  });

  it("rejects an override that cannot decode strictly with document_encoding_mismatch", () => {
    try {
      detectTextEncoding(Uint8Array.from([0xc4, 0xe3, 0xba, 0xc3]), { override: "utf-8" });
      expect.unreachable();
    } catch (error) {
      expect((error as DocumentEncodingError).code).toBe("document_encoding_mismatch");
    }
  });
});

describe("normalizeDocumentText", () => {
  it("unifies newlines and strips NUL and C0 controls except tab and newline", () => {
    expect(normalizeDocumentText("a\r\nb\rc\u0000d\u0007e\tf")).toBe("a\nb\ncde\tf");
  });
});
