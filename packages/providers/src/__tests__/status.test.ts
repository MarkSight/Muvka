import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { checkConnection, probeProviderModel } from "../status.js";

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "cfg_1",
    providerId: "test",
    enabled: true,
    concurrency: null,
    rateLimitPerMin: null,
    inputValues: {},
    enabledModels: [],
    lastTestAt: null,
    lastTestOk: null,
    ...overrides,
  };
}

function fakeFetch(status: number | Error): typeof fetch {
  return (async (url: string) => {
    if (status instanceof Error) throw status;
    return { ok: status >= 200 && status < 300, status, url } as Response;
  }) as typeof fetch;
}

describe("checkConnection", () => {
  const ttsDef = BUILTIN_PROVIDERS.find(
    (p) => p.id === "qwen3-tts-customvoice-local",
  ) as ProviderDef;

  it("defaults the self-hosted TTS builtin to serial, matching the single-GPU comfyui builtin", () => {
    expect(ttsDef.defaultConcurrency).toBe(1);
  });

  it("pings the self-hosted TTS server's /v1/models instead of guessing from config", async () => {
    let requestedUrl = "";
    const fetchImpl = (async (url: string) => {
      requestedUrl = url;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    const status = await checkConnection(
      ttsDef,
      config({ providerId: ttsDef.id, inputValues: { baseUrl: "http://127.0.0.1:8003" } }),
      fetchImpl,
    );

    expect(requestedUrl).toBe("http://127.0.0.1:8003/v1/models");
    expect(status.state).toBe("connected");
  });

  it("reports the TTS server disconnected when the ping fails", async () => {
    const status = await checkConnection(
      ttsDef,
      config({ providerId: ttsDef.id, inputValues: { baseUrl: "http://127.0.0.1:8003" } }),
      fakeFetch(new Error("ECONNREFUSED")),
    );
    expect(status.state).toBe("disconnected");
  });

  it("reports a generic_tts provider disconnected with no base URL configured", async () => {
    const genericTtsDef: ProviderDef = {
      ...ttsDef,
      id: "test-generic-tts",
      endpoints: { ...ttsDef.endpoints, baseUrl: "" },
    };
    const status = await checkConnection(
      genericTtsDef,
      config({ providerId: genericTtsDef.id, inputValues: {} }),
      fakeFetch(200),
    );
    expect(status.state).toBe("disconnected");
    expect(status.detail).toBe("no base URL");
  });

  it("treats official MiniMax as configured without spending a remote request", async () => {
    const minimax = BUILTIN_PROVIDERS.find((provider) => provider.id === "minimax") as ProviderDef;
    let called = false;
    const status = await checkConnection(
      minimax,
      config({ providerId: minimax.id, inputValues: { apiKey: "secret" } }),
      (async () => {
        called = true;
        throw new Error("should not probe remote MiniMax");
      }) as typeof fetch,
    );
    expect(status).toMatchObject({
      providerId: "minimax",
      state: "unknown",
      detail: "key configured",
    });
    expect(called).toBe(false);
  });

  it("still reports openai_compatible and comfyui via a real ping (regression)", async () => {
    const openaiDef: ProviderDef = {
      id: "test-openai",
      version: "1.0",
      name: "Test",
      description: "",
      transport: "openai_compatible",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [],
      endpoints: { baseUrl: "", submitPath: "", pollPath: "", authHeader: "", authPrefix: "" },
      models: [],
    };
    const connected = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "http://example.test/v1" } }),
      fakeFetch(200),
    );
    expect(connected.state).toBe("connected");

    const comfyDef: ProviderDef = { ...openaiDef, id: "comfyui", transport: "comfyui" };
    const disconnected = await checkConnection(
      comfyDef,
      config({ inputValues: { baseUrl: "http://example.test" } }),
      fakeFetch(500),
    );
    expect(disconnected.state).toBe("disconnected");
  });

  // The whole point of the extended coverage: a real probe must produce a
  // verdict, because "unknown" persists as null and leaves the card stuck on
  // 未测试 no matter how many times the user clicks 测试连接.
  describe("vendor video transports now report a real verdict", () => {
    const BUILTIN = (id: string): ProviderDef => {
      const def = BUILTIN_PROVIDERS.find((provider) => provider.id === id);
      if (!def) throw new Error(`missing builtin ${id}`);
      return def as ProviderDef;
    };

    it("probes Seedance on Volcengine Ark's /models and reports connected", async () => {
      let requestedUrl = "";
      const def = BUILTIN("seedance-volcengine");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "secret" } }),
        (async (url: string) => {
          requestedUrl = url;
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch,
      );
      expect(requestedUrl).toBe("https://ark.cn-beijing.volces.com/api/v3/models");
      expect(status.state).toBe("connected");
    });

    it("reports a rejected Ark key as disconnected, never as unknown", async () => {
      const def = BUILTIN("seedance-volcengine");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "wrong" } }),
        fakeFetch(401),
      );
      expect(status.state).toBe("disconnected");
      expect(status.detail).toContain("credentials rejected");
    });

    it("probes MiniMax video via /v1/models, not the 200-on-auth-failure query route", async () => {
      let requestedUrl = "";
      const def = BUILTIN("hailuo-minimax");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "secret" } }),
        (async (url: string) => {
          requestedUrl = url;
          return { ok: false, status: 401 } as Response;
        }) as typeof fetch,
      );
      // The query route answers HTTP 200 with status_code 1004 on a bad key,
      // so it must not be the probe target.
      expect(requestedUrl).toBe("https://api.minimaxi.com/v1/models");
      expect(status.state).toBe("disconnected");
    });

    it("probes Vidu with a NUMERIC task id and treats its 400 as reachable", async () => {
      let requestedUrl = "";
      const def = BUILTIN("vidu");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "secret" } }),
        (async (url: string) => {
          requestedUrl = url;
          return { ok: false, status: 400 } as Response;
        }) as typeof fetch,
      );
      // A non-numeric id is rejected by Vidu's parser before auth is even
      // evaluated, which would mask a bad key as "reachable".
      expect(requestedUrl).toBe("https://api.vidu.cn/ent/v2/tasks/0/creations");
      expect(status.state).toBe("connected");
    });

    it("still reports a Vidu auth rejection as disconnected despite the 400-as-reachable rule", async () => {
      const def = BUILTIN("vidu");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "wrong" } }),
        fakeFetch(403),
      );
      expect(status.state).toBe("disconnected");
      expect(status.detail).toContain("credentials rejected");
    });

    it("probes DashScope on its declared /api/v1 base", async () => {
      let requestedUrl = "";
      const def = BUILTIN("wan-dashscope");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "secret" } }),
        (async (url: string) => {
          requestedUrl = url;
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch,
      );
      expect(requestedUrl).toBe("https://dashscope.aliyuncs.com/api/v1/models");
      expect(status.state).toBe("connected");
    });

    it("probes Kling with a numeric sentinel task id on the unified /tasks read path", async () => {
      let requestedUrl = "";
      const def = BUILTIN("kling");
      // A business-level "no such task" (non-2xx in this fake) must read as
      // reachable — only a 401/403 credential rejection counts as disconnected.
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "secret" } }),
        (async (url: string) => {
          requestedUrl = url;
          return { ok: false, status: 400 } as Response;
        }) as typeof fetch,
      );
      expect(requestedUrl).toBe("https://api-singapore.klingai.com/tasks?task_ids=0");
      expect(status.state).toBe("connected");
    });

    it("still reports a Kling auth rejection as disconnected despite the sentinel rule", async () => {
      const def = BUILTIN("kling");
      const status = await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "wrong" } }),
        fakeFetch(401),
      );
      expect(status.state).toBe("disconnected");
      expect(status.detail).toContain("credentials rejected");
    });

    it("sends each vendor's own auth header rather than a hardcoded Bearer", async () => {
      // MiniMax authenticates with x-api-key and no prefix; sending
      // `Authorization: Bearer` would report a valid key as rejected.
      let seenHeader = "";
      const def = BUILTIN("hailuo-minimax");
      await checkConnection(
        def,
        config({ providerId: def.id, inputValues: { apiKey: "abc123" } }),
        (async (_url: string, init: RequestInit) => {
          seenHeader = String((init.headers as Record<string, string>)?.Authorization ?? "");
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch,
      );
      expect(seenHeader).toBe("Bearer abc123");
    });

    it("keeps a generic_async_job connection inconclusive rather than inventing a probe", async () => {
      const def: ProviderDef = {
        id: "test-generic-async",
        version: "1.0",
        name: "Test",
        description: "",
        transport: "generic_async_job",
        defaultConcurrency: 1,
        defaultRateLimitPerMin: 0,
        inputs: [],
        endpoints: {
          baseUrl: "http://example.test",
          submitPath: "/submit",
          pollPath: "/poll",
          authHeader: "Authorization",
          authPrefix: "Bearer ",
        },
        models: [],
      };
      const status = await checkConnection(
        def,
        config({ inputValues: { apiKey: "secret" } }),
        fakeFetch(new Error("must not be called")),
      );
      expect(status).toMatchObject({ state: "unknown", detail: "configured" });
    });

    it("reports a video connection with no base URL as disconnected", async () => {
      const def = BUILTIN("seedance-volcengine");
      const noUrl: ProviderDef = {
        ...def,
        endpoints: { ...def.endpoints, baseUrl: "" },
        inputs: [],
      };
      const status = await checkConnection(noUrl, config({ inputValues: {} }), fakeFetch(200));
      expect(status.state).toBe("disconnected");
      expect(status.detail).toBe("no base URL");
    });
  });
});

