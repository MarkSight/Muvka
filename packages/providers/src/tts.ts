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

/** 语音合成 transport。`voiceId` 由调用方解析好再传入，本层不做音色匹配。 */
export interface TtsTransport {
  synthesize(input: { text: string; voiceId: string; model: string }): Promise<TtsResult>;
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
    async synthesize({ text, voiceId, model }) {
      const res = await fetchImpl(providerEndpointUrl(def, config, def.endpoints.submitPath), {
        method: "POST",
        headers,
        // OpenAI 兼容的语音请求体；服务端会忽略多余的字段。
        body: JSON.stringify({ model, input: text, voice: voiceId, response_format: "mp3" }),
      });
      if (!res.ok) throw new Error(`TTS request failed (${res.status}): ${await res.text()}`);
      const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "audio/mpeg";
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0) throw new Error("TTS endpoint returned no audio");
      return { bytes, contentType };
    },
  };
}
