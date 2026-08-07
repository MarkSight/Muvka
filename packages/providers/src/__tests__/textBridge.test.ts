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