describe("probeProviderModel", () => {
  const openaiDef: ProviderDef = {
    id: "personal_test",
    version: "1.0",
    name: "Test",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: { baseUrl: "", submitPath: "", pollPath: "", authHeader: "", authPrefix: "" },
    models: [],
  };

  function listingFetch(ids: string[], status = 200): typeof fetch {
    return (async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ data: ids.map((id) => ({ id })) }),
    })) as unknown as typeof fetch;
  }

  it("confirms a hand-typed model that the endpoint really lists", async () => {
    const result = await probeProviderModel(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/v3" } }),
      "doubao-pro-32k",
      listingFetch(["doubao-pro-32k", "doubao-lite-32k"]),
    );
    expect(result).toMatchObject({ ok: true, code: null, httpStatus: 200 });
    expect(result.listedModelNames).toEqual(["doubao-pro-32k", "doubao-lite-32k"]);
  });

  it("reports a typo'd model id as not found rather than as a broken connection", async () => {
    const result = await probeProviderModel(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/v3" } }),
      "doubao-pro-33k",
      listingFetch(["doubao-pro-32k"]),
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe("model_probe_not_found");
  });

  it("distinguishes an auth failure from an unreachable host", async () => {
    const unauthorized = await probeProviderModel(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test", apiKey: "bad" } }),
      "m",
      fakeFetch(401),
    );
    expect(unauthorized.code).toBe("model_probe_auth_failed");

    const unreachable = await probeProviderModel(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test" } }),
      "m",
      fakeFetch(new Error("ECONNREFUSED")),
    );
    expect(unreachable.code).toBe("model_probe_unreachable");
    expect(unreachable.httpStatus).toBeNull();
  });

  it("never reports success without a base URL", async () => {
    let called = false;
    const result = await probeProviderModel(
      openaiDef,
      config({ inputValues: {} }),
      "m",
      (async () => {
        called = true;
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
    );
    expect(result).toMatchObject({ ok: false, code: "model_probe_no_endpoint" });
    expect(called).toBe(false);
  });

  it("refuses to fake a verdict for a transport with no listing endpoint", async () => {
    const comfyDef: ProviderDef = { ...openaiDef, id: "comfyui", transport: "comfyui" };
    const result = await probeProviderModel(
      comfyDef,
      config({ inputValues: { baseUrl: "http://example.test" } }),
      "anything",
      fakeFetch(200),
    );
    expect(result.ok).toBeNull();
    expect(result.code).toBe("model_probe_unsupported");
  });
  it("畸形远端列表显示响应错误，不声称模型不存在", async () => {
    const cfg = config({ inputValues: { baseUrl: "https://example.test/v1" } });
    for (const body of ["not-json", JSON.stringify({ models: [] })]) {
      const fetchImpl: typeof fetch = async () => new Response(body);
      expect((await probeProviderModel(openaiDef, cfg, "m", fetchImpl)).code).toBe(
        "model_probe_invalid_response",
      );
    }
  });

  // 回归来源：docs/fixlog/2026-10-01-media-connections.md。
  it.each(["openai_image", "seedance_ark"] as const)(
    "%s 媒体模型从远端清单验证",
    async (transport) => {
      expect(
        (
          await probeProviderModel(
            { ...openaiDef, transport },
            config({ inputValues: { baseUrl: "https://example.test/api/v3" } }),
            "media-1",
            listingFetch(["media-1"]),
          )
        ).ok,
      ).toBe(true);
    },
  );
  it.each([404, 405])("模型列表 HTTP %s 只能标记未验证", async (status) => {
    expect(
      await probeProviderModel(
        openaiDef,
        config({ inputValues: { baseUrl: "https://example.test/v1" } }),
        "m",
        fakeFetch(status),
      ),
    ).toMatchObject({ ok: null, code: "model_probe_unsupported" });
  });
  it("语音 API 前缀用于请求和探测，不重复 v1，根主机也可接入", async () => {
    const def: ProviderDef = {
      ...openaiDef,
      transport: "generic_tts",
      endpoints: { ...openaiDef.endpoints, submitPath: "/audio/speech" },
    };
    for (const baseUrl of ["https://example.test/v1", "https://example.test"]) {
      const calls: string[] = [];
      const fetchImpl: typeof fetch = async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ data: [{ id: "m" }] }));
      };
      expect(
        (await checkConnection(def, config({ inputValues: { baseUrl } }), fetchImpl)).state,
      ).toBe("connected");
      expect(
        (await probeProviderModel(def, config({ inputValues: { baseUrl } }), "m", fetchImpl)).ok,
      ).toBe(true);
      expect(calls).toEqual(["https://example.test/v1/models", "https://example.test/v1/models"]);
    }
  });
  it("语音没有列表时未验证，拒绝凭证时仍失败", async () => {
    const def: ProviderDef = {
      ...openaiDef,
      transport: "generic_tts",
      endpoints: { ...openaiDef.endpoints, submitPath: "/audio/speech" },
    };
    const cfg = config({ inputValues: { baseUrl: "https://example.test/v1" } });
    expect((await checkConnection(def, cfg, fakeFetch(404))).state).toBe("unknown");
    expect((await checkConnection(def, cfg, fakeFetch(401))).state).toBe("disconnected");
  });
});
