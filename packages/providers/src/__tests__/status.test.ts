import type { ProviderConfig, ProviderDef } from "@muvka/shared";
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

  // regression: 火山 agent plan 网关不提供 /models，带有效密钥的列表探测 404 被判成
  // 未连接（docs/fixlog/2026-10-07-连接测试对无模型列表端点的判定.md）。网关不暴露
  // 列表不是断开证据：凭证被拒（401/403）与传输错误才是。
  it("regression: openai_compatible stays honest when the gateway serves no model listing (2026-10-07)", async () => {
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

    // 现场形态：凭证有效、网关不提供列表 → 404。必须是「无法判定」，不能是红色未连接。
    const noListing = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/plan/v3" } }),
      fakeFetch(404),
    );
    expect(noListing.state).toBe("unknown");
    expect(noListing.detail).toBe("model listing unavailable (HTTP 404)");

    const methodNotAllowed = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/plan/v3" } }),
      fakeFetch(405),
    );
    expect(methodNotAllowed.state).toBe("unknown");

    // 凭证被拒仍然是明确的断开，不能被列表缺失掩盖。
    const rejected = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/plan/v3" } }),
      fakeFetch(401),
    );
    expect(rejected.state).toBe("disconnected");
    expect(rejected.detail).toBe("credentials rejected (HTTP 401)");
  });

  // regression: 差分探测——「先鉴权后路由」的网关（火山 agent plan，现场取证 2026-10-07：
  // 无密钥与坏密钥均 401、有效密钥 404）上，带密钥 404 与无密钥 401 的差异证明凭证被接受，
  // 必须给 connected；停在「无法判定」会把一条可用连接留在灰色区，用户仍读成故障。
  it("regression: keyed 404 upgrades to connected when the anonymous differential hits the auth wall (2026-10-07)", async () => {
    const openaiDef: ProviderDef = {
      id: "test-openai",
      version: "1.0",
      name: "Test",
      description: "",
      transport: "openai_compatible",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [],
      endpoints: {
        baseUrl: "",
        submitPath: "",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [],
    };
    const calls: (Record<string, string> | undefined)[] = [];
    const planGateway = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      calls.push(init?.headers);
      return { ok: false, status: init?.headers ? 404 : 401 } as Response;
    }) as typeof fetch;

    const status = await checkConnection(
      openaiDef,
      config({
        inputValues: { baseUrl: "https://ark.example.test/api/plan/v3", apiKey: "sk-live" },
      }),
      planGateway,
    );
    expect(calls).toEqual([{ Authorization: "Bearer sk-live" }, undefined]);
    expect(status.state).toBe("connected");
    expect(status.detail).toBe("credential accepted; model listing unavailable (HTTP 404)");
  });

  // 差分拿不到证据时维持 keyed 的「无法判定」：无密钥同样 404（路由先于鉴权，404 与凭证无关）、
  // 差分请求自身失败、没配密钥（无从差分，也不得多发第二次请求）。
  it("regression: keyed 404 stays unknown when the anonymous differential proves nothing (2026-10-07)", async () => {
    const openaiDef: ProviderDef = {
      id: "test-openai",
      version: "1.0",
      name: "Test",
      description: "",
      transport: "openai_compatible",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [],
      endpoints: {
        baseUrl: "",
        submitPath: "",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [],
    };
    const withKey = config({
      inputValues: { baseUrl: "https://ark.example.test/api/plan/v3", apiKey: "sk-live" },
    });

    // 无密钥也 404：路由先于鉴权，404 与凭证无关，无从证明密钥被接受。
    const both404 = await checkConnection(openaiDef, withKey, fakeFetch(404));
    expect(both404.state).toBe("unknown");
    expect(both404.detail).toBe("model listing unavailable (HTTP 404)");

    // 差分请求自身失败（网络错误等）：拿不到差分证据，维持第一次的结论。
    const anonFails = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      if (init?.headers) return { ok: false, status: 404 } as Response;
      throw new Error("network down");
    }) as typeof fetch;
    const differentialFailed = await checkConnection(openaiDef, withKey, anonFails);
    expect(differentialFailed.state).toBe("unknown");
    expect(differentialFailed.detail).toBe("model listing unavailable (HTTP 404)");

    // 没配密钥：无从差分，且只发一次请求。
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return { ok: false, status: 404 } as Response;
    }) as typeof fetch;
    const noKey = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/plan/v3" } }),
      counting,
    );
    expect(calls).toBe(1);
    expect(noKey.state).toBe("unknown");
  });

  // regression: 图像个人连接与文本同族——「先鉴权后路由」的网关上（现场：豆包图像连接，
  // 2026-10-07 用户回访截图），带密钥 404 与无密钥 401 的差分同样证明凭证被接受，必须给
  // connected；停在「无法判定」会把可用图像连接留在灰色区。与 openai_compatible 同一契约，
  // 见 docs/designs/2026-10-07-连接测试对无模型列表端点的判定.md D-4。
  it("regression: openai_image upgrades a keyed listing 404 via the anonymous differential (2026-10-07)", async () => {
    const imageDef: ProviderDef = {
      id: "test-openai-image",
      version: "1.0",
      name: "Test",
      description: "",
      transport: "openai_image",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [],
      endpoints: {
        baseUrl: "",
        submitPath: "/images/generations",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [],
    };
    const calls: (Record<string, string> | undefined)[] = [];
    const authFirstGateway = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      calls.push(init?.headers);
      return { ok: false, status: init?.headers ? 404 : 401 } as Response;
    }) as typeof fetch;

    const status = await checkConnection(
      imageDef,
      config({
        inputValues: { baseUrl: "https://ark.example.test/api/v3", apiKey: "sk-live" },
      }),
      authFirstGateway,
    );
    expect(calls).toEqual([{ Authorization: "Bearer sk-live" }, undefined]);
    expect(status.state).toBe("connected");
    expect(status.detail).toBe("credential accepted; model listing unavailable (HTTP 404)");
  });

  it("regression: openai_image stays unknown when the anonymous differential proves nothing (2026-10-07)", async () => {
    const imageDef: ProviderDef = {
      id: "test-openai-image",
      version: "1.0",
      name: "Test",
      description: "",
      transport: "openai_image",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [],
      endpoints: {
        baseUrl: "",
        submitPath: "/images/generations",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [],
    };
    const withKey = config({
      inputValues: { baseUrl: "https://ark.example.test/api/v3", apiKey: "sk-live" },
    });

    // 无密钥也 404：路由先于鉴权，404 与凭证无关，无从证明密钥被接受，维持 keyed 结论。
    const both404 = await checkConnection(imageDef, withKey, fakeFetch(404));
    expect(both404.state).toBe("unknown");
    expect(both404.detail).toBe("model listing unavailable (HTTP 404)");

    // 没配密钥：无从差分，且只发一次请求。
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return { ok: false, status: 404 } as Response;
    }) as typeof fetch;
    const noKey = await checkConnection(
      imageDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/v3" } }),
      counting,
    );
    expect(calls).toBe(1);
    expect(noKey.state).toBe("unknown");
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

  it("redacts the credential from a transport error detail (2026-11-05 regression)", async () => {
    const secret = "sk-live-0123456789abcdef";
    const failing = fakeFetch(
      new Error(
        `connect failed: https://user:pw@ark.example.test/models?api_key=${secret} token ${secret}`,
      ),
    );
    const probe = await probeProviderModel(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test", apiKey: `Bearer ${secret}` } }),
      "m",
      failing,
    );
    expect(probe.code).toBe("model_probe_unreachable");
    expect(probe.detail).not.toContain(secret);
    expect(probe.detail).not.toContain("user:pw");
    expect(probe.detail).toContain("[redacted]");

    const status = await checkConnection(
      openaiDef,
      config({ inputValues: { baseUrl: "https://ark.example.test", apiKey: secret } }),
      failing,
    );
    expect(status.state).toBe("disconnected");
    expect(status.detail).not.toContain(secret);
    expect(status.detail).toContain("[redacted]");
  });

  it("redacts every password-typed input, not only apiKey", async () => {
    const def = {
      ...openaiDef,
      inputs: [
        ...openaiDef.inputs,
        {
          key: "orgSecret",
          label: "Org",
          type: "password" as const,
          required: false,
          placeholder: "",
          fixed: false,
        },
      ],
    } as ProviderDef;
    const status = await checkConnection(
      def,
      config({
        inputValues: {
          baseUrl: "https://ark.example.test",
          apiKey: "key-aaaa-1111",
          orgSecret: "org-bbbb-2222",
        },
      }),
      fakeFetch(new Error("failed org-bbbb-2222 and key-aaaa-1111")),
    );
    expect(status.detail).toBe("failed [redacted] and [redacted]");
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

  // regression: 无模型列表网关上的行级差分升级——用户裁决（2026-10-07）：URL + 密钥 + 官网模型
  // 即「能过」。「先鉴权后路由」网关（现场：火山 plan /api/plan/v3，无密钥 401、有效密钥 404）
  // 上，带密钥列表 404 与无密钥 401 的差异证明凭证被接受，链接测试据此给 ok；模型 id 在无列表
  // 网关上无从核对，以实际生成为准（docs/designs/2026-10-07-连接测试对无模型列表端点的判定.md D-6）。
  it("regression: a listing-404 probe upgrades to ok when the anonymous differential hits the auth wall (2026-10-07)", async () => {
    const imageDef: ProviderDef = {
      ...openaiDef,
      transport: "openai_image",
      endpoints: {
        baseUrl: "",
        submitPath: "/images/generations",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
    };
    const calls: (Record<string, string> | undefined)[] = [];
    const planGateway = (async (_url: string, init?: { headers?: Record<string, string> }) => {
      calls.push(init?.headers);
      return { ok: false, status: init?.headers ? 404 : 401 } as Response;
    }) as typeof fetch;

    const result = await probeProviderModel(
      imageDef,
      config({
        inputValues: { baseUrl: "https://ark.example.test/api/plan/v3", apiKey: "sk-live" },
      }),
      "doubao-seedream-5.0-pro",
      planGateway,
    );
    expect(calls).toEqual([{ Authorization: "Bearer sk-live" }, undefined]);
    expect(result).toEqual({
      ok: true,
      code: null,
      httpStatus: 404,
      detail: "credential accepted; model listing unavailable (HTTP 404)",
      credentialAccepted: true,
    });
  });

  it("keeps the listing-404 probe inconclusive when the differential proves nothing", async () => {
    const imageDef: ProviderDef = {
      ...openaiDef,
      transport: "openai_image",
      endpoints: {
        baseUrl: "",
        submitPath: "/images/generations",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
    };
    const withKey = config({
      inputValues: { baseUrl: "https://ark.example.test/api/plan/v3", apiKey: "sk-live" },
    });

    // 无密钥也 404：路由先于鉴权，404 与凭证无关，维持无法判定。
    const both404 = await probeProviderModel(imageDef, withKey, "m", fakeFetch(404));
    expect(both404).toMatchObject({ ok: null, code: "model_probe_unsupported" });
    expect(both404.credentialAccepted).toBeUndefined();

    // 没配密钥：无从差分，且只发一次请求。
    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return { ok: false, status: 404 } as Response;
    }) as typeof fetch;
    const noKey = await probeProviderModel(
      imageDef,
      config({ inputValues: { baseUrl: "https://ark.example.test/api/plan/v3" } }),
      "m",
      counting,
    );
    expect(calls).toBe(1);
    expect(noKey.ok).toBeNull();

    // 列表真实存在但缺这个模型：not_found 是明确失败，不发差分。
    let listCalls = 0;
    const listing = (async () => {
      listCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: "other-model" }] }),
      } as unknown as Response;
    }) as typeof fetch;
    const missing = await probeProviderModel(imageDef, withKey, "m", listing);
    expect(listCalls).toBe(1);
    expect(missing).toMatchObject({ ok: false, code: "model_probe_not_found" });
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

