/**
 * 同步语音识别（ASR）传输：一次 multipart POST 上传规整后的 wav，直接拿回文字，没有可轮询的任务。
 *
 * 契约来源：自部署识别服务普遍采用的 `/audio/transcriptions` 形态（表单字段 `file` / `model` /
 * `response_format` / `language`，响应 JSON 带 `text`，可选 `segments[].start/end`，单位秒）。该形态没有
 * 官方规范，所以内置声明只给「自部署」模板、不声明任何官方端点，响应形状未核实一律按 `text`。
 *
 * 发送的字段：`file`（`audio.wav`）、`model`、`response_format`（模型声明 `segments` 才要详细 JSON）、
 * `language`（仅当模型声明了 `languages` 且包含该值）。不发送：任何用户文本、项目信息。鉴权头取定义的
 * `authHeader` / `authPrefix`，`apiKey` 为空时不发。上传前超过上限不发请求；响应读取经调用方注入的有界读取器，
 * 本模块内不存在无界读取，也不自带 fetch（凭证层与出站策略都在注入的 fetch 里，宿主传带出站策略的实现）。
 *
 * 超时语义：不设内部定时器，取消与超时都由调用方经 `signal` 控制；`signal` 触发的中止原样向上抛，
 * 不当作「不可达」重试。
 */
import {
  type ProviderConfig,
  type ProviderDef,
  TRANSCRIPTION_RESPONSE_MAX_BYTES,
  TRANSCRIPTION_UPLOAD_MAX_BYTES,
} from "@muvka/shared";
import { providerBaseUrl, providerEndpointUrl } from "./baseUrl.js";

export interface TranscriptionInput {
  audio: Uint8Array;
  /** 固定 `audio/wav`（调用方已规整）。 */
  contentType: "audio/wav";
  model: string;
  language?: string;
  signal?: AbortSignal;
}

export interface TranscriptionSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface TranscriptionResult {
  text: string;
  /** 模型声明 `segments` 且至少有一个合法段时才有值，否则为 null。 */
  segments: TranscriptionSegment[] | null;
  language: string | null;
}

export type TranscriptionErrorCode =
  | "transcription_audio_too_large"
  | "transcription_language_unsupported"
  | "transcription_rejected"
  | "transcription_response_invalid"
  | "transcription_unreachable";

export class TranscriptionError extends Error {
  constructor(
    readonly code: TranscriptionErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TranscriptionError";
  }
}

/** 有界读取响应体的注入点；宿主传 `resourceBudget.readResponseBytes`，超限由它抛 `resource_too_large`。 */
export type BoundedBodyReader = (
  response: Response,
  maxBytes: number,
  resource: string,
) => Promise<Uint8Array>;

export interface TranscriptionTransport {
  transcribe(input: TranscriptionInput): Promise<TranscriptionResult>;
}

/** 这些状态是暂时性的，调用方可以重试；其余 4xx 是请求本身被拒。 */
const RETRYABLE_STATUSES = new Set([408, 409, 425, 429]);
/** 错误消息截断长度，单位字符；服务端错误体可能很长。 */
const ERROR_MESSAGE_MAX_CHARS = 500;

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function parseSegments(raw: unknown): TranscriptionSegment[] | null {
  if (!Array.isArray(raw)) return null;
  const segments: TranscriptionSegment[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { start, end, text } = entry as Record<string, unknown>;
    if (typeof start !== "number" || typeof end !== "number" || typeof text !== "string") continue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    const trimmed = text.trim();
    if (!trimmed) continue;
    segments.push({
      startMs: Math.round(start * 1000),
      endMs: Math.round(end * 1000),
      text: trimmed,
    });
  }
  return segments.length > 0 ? segments : null;
}

export function createTranscriptionTransport(
  def: ProviderDef,
  config: ProviderConfig,
  deps: { fetchImpl: typeof fetch; readBody: BoundedBodyReader },
): TranscriptionTransport {
  if (!providerBaseUrl(def, config)) throw new Error(`Provider ${def.id} requires a base URL`);
  const apiKey = config.inputValues.apiKey?.trim();
  const headers: Record<string, string> = apiKey
    ? {
        [def.endpoints.authHeader || "Authorization"]:
          `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`,
      }
    : {};

  return {
    async transcribe(input) {
      if (input.audio.byteLength > TRANSCRIPTION_UPLOAD_MAX_BYTES) {
        throw new TranscriptionError(
          "transcription_audio_too_large",
          `audio is larger than ${TRANSCRIPTION_UPLOAD_MAX_BYTES} bytes`,
        );
      }
      const declared = def.models.find(
        (model) => model.kind === "transcription" && model.modelName === input.model,
      );
      const model = declared?.kind === "transcription" ? declared : undefined;
      const languages = model?.languages ?? [];
      if (
        input.language !== undefined &&
        languages.length > 0 &&
        !languages.includes(input.language)
      ) {
        throw new TranscriptionError(
          "transcription_language_unsupported",
          `language ${input.language} is not declared by model ${input.model}`,
        );
      }
      const wantsSegments = model?.responseShape === "segments";

      const form = new FormData();
      // 拷贝成独立缓冲再包 Blob：调用方的字节视图可能共享更大的底层缓冲。
      form.append(
        "file",
        new Blob([new Uint8Array(input.audio)], { type: input.contentType }),
        "audio.wav",
      );
      form.append("model", input.model);
      form.append("response_format", wantsSegments ? "verbose_json" : "json");
      if (input.language !== undefined && languages.length > 0)
        form.append("language", input.language);

      let response: Response;
      try {
        response = await deps.fetchImpl(
          providerEndpointUrl(def, config, def.endpoints.submitPath),
          {
            method: "POST",
            headers,
            body: form,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
      } catch (error) {
        if (isAbort(error, input.signal)) throw error;
        throw new TranscriptionError(
          "transcription_unreachable",
          error instanceof Error ? error.message.slice(0, ERROR_MESSAGE_MAX_CHARS) : "unreachable",
        );
      }

      const body = await deps.readBody(
        response,
        TRANSCRIPTION_RESPONSE_MAX_BYTES,
        "transcription_response",
      );
      const raw = new TextDecoder().decode(body);

      if (!response.ok) {
        const retryable = response.status >= 500 || RETRYABLE_STATUSES.has(response.status);
        throw new TranscriptionError(
          retryable ? "transcription_unreachable" : "transcription_rejected",
          `transcription request failed (${response.status}): ${raw}`.slice(
            0,
            ERROR_MESSAGE_MAX_CHARS,
          ),
          response.status,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new TranscriptionError(
          "transcription_response_invalid",
          "response is not valid JSON",
        );
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new TranscriptionError("transcription_response_invalid", "response is not an object");
      }
      const record = parsed as Record<string, unknown>;
      if (typeof record.text !== "string") {
        throw new TranscriptionError("transcription_response_invalid", "response has no text");
      }
      return {
        text: record.text,
        segments: wantsSegments ? parseSegments(record.segments) : null,
        language: typeof record.language === "string" ? record.language : null,
      };
    },
  };
}
