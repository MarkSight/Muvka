import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import { OpenAiImageRejectedError, runOpenAiImage } from "../openaiImage.js";

const DEF: ProviderDef = {
  id: "doubao-seedream",
  version: "1.0",
  name: "Doubao Image",
  description: "",
  transport: "openai_image",
  inputs: [
    { key: "baseUrl", label: "Base URL", type: "url", required: true, placeholder: "" },
    { key: "apiKey", label: "API Key", type: "password", required: true, placeholder: "" },
  ],
  endpoints: {
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    submitPath: "/images/generations",
    pollPath: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  models: [{ kind: "image", name: "Seedream", modelName: "doubao-seedream-4-0-250828" }],
  defaultConcurrency: 3,
  defaultRateLimitPerMin: 0,
} as unknown as ProviderDef;

function config(inputValues: Record<string, string>): ProviderConfig {
  return {
    id: "pcf_1",
    providerId: DEF.id,
    enabled: true,
    inputValues,
    enabledModels: [],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  } as unknown as ProviderConfig;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("runOpenAiImage", () => {
  it("POSTs to baseUrl + submitPath and returns the inline image URL", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return jsonResponse({
        model: "doubao-seedream-4-0-250828",
        created: 1,
        data: [{ url: "https://example.test/out.jpeg", size: "1152x864" }],
      });
    }) as unknown as typeof fetch;

    const result = await runOpenAiImage(
      DEF,
      config({ apiKey: "ark-abc" }),
      { model: "doubao-seedream-4-0-250828", prompt: "a red cube", size: "1K" },
      { fetchImpl },
    );

    expect(seen[0]!.url).toBe("https://ark.cn-beijing.volces.com/api/v3/images/generations");
    expect(seen[0]!.init?.method).toBe("POST");
    expect(result.urls).toEqual(["https://example.test/out.jpeg"]);
    expect(result.size).toBe("1152x864");
  });

  // 端点路径重复自愈（2026-10-08）：Base URL 粘成完整端点时不得把 submitPath 拼两遍。
  // 真实事故见 docs/fixlog/2026-10-08-端点路径重复自愈.md。
  it("self-heals a saved baseUrl that already ends with the submit path", async () => {
    const seen: { url: string }[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      seen.push({ url });
      return jsonResponse({ data: [{ url: "https://example.test/a.png" }] });
    }) as unknown as typeof fetch;

    await runOpenAiImage(
      DEF,
      config({
        apiKey: "ark-abc",
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
      }),
      { model: "doubao-seedream-4-0-250828", prompt: "p" },
      { fetchImpl },
    );

    expect(seen[0]!.url).toBe("https://ark.cn-beijing.volces.com/api/plan/v3/images/generations");
  });

  it("sends the definition's own auth header and prefix", async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return jsonResponse({ data: [{ url: "https://example.test/a.png" }] });
    }) as unknown as typeof fetch;

    await runOpenAiImage(
      DEF,
      config({ apiKey: "ark-abc" }),
      { model: "m", prompt: "p" },
      {
        fetchImpl,
      },
    );

    expect((seen[0]!.headers as Record<string, string>).Authorization).toBe("Bearer ark-abc");
  });

  it("strips a redundant Bearer prefix the user pasted into the key", async () => {
    const seen: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return jsonResponse({ data: [{ url: "https://example.test/a.png" }] });
    }) as unknown as typeof fetch;

    await runOpenAiImage(
      DEF,
      config({ apiKey: "Bearer ark-abc" }),
      { model: "m", prompt: "p" },
      {
        fetchImpl,
      },
    );

    expect((seen[0]!.headers as Record<string, string>).Authorization).toBe("Bearer ark-abc");
  });

  it("surfaces the vendor's own error message for a 400", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            code: "InvalidEndpointOrModel.NotFound",
            message: "The model doubao-seedream-5.0-pro does not exist",
          },
        },
        404,
      ),
    ) as unknown as typeof fetch;

    await expect(
      runOpenAiImage(
        DEF,
        config({ apiKey: "ark-abc" }),
        { model: "bad", prompt: "p" },
        { fetchImpl },
      ),
    ).rejects.toThrow(/does not exist/);
  });

  it("reports the HTTP status on a rejected call", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "The API key format is incorrect" } }, 401),
    ) as unknown as typeof fetch;

    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "https://wrong" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OpenAiImageRejectedError);
    expect((error as OpenAiImageRejectedError).httpStatus).toBe(401);
  });

  it("fails loudly when the vendor returns no image at all", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
    await expect(
      runOpenAiImage(DEF, config({ apiKey: "k" }), { model: "m", prompt: "p" }, { fetchImpl }),
    ).rejects.toThrow(/no image URL/);
  });

  it("accepts a b64-only response but reports it has no URL", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: [{ b64_json: "AAAA" }] }),
    ) as unknown as typeof fetch;

    const result = await runOpenAiImage(
      DEF,
      config({ apiKey: "k" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    );
    expect(result.urls).toEqual([]);
    expect(result.b64).toEqual(["AAAA"]);
  });

  it("honours a user-supplied baseUrl on a non-fixed definition", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      seen.push(url);
      return jsonResponse({ data: [{ url: "https://example.test/a.png" }] });
    }) as unknown as typeof fetch;

    const def = {
      ...DEF,
      inputs: DEF.inputs.map((i) => ({ ...i })),
      endpoints: { ...DEF.endpoints, baseUrl: "" },
    } as unknown as ProviderDef;

    await runOpenAiImage(
      def,
      config({ apiKey: "k", baseUrl: "https://my-proxy.test/api/v3/" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    );
    expect(seen[0]).toBe("https://my-proxy.test/api/v3/images/generations");
  });
});
