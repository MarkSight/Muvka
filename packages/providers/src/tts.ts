import type { ProviderConfig, ProviderDef } from "@markartland/shared";

/**
 * Synchronous text-to-speech transport. Unlike image/video, speech endpoints
 * (e.g. OpenAI's /v1/audio/speech) return the audio bytes directly in the
 * response body — there is no job to poll. URLs and auth come from the
 * declarative provider def, never from executable vendor code.
 */

export interface TtsResult {
  bytes: Uint8Array;
  contentType: string;
}

export interface TtsTransport {
  synthesize(input: { text: string; voiceId: string; model: string }): Promise<TtsResult>;
}

export function createTtsTransport(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
): TtsTransport {
  const baseUrl = (config.inputValues.baseUrl || def.endpoints.baseUrl).replace(/\/$/, "");
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  const headers = {
    "Content-Type": "application/json",
    [def.endpoints.authHeader]: `${def.endpoints.authPrefix}${config.inputValues.apiKey ?? ""}`,
  };

  return {
    async synthesize({ text, voiceId, model }) {
      const res = await fetchImpl(baseUrl + def.endpoints.submitPath, {
        method: "POST",
        headers,
        // OpenAI-compatible speech body; harmless extras are ignored by servers.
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
