import { createHash } from "node:crypto";
import { DocumentTextError, extractDocumentText } from "@/lib/server/documentText";
/**
 * 书稿导入预览：上传文件或粘贴文本，返回分章预览，供用户在确认前合并 / 拆分 / 改名。
 *
 * 数据通道：小说页导入面板 → 本路由 → `extractDocumentText`（文本抽取）→ `segmentManuscript`（分章）
 * → 预览响应；确认后由 `novel` 路由的 `import` 分支写库。
 * 边界：只读——不写库、不落盘、不建任务；请求的中止信号传给解析，用户取消即中止，无副作用。
 */
import { requireProject } from "@/lib/server/guard";
import { segmentManuscript } from "@/lib/server/manuscriptSegments";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readFormDataBody,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import {
  DOCUMENT_MAX_BYTES,
  type DocumentTextEncoding,
  DocumentTextEncodingSchema,
  ManuscriptImportPreviewSchema,
} from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 粘贴路径的请求体：只有正文和可选格式，按 UTF-8 文本处理。 */
const PasteBody = z
  .object({
    text: z.string().min(1),
    format: z.enum(["text", "markdown"]).optional(),
  })
  .strict();

/** 抽取错误码到 HTTP 状态：超大 413、不支持的格式 415，其余 422。 */
function documentErrorStatus(code: string): number {
  if (code === "document_too_large") return 413;
  if (code === "document_format_unsupported") return 415;
  return 422;
}

interface PreviewInput {
  bytes: Uint8Array;
  fileName: string | null;
  /** 交给抽取内核的文件名（决定 Markdown 判定）；粘贴时是合成名。 */
  extractName: string;
  declaredType: string | undefined;
  encodingOverride: DocumentTextEncoding | undefined;
  pasted: boolean;
}

/**
 * 生成导入预览。
 *
 * 鉴权与隔离：`requireProject`，他人项目 404。
 * 输入：`multipart/form-data`（`file` 必填，`encoding?` 为 `DOCUMENT_TEXT_ENCODINGS` 之一），
 * 或 `application/json` 的 `{ text, format? }`（strict）。
 * 输出：200 `ManuscriptImportPreviewSchema`。
 * 错误：400 `invalid_input` / `file_required` / `invalid_content_type`；404 `not_found`；
 * 413 `payload_too_large` / `document_too_large`；415 `document_format_unsupported`；
 * 422 其余抽取错误码，响应只带稳定 code 与我方构造的 detail，不透出解析依赖的内部消息。
 * 副作用：无。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let input: PreviewInput;
  try {
    const multipart = (req.headers.get("content-type") ?? "").startsWith("multipart/form-data");
    if (multipart) {
      const form = await readFormDataBody(req, API_MUTATION_MAX_BYTES);
      const file = form.get("file");
      if (!(file instanceof File)) {
        return NextResponse.json({ error: "file_required" }, { status: 400 });
      }
      const rawEncoding = form.get("encoding");
      let encodingOverride: DocumentTextEncoding | undefined;
      if (typeof rawEncoding === "string" && rawEncoding !== "") {
        const parsedEncoding = DocumentTextEncodingSchema.safeParse(rawEncoding);
        if (!parsedEncoding.success) {
          return NextResponse.json({ error: "invalid_input" }, { status: 400 });
        }
        encodingOverride = parsedEncoding.data;
      }
      if (file.size > DOCUMENT_MAX_BYTES) {
        return NextResponse.json({ error: "document_too_large" }, { status: 413 });
      }
      input = {
        bytes: new Uint8Array(await file.arrayBuffer()),
        fileName: file.name || null,
        extractName: file.name || "document",
        declaredType: file.type || undefined,
        encodingOverride,
        pasted: false,
      };
    } else {
      const parsed = PasteBody.safeParse(await readJsonBody(req, API_MUTATION_MAX_BYTES));
      if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
      input = {
        bytes: new TextEncoder().encode(parsed.data.text),
        fileName: null,
        extractName: parsed.data.format === "markdown" ? "pasted.md" : "pasted.txt",
        declaredType: undefined,
        encodingOverride: "utf-8",
        pasted: true,
      };
    }
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    // multipart 解析自身的失败（边界不合法、字段损坏）：只回稳定 code，不带解析器消息。
    if (error instanceof TypeError) {
      return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    }
    throw error;
  }
  return preview(req, input);
}

/** 抽取、分章并组装响应；抽取错误映射成稳定 code。 */
async function preview(req: Request, input: PreviewInput): Promise<Response> {
  try {
    const extracted = await extractDocumentText({
      bytes: input.bytes,
      fileName: input.extractName,
      ...(input.declaredType ? { declaredType: input.declaredType } : {}),
      ...(input.encodingOverride ? { encodingOverride: input.encodingOverride } : {}),
      signal: req.signal,
    });
    const { segments, warnings } = segmentManuscript(extracted);
    const chapterSegments = segments.filter((segment) => segment.role === "chapter");
    const body = ManuscriptImportPreviewSchema.parse({
      format: extracted.format,
      fileName: input.fileName,
      sourceSha256: createHash("sha256").update(input.bytes).digest("hex"),
      metadata: {
        ...(extracted.metadata.title ? { title: extracted.metadata.title } : {}),
        ...(extracted.metadata.author ? { author: extracted.metadata.author } : {}),
      },
      // 粘贴文本按 UTF-8 处理，没有编码识别结果。
      encoding:
        input.pasted || !extracted.encoding
          ? null
          : {
              name: extracted.encoding.encoding,
              confidence: extracted.encoding.confidence,
              alternatives: extracted.encoding.alternatives.map((alternative) => ({
                name: alternative.encoding,
                sample: alternative.sample,
              })),
            },
      segments,
      totals: {
        chapters: chapterSegments.length,
        chars: chapterSegments.reduce((sum, segment) => sum + segment.charCount, 0),
      },
      warnings,
    });
    return NextResponse.json(body);
  } catch (error) {
    if (error instanceof DocumentTextError) {
      return NextResponse.json(
        { error: error.code, ...(error.detail === undefined ? {} : { detail: error.detail }) },
        { status: documentErrorStatus(error.code) },
      );
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      return NextResponse.json({ error: "aborted" }, { status: 400 });
    }
    throw error;
  }
}
