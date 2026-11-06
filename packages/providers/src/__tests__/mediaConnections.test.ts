import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  PersonalProviderDefinitionInputSchema,
  type ProviderConfig,
  buildPersonalProviderDefinition,
} from "@muvka/shared";
import { ProviderDefSchema } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { createAsyncJobTransport } from "../asyncJob.js";
import { runOpenAiImage } from "../openaiImage.js";
import { checkConnection, probeProviderModel } from "../status.js";
import { createTtsTransport } from "../tts.js";

// 回归来源：docs/fixlog/2026-10-01-media-connections.md。
// 使用真实本地 HTTP，覆盖表单同形 definition → adapter → 路径/鉴权/媒体响应。
describe("regression: 文字以外的自定义模型接入失败（2026-10-01）", () => {
  it("旧语音路径含v1时不重复拼接，fixed官方主机不被旧配置覆盖", async () => {
    const def = ProviderDefSchema.parse({
      id: "tts",
      name: "语音",
      transport: "generic_tts",
      inputs: [{ key: "baseUrl", label: "URL", type: "url", fixed: true }],
      endpoints: { baseUrl: "https://official.test/v1", submitPath: "/v1/audio/speech" },
      models: [{ kind: "tts", name: "s", modelName: "s" }],
    });
    const config: ProviderConfig = {
      id: "cfg",
      providerId: def.id,
      enabled: true,
      inputValues: { baseUrl: "https://stale.test", apiKey: "fixture" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    };
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      calls.push(String(url));
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    };
    await createTtsTransport(def, config, fetchImpl).synthesize({
      mode: "preset",
      model: "s",
      text: "你好",
      voiceId: "v",
      format: "mp3",
    });
    expect(calls).toEqual(["https://official.test/v1/audio/speech"]);
    calls.length = 0;
    await createTtsTransport(
      { ...def, endpoints: { ...def.endpoints, baseUrl: "https://official.test" } },
      config,
      fetchImpl,
    ).synthesize({ mode: "preset", model: "s", text: "你好", voiceId: "v", format: "mp3" });
    expect(calls).toEqual(["https://official.test/v1/audio/speech"]);
  });
  it("图片、视频、语音默认接入都请求各自端点并得到结果", async () => {
    const calls: { url: string; authorization: string | undefined; body: unknown }[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      calls.push({
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      });
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "speech-1" }] }));
      if (req.url === "/v1/audio/speech") {
        res.setHeader("Content-Type", "audio/mpeg");
        return res.end(Buffer.from([1, 2, 3]));
      }
      if (req.url === "/v1/images/generations")
        return res.end(JSON.stringify({ data: [{ url: "https://media.test/image.png" }] }));
      if (req.url === "/v1/videos/generations") return res.end(JSON.stringify({ id: "video/1" }));
      if (req.url === "/v1/videos/tasks/video%2F1")
        return res.end(
          JSON.stringify({ status: "succeeded", url: "https://media.test/video.mp4" }),
        );
      res.statusCode = 404;
      res.end("wrong media path");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const definition = (
      kind: "image" | "video" | "tts",
      transport: "openai_image" | "generic_async_job" | "generic_tts",
      modelName: string,
    ) =>
      buildPersonalProviderDefinition(
        PersonalProviderDefinitionInputSchema.parse({
          name: "媒体接入",
          capabilities: [kind],
          transport,
          endpoints: {},
          models: [{ kind, modelName }],
        }),
        `personal_${kind}`,
      );
    const config = (providerId: string): ProviderConfig => ({
      id: "cfg",
      providerId,
      enabled: true,
      inputValues: { baseUrl, apiKey: "fixture-key" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    });
    try {
      const image = definition("image", "openai_image", "image-1");
      expect(
        (
          await runOpenAiImage(
            image,
            config(image.id),
            { model: "image-1", prompt: "猫" },
            { fetchImpl: fetch },
          )
        ).urls,
      ).toEqual(["https://media.test/image.png"]);
      const video = definition("video", "generic_async_job", "video-1");
      const job = createAsyncJobTransport(video, config(video.id), fetch);
      const receipt = await job.submit({ model: "video-1", prompt: "猫奔跑" });
      expect(await job.poll(receipt.jobId)).toEqual({
        state: "succeeded",
        resultUrl: "https://media.test/video.mp4",
      });
      const tts = definition("tts", "generic_tts", "speech-1");
      expect(
        (
          await createTtsTransport(tts, config(tts.id), fetch).synthesize({
            mode: "preset",
            text: "你好",
            voiceId: "alloy",
            model: "speech-1",
            format: "mp3",
          })
        ).bytes,
      ).toEqual(new Uint8Array([1, 2, 3]));
      expect((await checkConnection(tts, config(tts.id), fetch)).state).toBe("connected");
      expect((await probeProviderModel(tts, config(tts.id), "speech-1", fetch)).ok).toBe(true);
      expect(calls.every((call) => call.authorization === "Bearer fixture-key")).toBe(true);
      expect(calls.some((call) => call.url.includes("/v1/v1"))).toBe(false);
      expect(calls.find((call) => call.url.endsWith("/audio/speech"))?.body).toEqual({
        model: "speech-1",
        input: "你好",
        voice: "alloy",
        response_format: "mp3",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
