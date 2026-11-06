/**
 * 书稿导入与文档文本抽取的共享契约：值域、上限常量、预览与确认请求的 schema。
 *
 * 只放常量与 schema，不含解析逻辑（解析在服务端 `documentText` 与 `manuscriptSegments`）。
 * 单位写在每个常量的声明处；标「自评」的数值是本期工程判断，不是外部规范。
 */
import { z } from "zod";

/** 文本编码识别支持的编码；`gb18030` 覆盖 GB2312 / GBK。 */
export const DOCUMENT_TEXT_ENCODINGS = [
  "utf-8",
  "utf-16le",
  "utf-16be",
  "gb18030",
  "big5",
  "shift_jis",
] as const;

/** 文本编码名的 schema。 */
export const DocumentTextEncodingSchema = z.enum(DOCUMENT_TEXT_ENCODINGS);

/** 文本编码名类型。 */
export type DocumentTextEncoding = z.infer<typeof DocumentTextEncodingSchema>;

/** 可抽取的文档格式；按字节判定，不信扩展名。 */
export const DocumentFormatSchema = z.enum(["text", "markdown", "docx", "epub", "pdf"]);

/** 文档格式类型。 */
export type DocumentFormat = z.infer<typeof DocumentFormatSchema>;

/** 文档抽取的稳定错误码，路由原样回给客户端。 */
export const DocumentTextErrorCodeSchema = z.enum([
  "document_format_unsupported",
  "document_too_large",
  "document_empty",
  "document_encoding_unknown",
  "document_encoding_mismatch",
  "document_no_text_layer",
  "document_encrypted",
  "document_page_limit",
  "document_parse_timeout",
  "document_parse_failed",
  "document_archive_invalid",
  "document_archive_limit",
]);

/** 文档抽取错误码类型。 */
export type DocumentTextErrorCode = z.infer<typeof DocumentTextErrorCodeSchema>;

/** 导入文件大小上限，单位 bytes（30 MiB，自评：覆盖整本长篇的 EPUB / DOCX）。 */
export const DOCUMENT_MAX_BYTES = 30 * 1024 * 1024;

/** 抽取后文本字符数上限（8,000,000 个字符）；CJK 一字一字符，UTF-8 约 24 MB，仍低于变更请求体上限。 */
export const DOCUMENT_MAX_CHARS = 8_000_000;

/** 页面描述格式（PDF）页数上限，单位页。 */
export const DOCUMENT_MAX_PAGES = 3000;

/** 单次抽取的墙钟上限，单位 ms（120 秒）。 */
export const DOCUMENT_PARSE_TIMEOUT_MS = 120_000;

/** 读取 EPUB / DOCX 压缩包时的资源上限；字节单位 bytes，压缩比为解压后 / 压缩后。 */
export const DOCUMENT_ZIP_LIMITS = {
  maxEntries: 10_000,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
  maxEntryUncompressedBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 200,
} as const;

/** 抽取与分章过程中产生的非致命警告码；每个码在三语字典里有对应说明。 */
export const DocumentWarningCodeSchema = z.enum([
  "unknown_entity",
  "footnotes_ignored",
  "toc_unmapped_entries",
  "pages_without_text",
  "empty_sections_dropped",
]);

/** 警告码类型。 */
export type DocumentWarningCode = z.infer<typeof DocumentWarningCodeSchema>;

/** 一条警告：码加可选细节。 */
export const DocumentWarningSchema = z
  .object({ code: DocumentWarningCodeSchema, detail: z.unknown().optional() })
  .strict();

/** 分章策略：目录、大纲、Markdown 标题、章标题正则、长度兜底。 */
export const SegmentOriginSchema = z.enum(["toc", "outline", "markdown", "heading", "fallback"]);

/** 预览里的一个分章结果；`front_matter` 是第一个章边界之前的前置内容，默认不导入。 */
export const ManuscriptSegmentSchema = z
  .object({
    /** 预览内稳定键：`s<序号>`。 */
    key: z.string().min(1).max(32),
    role: z.enum(["chapter", "front_matter"]),
    /** trim 后截断到 200 字符。 */
    title: z.string().max(200),
    /** 段落以空行连接，已 trim，不含标题行。 */
    content: z.string(),
    /** `content` 的字符数，CJK 一字一字符，与章节字数口径一致。 */
    charCount: z.number().int().nonnegative(),
    origin: SegmentOriginSchema,
  })
  .strict();

/** 预览分章类型。 */
export type ManuscriptSegment = z.infer<typeof ManuscriptSegmentSchema>;

/** 导入预览响应：只读，不写库不落盘。 */
export const ManuscriptImportPreviewSchema = z
  .object({
    format: DocumentFormatSchema,
    fileName: z.string().nullable(),
    /** 原始字节（或粘贴文本 UTF-8）的 sha256，供界面判断是否同一份文件。 */
    sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
    metadata: z.object({ title: z.string().optional(), author: z.string().optional() }).strict(),
    encoding: z
      .object({
        name: DocumentTextEncodingSchema,
        confidence: z.enum(["high", "low"]),
        alternatives: z.array(
          z.object({ name: DocumentTextEncodingSchema, sample: z.string() }).strict(),
        ),
      })
      .strict()
      .nullable(),
    segments: z.array(ManuscriptSegmentSchema),
    totals: z
      .object({ chapters: z.number().int().nonnegative(), chars: z.number().int().nonnegative() })
      .strict(),
    warnings: z.array(DocumentWarningSchema),
  })
  .strict();

/** 导入预览类型。 */
export type ManuscriptImportPreview = z.infer<typeof ManuscriptImportPreviewSchema>;

/** 确认导入的章节数上限（自评：覆盖超长连载）。 */
export const MANUSCRIPT_IMPORT_MAX_CHAPTERS = 5000;

/** 确认导入请求：提交用户确认过的章节数组，而不是重传文件。 */
export const ManuscriptImportConfirmSchema = z
  .object({
    mode: z.literal("import"),
    title: z.string().min(1).max(200),
    author: z.string().max(200).optional(),
    chapters: z
      .array(z.object({ title: z.string().min(1).max(200), content: z.string().min(1) }).strict())
      .min(1)
      .max(MANUSCRIPT_IMPORT_MAX_CHAPTERS),
  })
  .strict();

/** 确认导入请求类型。 */
export type ManuscriptImportConfirm = z.infer<typeof ManuscriptImportConfirmSchema>;
