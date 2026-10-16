import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import { AsyncJobSubmissionUnknownError } from "../asyncJob.js";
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

// 回归说明：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
describe("regression: 同步图片区分明确拒绝与受理不明并禁止重复提交（2026-10-16-漫剧全流程故障修复）", () => {
  it.each([400, 401, 403, 404, 422])("HTTP %i 明确拒绝时禁止重试", async (status) => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "Rejected input" } }, status),
    );
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenAiImageRejectedError);
    expect(error).toMatchObject({
      code: "provider_rejected",
      httpStatus: status,
      retry: { retry: false },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("HTTP 429 明确拒绝时允许沿用任务重试策略", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: "Rate limited" } }, 429));
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenAiImageRejectedError);
    expect(error).toMatchObject({
      code: "provider_rejected",
      httpStatus: 429,
      retry: { retry: true },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([408, 500, 502, 503, 504])("HTTP %i 按可能已受理处理并禁止重复提交", async (status) => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "Upstream failure" } }, status),
    );
    const startedAt = Date.now();
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
    expect(error).not.toBeInstanceOf(OpenAiImageRejectedError);
    expect(error).toMatchObject({
      code: "submission_unknown",
      retry: { retry: false, nextAction: "recover_remote" },
    });
    expect((error as AsyncJobSubmissionUnknownError).submittedAtMs).toBeGreaterThanOrEqual(
      startedAt,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("网络失败保留远端结果不明分类并禁止重试", async () => {
    const cause = new TypeError("Connection reset after sending the image request");
    const fetchImpl = vi.fn(async () => {
      throw cause;
    });
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
    expect(error).toMatchObject({ code: "submission_unknown", retry: { retry: false } });
    expect((error as Error).cause).toMatchObject({ message: cause.message });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("成功响应读取正文中断后禁止再次提交", async () => {
    const cause = new Error("Response stream disconnected");
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(cause);
            },
          }),
          { status: 200 },
        ),
    );
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
    expect(error).toMatchObject({ code: "submission_unknown", retry: { retry: false } });
    expect((error as Error).cause).toMatchObject({ message: cause.message });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["not-json", "null", "[]", "42", "{}", '{"data":[]}', '{"data":[{"url":42}]}'])(
    "已受理但响应不可用时禁止重试：%s",
    async (body) => {
      const fetchImpl = vi.fn(async () => new Response(body, { status: 200 }));
      const error = await runOpenAiImage(
        DEF,
        config({ apiKey: "test-key" }),
        { model: "m", prompt: "p" },
        { fetchImpl },
      ).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
      expect(error).not.toBeInstanceOf(OpenAiImageRejectedError);
      expect(error).toMatchObject({ code: "submission_unknown", retry: { retry: false } });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each([400, 500])("远端错误消息类型无效时仍保留 HTTP %i 分类", async (status) => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 42 } }, status));
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "test-key" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(
      status === 400 ? OpenAiImageRejectedError : AsyncJobSubmissionUnknownError,
    );
    expect(error).toMatchObject({ retry: { retry: false } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([{ data: [{ url: "  " }] }, { data: [{ b64_json: " \n " }] }])(
    "图片字段只有空白时不视为生成完成：%j",
    async (body) => {
      const fetchImpl = vi.fn(async () => jsonResponse(body));
      const error = await runOpenAiImage(
        DEF,
        config({ apiKey: "test-key" }),
        { model: "m", prompt: "p" },
        { fetchImpl },
      ).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
      expect(error).toMatchObject({ retry: { retry: false } });
    },
  );
  it.each([400, 500])("HTTP %i 失败诊断移除凭证", async (status) => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ error: { message: "Rejected Bearer test-secret-token" } }, status),
    );
    const error = await runOpenAiImage(
      DEF,
      config({ apiKey: "Bearer test-secret-token" }),
      { model: "m", prompt: "p" },
      { fetchImpl },
    ).catch((error: unknown) => error);

    expect((error as Error).message).not.toContain("test-secret-token");
    if (status === 500) {
      expect(error).toBeInstanceOf(AsyncJobSubmissionUnknownError);
      expect((error as Error).cause).toMatchObject({
        message: expect.stringContaining("[redacted]"),
      });
      expect(String((error as Error).cause)).not.toContain("test-secret-token");
    } else {
      expect((error as Error).message).toContain("[redacted]");
    }
  });
  it("派发前 signal 已取消时不提交请求", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Cancelled before image dispatch"));
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ data: [{ url: "https://example.test/image.png" }] }),
    );

    await expect(
      runOpenAiImage(
        DEF,
        config({ apiKey: "test-key" }),
        { model: "m", prompt: "p" },
        { fetchImpl, signal: controller.signal },
      ),
    ).rejects.toBe(controller.signal.reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
