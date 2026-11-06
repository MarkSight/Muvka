/**
 * 文档文本抽取 owner（D-603）：导入预览与 Agent 附件都只调 `extractDocumentText`，不各写一套。
 *
 * 格式按字节判定，不信扩展名与声明类型；任何输入都按不可信处理：压缩包经 `zipArchiveReader`
 * 的实际字节预算，XML 经从不展开实体的词法器，PDF 经本地配置的解析依赖。抽取是纯计算，
 * 不写库、不落盘、不发请求（`documentText.network.test.ts` 与依赖政策第 5 条检查共同锁定）。
 */
import {
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MAX_CHARS,
  DOCUMENT_ZIP_LIMITS,
  type DocumentFormat,
  type DocumentTextEncoding,
  type DocumentTextErrorCode,
  type DocumentWarningCode,
} from "@muvka/shared";
import { type EncodingDetection, hasUtf16Signature } from "./documentEncoding";
import { extractDocx } from "./documentText/docx";
import { extractEpub } from "./documentText/epub";
import { extractPdf } from "./documentText/pdf";
import { extractPlainText } from "./documentText/plain";
import { type ZipArchiveReader, ZipReadError, openZipArchive } from "./zipArchiveReader";

export type { DocumentFormat, DocumentTextErrorCode };

export interface DocumentBlock {
  kind: "paragraph" | "heading";
  /** heading 的层级，1 起。 */
  level?: number;
  /** 已规范化，不含换行以外的控制字符。 */
  text: string;
}

export interface DocumentStructureEntry {
  title: string;
  /** 该结构项起点在 `blocks` 中的下标。 */
  blockIndex: number;
  /** 电子书目录 / 文档标题样式或页面书签。 */
  source: "toc" | "outline";
}

export interface DocumentWarning {
  code: DocumentWarningCode;
  detail?: unknown;
}

export interface ExtractedDocument {
  format: DocumentFormat;
  /** `blocks` 按「\n\n」连接的全文；Agent 附件只用它。 */
  text: string;
  blocks: DocumentBlock[];
  structure: DocumentStructureEntry[] | null;
  metadata: { title?: string; author?: string };
  /** 仅 text / markdown。 */
  encoding: EncodingDetection | null;
  warnings: DocumentWarning[];
}

export class DocumentTextError extends Error {
  readonly code: DocumentTextErrorCode;
  readonly detail?: unknown;

  constructor(code: DocumentTextErrorCode, detail?: unknown, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "DocumentTextError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** 旧二进制办公文档与其他私有电子书格式的统一提示：让用户另存为受支持的格式。 */
const SAVE_AS_HINT = { hint: "save_as_docx_or_epub" } as const;
const EPUB_MIMETYPE = "application/epub+zip";
const TEXT_PROBE_BYTES = 8 * 1024;

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function mapZipError(error: unknown): unknown {
  if (error instanceof ZipReadError) {
    if (error.code === "zip_aborted") return new DOMException("aborted", "AbortError");
    return new DocumentTextError(
      error.code === "zip_limit_exceeded" ? "document_archive_limit" : "document_archive_invalid",
      { zipCode: error.code },
      { cause: error },
    );
  }
  return error;
}

interface Classified {
  format: DocumentFormat;
  reader: ZipArchiveReader | null;
}

/** 判定格式；压缩包类返回已打开的读取器，由调用方负责关闭。 */
async function classify(
  bytes: Uint8Array,
  fileName: string,
  signal: AbortSignal | undefined,
): Promise<Classified> {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { format: "pdf", reader: null };
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    let reader: ZipArchiveReader;
    try {
      reader = await openZipArchive(
        { kind: "bytes", bytes },
        DOCUMENT_ZIP_LIMITS,
        signal ? { signal } : {},
      );
    } catch (error) {
      throw mapZipError(error);
    }
    try {
      const names = new Set(reader.entries().map((entry) => entry.name));
      const first = reader.entries()[0];
      if (first?.name === "mimetype") {
        const mimetype = (await reader.readEntry("mimetype", { maxBytes: 256 })).toString("utf8");
        if (mimetype.trim() === EPUB_MIMETYPE) return { format: "epub", reader };
      }
      if (names.has("[Content_Types].xml") && names.has("word/document.xml")) {
        return { format: "docx", reader };
      }
    } catch (error) {
      await reader.close();
      throw mapZipError(error);
    }
    await reader.close();
    throw new DocumentTextError("document_format_unsupported", SAVE_AS_HINT);
  }
  // OLE 复合文档（旧 doc / xls / ppt）。
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    throw new DocumentTextError("document_format_unsupported", SAVE_AS_HINT);
  }
  const probe = bytes.subarray(0, TEXT_PROBE_BYTES);
  if (probe.includes(0) && !hasUtf16Signature(bytes)) {
    throw new DocumentTextError("document_format_unsupported", SAVE_AS_HINT);
  }
  const markdown = /\.(?:md|markdown)$/i.test(fileName);
  return { format: markdown ? "markdown" : "text", reader: null };
}

/** 按字节判定文档格式；不支持的格式抛 `document_format_unsupported`。 */
export async function sniffDocumentFormat(
  bytes: Uint8Array,
  fileName: string,
): Promise<DocumentFormat> {
  const classified = await classify(bytes, fileName, undefined);
  await classified.reader?.close();
  return classified.format;
}

export async function extractDocumentText(input: {
  bytes: Uint8Array;
  fileName: string;
  declaredType?: string;
  encodingOverride?: DocumentTextEncoding;
  signal?: AbortSignal;
}): Promise<ExtractedDocument> {
  if (input.bytes.length > DOCUMENT_MAX_BYTES) {
    throw new DocumentTextError("document_too_large", { bytes: input.bytes.length });
  }
  if (input.bytes.length === 0) throw new DocumentTextError("document_empty");
  if (input.signal?.aborted) throw new DOMException("aborted", "AbortError");

  const { format, reader } = await classify(input.bytes, input.fileName, input.signal);
  try {
    let extracted: ExtractedDocument;
    if (format === "docx" || format === "epub") {
      if (!reader) throw new DocumentTextError("document_parse_failed");
      const parts = format === "docx" ? await extractDocx(reader) : await extractEpub(reader);
      extracted = {
        format,
        text: parts.blocks.map((block) => block.text).join("\n\n"),
        encoding: null,
        ...parts,
      };
    } else if (format === "pdf") {
      const parts = await extractPdf(input.bytes, input.signal ? { signal: input.signal } : {});
      extracted = {
        format,
        text: parts.blocks.map((block) => block.text).join("\n\n"),
        encoding: null,
        ...parts,
      };
    } else {
      extracted = extractPlainText({
        bytes: input.bytes,
        markdown: format === "markdown",
        ...(input.encodingOverride ? { encodingOverride: input.encodingOverride } : {}),
      });
    }
    if (extracted.text.length > DOCUMENT_MAX_CHARS) {
      throw new DocumentTextError("document_too_large", { chars: extracted.text.length });
    }
    if (extracted.text.trim() === "") throw new DocumentTextError("document_empty");
    return extracted;
  } catch (error) {
    if (error instanceof DocumentTextError) throw error;
    if (error instanceof Error && error.name === "AbortError") throw error;
    const mapped = mapZipError(error);
    if (mapped instanceof DocumentTextError) throw mapped;
    // 依赖内部的报错文本不透出给客户端，只留 cause 供服务端诊断。
    throw new DocumentTextError("document_parse_failed", undefined, { cause: error });
  } finally {
    await reader?.close();
  }
}
