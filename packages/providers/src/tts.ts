/**
 * 同步文本转语音（TTS）transport：一次 POST 直接拿回音频字节，没有可轮询的任务。
 *
 * 与图片/视频的区别在于语音端点（如 OpenAI 的 /v1/audio/speech）在响应体里直接返回音频，
 * 所以这里没有 job id、没有轮询、也没有重试分类——失败就抛错，是否重试由调用方决定。
 * URL 与鉴权全部来自声明式 provider def，不存在可执行的 vendor 代码。
 */

import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { providerBaseUrl, providerEndpointUrl } from "./baseUrl.js";

/** 一次语音合成的结果。 */
export interface TtsResult {
  /** 音频字节，单位 bytes；空数组不会出现在结果里（空音频按失败抛错）。 */
  bytes: Uint8Array;
  /** 响应声明的 MIME 类型；响应没带 content-type 时按 `audio/mpeg` 兜底。 */
  contentType: string;
}

/** 参考音频字节上限：5 MiB（单位 bytes），约等于单声道 48 kHz 16-bit wav 54 s；数值为设计自评，非服务端要求。 */
export const TTS_REFERENCE_MAX_BYTES = 5 * 1024 * 1024;

/** 音频输出格式：锚点与按句音频都用 wav，避免 mp3 编码延迟影响时长计算。 */
export type TtsFormat = "wav" | "mp3";

interface TtsInputBase {
  text: string;
  model: string;
  /** 目标语言；仅当模型 `languages` 非空且方言支持时才会发送。 */
  language?: string;
  format: TtsFormat;
}

/**
 * 一次合成请求，按 `mode` 判别。`instructions` 只有模型声明 `supportsInstructions` 才允许传，
 * 否则请求前抛 `tts_instructions_unsupported`（调用方负责丢弃语气提示并记诊断，不在这里静默吞掉）。
 */
export type TtsSynthesizeInput =
  | (TtsInputBase & { mode: "preset"; voiceId: string; instructions?: string })
  | (TtsInputBase & { mode: "design"; instructions: string })
  | (TtsInputBase & {
      mode: "reference_clone";
      /** 锚点参考音频只发 base64 data URI，不用 file:// 或 http URL；`transcript` 必须与音频逐字一致。 */
      reference: { audioDataUri: string; transcript: string };
      instructions?: string;
    });

/** 请求前校验失败的稳定错误码；这些错误都发生在发出请求之前。 */
export type TtsRequestErrorCode =
  | "tts_mode_unsupported"
  | "tts_instructions_required"
  | "tts_reference_transcript_required"
  | "tts_instructions_unsupported"
  | "tts_reference_too_large";

/** 请求前校验失败，携带可分支的稳定 `code`。 */
export class TtsRequestError extends Error {
  constructor(
    readonly code: TtsRequestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TtsRequestError";
  }
}

/** 语音合成 transport。`voiceId` / 锚点由调用方解析好再传入，本层不做音色匹配。 */
export interface TtsTransport {
  synthesize(input: TtsSynthesizeInput): Promise<TtsResult>;
}

const TASK_TYPE = {
  preset: "CustomVoice",
  design: "VoiceDesign",
  reference_clone: "Base",
} as const;

/** data URI 里 base64 部分解码后的字节数（不解码，按长度推算）。 */
function dataUriBytes(uri: string): number {
  const payload = uri.slice(uri.indexOf(",") + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

interface SpeechCaps {
  voiceModes: readonly ("preset" | "design" | "reference_clone")[];
  speechDialect: "openai" | "vllm_omni_qwen3";
  supportsInstructions: boolean;
  languages: readonly string[];
}

/**
 * 把判别联合输入映射为请求体，并在发请求前 fail-closed。
 * `openai` 方言：`{ model, input, voice, response_format, instructions? }`；
 * `vllm_omni_qwen3` 方言：显式发 `task_type`（不依赖服务端推断），克隆再发 `ref_audio` / `ref_text`，
 * 设计与克隆不发 `voice`。vLLM-Omni 字段形状来自官方文档，本机部署未核实。
 */
function buildSpeechBody(input: TtsSynthesizeInput, caps: SpeechCaps): Record<string, unknown> {
  if (!caps.voiceModes.includes(input.mode)) {
    throw new TtsRequestError(
      "tts_mode_unsupported",
      `Model ${input.model} does not support voice mode ${input.mode}`,
    );
  }
  const instructions = input.instructions?.trim();
  if (input.mode === "design" && !instructions) {
    throw new TtsRequestError(
      "tts_instructions_required",
      "Voice design requires a text description",
    );
  }
  if (input.mode === "reference_clone") {
    if (!input.reference.transcript.trim()) {
      throw new TtsRequestError(
        "tts_reference_transcript_required",
        "Reference clone requires the verbatim transcript",
      );
    }
    if (dataUriBytes(input.reference.audioDataUri) > TTS_REFERENCE_MAX_BYTES) {
      throw new TtsRequestError(
        "tts_reference_too_large",
        "Reference audio exceeds the size limit",
      );
    }
  }
  if (input.mode !== "design" && instructions && !caps.supportsInstructions) {
    throw new TtsRequestError(
      "tts_instructions_unsupported",
      `Model ${input.model} is not declared to accept instructions`,
    );
  }
  const body: Record<string, unknown> = {
    model: input.model,
    input: input.text,
    response_format: input.format,
  };
  if (input.mode === "preset") body.voice = input.voiceId;
  if (instructions) body.instructions = instructions;
  if (caps.speechDialect === "vllm_omni_qwen3") {
    body.task_type = TASK_TYPE[input.mode];
    if (input.mode === "reference_clone") {
      body.ref_audio = input.reference.audioDataUri;
      body.ref_text = input.reference.transcript;
    }
    if (input.language && caps.languages.length > 0) body.language = input.language;
  }
  return body;
}

/**
 * 按 provider def 构造 TTS transport：baseUrl 取 `inputValues.baseUrl`，回退到 def 的默认值并去掉尾部斜杠，
 * 两者都没有时抛错；请求固定发往 `endpoints.submitPath`，鉴权头也用 def 声明的 header 与 prefix。
 *
 * `synthesize` 的两个失败语义：非 2xx 抛 `TTS request failed (status): <响应体>`；响应体为空音频也抛错
 * ——都不会返回半个结果。
 */
export function createTtsTransport(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
): TtsTransport {
  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  const headers = {
    "Content-Type": "application/json",
    [def.endpoints.authHeader]: `${def.endpoints.authPrefix}${config.inputValues.apiKey ?? ""}`,
  };

  return {
    async synthesize(input) {
      const declared = def.models.find((m) => m.kind === "tts" && m.modelName === input.model);
      const caps = declared?.kind === "tts" ? declared : undefined;
      const body = buildSpeechBody(input, {
        voiceModes: caps?.voiceModes ?? ["preset"],
        speechDialect: caps?.speechDialect ?? "openai",
        supportsInstructions: caps?.supportsInstructions ?? false,
        languages: caps?.languages ?? [],
      });
      const res = await fetchImpl(providerEndpointUrl(def, config, def.endpoints.submitPath), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`TTS request failed (${res.status}): ${await res.text()}`);
      const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "audio/mpeg";
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0) throw new Error("TTS endpoint returned no audio");
      return { bytes, contentType };
    },
  };
}