// 端点路径重复自愈（2026-10-08）：探针与真实请求同址，Base URL 以 /models 结尾时不得拼成 /models/models。
describe("checkConnection probe self-heal", () => {
  const imageDef = {
    id: "image-test",
    version: "1.0",
    name: "Image test",
    description: "",
    transport: "openai_image",
    inputs: [{ key: "baseUrl", label: "Base URL", type: "url", required: true, placeholder: "" }],
    endpoints: {
      baseUrl: "",
      submitPath: "/images/generations",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [],
    defaultConcurrency: 1,
    defaultRateLimitPerMin: 0,
  } as unknown as ProviderDef;

  it("pings /models once when the saved baseUrl already ends with /models", async () => {
    let requestedUrl = "";
    const fetchImpl = (async (url: string) => {
      requestedUrl = url;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;

    const status = await checkConnection(
      imageDef,
      config({
        providerId: "image-test",
        inputValues: { baseUrl: "https://ark.test/api/v3/models" },
      }),
      fetchImpl,
    );

    expect(requestedUrl).toBe("https://ark.test/api/v3/models");
    expect(status.state).toBe("connected");
  });
});

describe("checkConnection generic_transcription", () => {
  const def = BUILTIN_PROVIDERS.find((p) => p.id === "generic-transcription") as ProviderDef;
  const cfg = (inputValues: Record<string, string>) => config({ providerId: def.id, inputValues });

  it("pings the model listing derived from the transcription address", async () => {
    let requestedUrl = "";
    const status = await checkConnection(
      def,
      cfg({ baseUrl: "http://127.0.0.1:9000", apiKey: "k" }),
      (async (url: string) => {
        requestedUrl = url;
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
    );
    expect(requestedUrl).toBe("http://127.0.0.1:9000/v1/models");
    expect(status.state).toBe("connected");
  });

  it("marks a server without a model listing as unverified instead of unavailable", async () => {
    const status = await checkConnection(
      def,
      cfg({ baseUrl: "http://127.0.0.1:9000" }),
      fakeFetch(404),
    );
    expect(status.state).toBe("unknown");
    expect(status.detail).toContain("model listing unavailable");
  });

  it("still reports a rejected credential and a missing base URL as disconnected", async () => {
    const rejected = await checkConnection(
      def,
      cfg({ baseUrl: "http://127.0.0.1:9000", apiKey: "bad" }),
      fakeFetch(401),
    );
    expect(rejected.state).toBe("disconnected");
    const missing = await checkConnection(def, cfg({}), fakeFetch(200));
    expect(missing).toMatchObject({ state: "disconnected", detail: "no base URL" });
  });
});
