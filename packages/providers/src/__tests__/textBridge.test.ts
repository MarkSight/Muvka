import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";
import {
  OPENAI_COMPATIBLE_MAX_IMAGE_BYTES,
  createOpenAICompatibleFetch,
  resolveTextModel,
} from "../textBridge.js";

const providerDef: ProviderDef = {
  id: "openai-compatible",
  version: "1.0",
  name: "OpenAI-Compatible",
  description: "",
  transport: "openai_compatible",
  defaultConcurrency: 1,
  defaultRateLimitPerMin: 0,
  inputs: [],
  endpoints: {
    baseUrl: "https://example.test/v1",
    submitPath: "",
    pollPath: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  models: [
    {
      kind: "text",
      name: "Vision test",
      modelName: "vision-test",
      supportsThinking: false,
      contextWindow: 1000,
      maxOutputTokens: 100,
      supportsPromptCache: false,
    },
  ],
};

const providerConfig: ProviderConfig = {
  id: "cfg_1",
  providerId: "openai-compatible",
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: { apiKey: "key" },
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
};

const minimaxProviderDef: ProviderDef = {
  id: "minimax",
  version: "1.0",
  name: "MiniMax",
  description: "",
  transport: "minimax",
  defaultConcurrency: 4,
  defaultRateLimitPerMin: 0,
  inputs: [],
  endpoints: {
    baseUrl: "https://api.minimax.io/anthropic/v1",
    submitPath: "",
    pollPath: "",
    authHeader: "x-api-key",
    authPrefix: "",
  },
  models: [
    {
      kind: "text",
      name: "MiniMax M3",
      modelName: "minimax-m3",
      supportsThinking: true,
      contextWindow: 1000,
      maxOutputTokens: 100,
      supportsPromptCache: false,
    },
  ],
};

const minimaxProviderConfig: ProviderConfig = {
  id: "cfg_minimax",
  providerId: "minimax",
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: { apiKey: "minimax-secret" },
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
};

const response = JSON.stringify({
  id: "chatcmpl_test",
  object: "chat.completion",
  created: 0,
  model: "vision-test",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: "ok" },
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

function captureFetch(captured: { body?: string }): typeof fetch {
  return async (_url, init) => {
    captured.body = String(init?.body);
    return new Response(response, { status: 200, headers: { "content-type": "application/json" } });
  };
}

describe("openai-compatible vision transport", () => {
  it("keeps the pure-text request body byte-for-byte equal to its pre-image baseline", async () => {
    const captured: { body?: string } = {};
    await generateText({
      model: resolveTextModel(providerDef, providerConfig, "vision-test", captureFetch(captured)),
      messages: [{ role: "user", content: "inspect assets" }],
    });

    const baseline = JSON.stringify(
      JSON.parse(
        readFileSync(
          new URL("./fixtures/openai-compatible-text-payload.baseline.json", import.meta.url),
          "utf8",
        ),
      ),
    );
    expect(captured.body).toBe(baseline);
  });

  it("serializes a text plus remote image message as OpenAI-compatible content parts", async () => {
    const captured: { body?: string } = {};
    await generateText({
      model: resolveTextModel(providerDef, providerConfig, "vision-test", captureFetch(captured)),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Extract visible traits." },
            {
              type: "file",
              mediaType: "image/png",
              data: "data:image/png;base64,aGVybw==",
            },
          ],
        },
      ],
    });

    expect(JSON.parse(captured.body ?? "")).toMatchObject({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Extract visible traits." },
            { type: "image_url", image_url: { url: "data:image/png;base64,aGVybw==" } },
          ],
        },
      ],
    });
  });

  it("materializes local image references and rejects deterministic image limits", async () => {
    const root = mkdtempSync(join(tmpdir(), "markartland-vision-"));
    const imagePath = join(root, "hero.png");
    writeFileSync(imagePath, Buffer.from("png-bytes"));
    try {
      const captured: { body?: string } = {};
      const visionFetch = createOpenAICompatibleFetch(captureFetch(captured), (ref) =>
        ref === "storage/hero.png" ? imagePath : ref,
      );
      const body = JSON.stringify({
        model: "vision-test",
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "storage/hero.png" } }],
          },
        ],
      });
      await visionFetch("https://example.test/v1/chat/completions", {
        method: "POST",
        body,
      });
      expect(captured.body).toContain("data:image/png;base64,");
      expect(JSON.parse(captured.body ?? "").messages[0].content[0].image_url.url).toBe(
        `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`,
      );

      const tooMany = JSON.stringify({
        messages: [
          {
            role: "user",
            content: Array.from({ length: 5 }, (_, index) => ({
              type: "image_url",
              image_url: { url: `https://assets.example.test/${index}.png` },
            })),
          },
        ],
      });
      await expect(
        visionFetch("https://example.test/v1/chat/completions", { method: "POST", body: tooMany }),
      ).rejects.toThrow("vision_image_count_exceeded");

      const largePath = join(root, "large.png");
      writeFileSync(largePath, Buffer.alloc(OPENAI_COMPATIBLE_MAX_IMAGE_BYTES + 1));
      const byteLimitedFetch = createOpenAICompatibleFetch(captureFetch({}), (ref) =>
        ref === "storage/large.png" ? largePath : ref,
      );
      await expect(
        byteLimitedFetch("https://example.test/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({
            messages: [
              {
                role: "user",
                content: [{ type: "image_url", image_url: { url: "storage/large.png" } }],
              },
            ],
          }),
        }),
      ).rejects.toThrow("vision_image_bytes_exceeded");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("official MiniMax text transport", () => {
  it("uses the official Anthropic-compatible endpoint and headers", async () => {
    const captured: { url?: string; headers?: Headers; body?: string } = {};
    const fetchImpl: typeof fetch = async (url, init) => {
      captured.url = String(url);
      captured.headers = new Headers(init?.headers);
      captured.body = String(init?.body);
      return Response.json({
        id: "msg_minimax_test",
        type: "message",
        role: "assistant",
        model: "minimax-m3",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    };

    const result = await generateText({
      model: resolveTextModel(minimaxProviderDef, minimaxProviderConfig, "minimax-m3", fetchImpl),
      prompt: "hello",
      maxOutputTokens: 32,
    });

    expect(result.text).toBe("ok");
    expect(captured.url).toBe("https://api.minimax.io/anthropic/v1/messages");
    expect(captured.headers?.get("x-api-key")).toBe("minimax-secret");
    expect(captured.headers?.get("anthropic-version")).toBe("2023-06-01");
    expect(JSON.parse(captured.body ?? "")).toMatchObject({
      model: "minimax-m3",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    });
  });
});

/**
 * 设置页的「API 格式」写的就是 `endpoints.authHeader` / `authPrefix`（见
 * `apps/web/src/components/settings/apiFormat.ts`）。这里钉住它们真的会出现在请求上——
 * 在此之前这两个字段对文本生成是死配置，用户改了没有任何效果。
 */
describe("openai-compatible declared auth header", () => {
  function headerFetch(captured: { headers?: Headers }): typeof fetch {
    return async (_url, init) => {
      captured.headers = new Headers(init?.headers);
      return new Response(response, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
  }

  it("keeps Authorization: Bearer <key> for the default declaration", async () => {
    const captured: { headers?: Headers } = {};
    await generateText({
      model: resolveTextModel(providerDef, providerConfig, "vision-test", headerFetch(captured)),
      prompt: "hello",
    });
    expect(captured.headers?.get("authorization")).toBe("Bearer key");
  });

  it("sends the declared header instead of the SDK default when the connection asks for x-api-key", async () => {
    const captured: { headers?: Headers } = {};
    const declared: ProviderDef = {
      ...providerDef,
      endpoints: { ...providerDef.endpoints, authHeader: "x-api-key", authPrefix: "" },
    };
    await generateText({
      model: resolveTextModel(declared, providerConfig, "vision-test", headerFetch(captured)),
      prompt: "hello",
    });
    expect(captured.headers?.get("x-api-key")).toBe("key");
    // SDK 自己拼的 Authorization 不能再出现：有些网关见到不认识的鉴权头会直接 401。
    expect(captured.headers?.get("authorization")).toBeNull();
  });

  it("honors a non-Bearer prefix", async () => {
    const captured: { headers?: Headers } = {};
    const declared: ProviderDef = {
      ...providerDef,
      endpoints: { ...providerDef.endpoints, authPrefix: "Token " },
    };
    await generateText({
      model: resolveTextModel(declared, providerConfig, "vision-test", headerFetch(captured)),
      prompt: "hello",
    });
    expect(captured.headers?.get("authorization")).toBe("Token key");
  });
});
