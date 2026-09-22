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
    expect(result.ok).toBe(false);
    expect(result.code).toBe("model_probe_not_found");
  });
});
