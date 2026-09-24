import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression guard for the sidebar connection lights (2026-09-24).
 *
 * Password inputs live in provider_configs as `secret://provider/<id>/<key>`
 * refs; only the vault resolves them. The status route used to hand the RAW
 * row to `checkConnection`, so the literal ref string was sent as the bearer
 * token. Every probe returned HTTP 401, and a perfectly working connection
 * (the text model the user was actively chatting with) showed a RED light
 * while an unprobeable one showed AMBER. The light must reflect the credential
 * the real call would use, so it has to hydrate first.
 *
 * Second rule (same day): a system-tier FALLBACK the user never configured
 * whose stored connection test FAILED must read as unconfigured (null → gray),
 * not amber — remote-vendor transports never probe live, so amber would pin a
 * known-broken official connection in "awaiting verification" forever.
 */

const SEALED = "secret://provider/pcf_text/apiKey";
const REAL_KEY = "sk-real-deepseek-key";

const fixture = vi.hoisted(() => ({
  /** Stored lastTestOk of the system-tier video fallback row. */
  systemVideoTestOk: false as boolean | null,
}));

const checkConnectionArgs: { inputValues: Record<string, string> }[] = [];

vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => "usr_test" }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/providerConfigResolution", () => ({
  enabledProviderConfigsForOwner: () => [
    {
      config: {
        id: "pcf_text",
        providerId: "deepseek",
        enabled: true,
        inputValues: { apiKey: SEALED, baseUrl: "https://api.deepseek.com" },
        enabledModels: [],
      },
      tier: "system",
    },
    {
      // The official video fallback: enabled with a key, but its last stored
      // connection test FAILED (fixture.systemVideoTestOk = false) — the exact
      // leftover row that used to pin the video light on amber.
      config: {
        id: "pcf_video",
        providerId: "seedance-volcengine",
        enabled: true,
        inputValues: { apiKey: "sk-video-key" },
        enabledModels: [],
        lastTestAt: 1785919044488,
        lastTestOk: fixture.systemVideoTestOk,
      },
      tier: "system",
    },
  ],
}));
vi.mock("@/lib/server/providerDefinitions", () => ({
  visibleProviderDefinitions: () => [
    {
      id: "deepseek",
      version: "1.0",
      name: "DeepSeek",
      description: "",
      transport: "openai_compatible",
      defaultConcurrency: 1,
      defaultRateLimitPerMin: 0,
      inputs: [
        {
          key: "apiKey",
          label: "API key",
          type: "password",
          required: true,
          placeholder: "",
          fixed: false,
        },
        {
          key: "baseUrl",
          label: "URL",
          type: "url",
          required: true,
          placeholder: "",
          fixed: false,
        },
      ],
      endpoints: {
        baseUrl: "https://api.deepseek.com/v1",
        submitPath: "",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [
        {
          kind: "text",
          name: "DeepSeek V4 Flash",
          modelName: "deepseek-v4-flash",
          supportsThinking: false,
          contextWindow: 1000,
          maxOutputTokens: 1000,
          supportsPromptCache: false,
        },
      ],
    },
    {
      id: "seedance-volcengine",
      version: "1.0",
      name: "Seedance (Volcengine Ark)",
      description: "",
      transport: "seedance_ark",
      defaultConcurrency: 2,
      defaultRateLimitPerMin: 0,
      inputs: [
        {
          key: "apiKey",
          label: "API key",
          type: "password",
          required: true,
          placeholder: "",
          fixed: false,
        },
      ],
      endpoints: {
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        submitPath: "",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      models: [
        {
          kind: "video",
          name: "Seedance 1.5 Pro",
          modelName: "doubao-seedance-1-5-pro-251215",
          promptFormat: "first_frame",
          maxReferenceImages: 1,
          supportsAudio: true,
          supportsNegativePrompt: true,
          durations: [4, 5, 6],
          resolutions: ["720p"],
        },
      ],
    },
  ],
}));
vi.mock("@/lib/server/defaultModels", () => ({
  // The user's explicit personal default for text — the binding the real call uses.
  defaultModelRefForOwner: (_db: unknown, _owner: unknown, kind: string) =>
    kind === "video"
      ? "seedance-volcengine::doubao-seedance-1-5-pro-251215"
      : "deepseek::deepseek-v4-flash",
  defaultModelRefForKind: (_db: unknown, _project: unknown, kind: string) =>
    kind === "video"
      ? "seedance-volcengine::doubao-seedance-1-5-pro-251215"
      : "deepseek::deepseek-v4-flash",
}));
vi.mock("@/lib/server/secrets", () => ({
  hydrateProviderConfig: <T extends { inputValues: Record<string, string> }>(config: T): T => ({
    ...config,
    inputValues: Object.fromEntries(
      Object.entries(config.inputValues).map(([key, value]) => [
        key,
        value === SEALED ? REAL_KEY : value,
      ]),
    ),
  }),
}));
vi.mock("@markartland/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@markartland/providers")>();
  return {
    ...actual,
    checkConnection: async (_def: unknown, config: { inputValues: Record<string, string> }) => {
      checkConnectionArgs.push(config);
      // Stands in for the real endpoint: only a REAL key authenticates.
      const authorized = config.inputValues.apiKey === REAL_KEY;
      return {
        providerId: "deepseek",
        providerName: "DeepSeek",
        state: authorized ? ("connected" as const) : ("disconnected" as const),
        detail: authorized ? "200" : "HTTP 401",
      };
    },
  };
});

const { clearSharedHealthCache } = await import("@/lib/server/healthCache");
const { GET } = await import("./route");

describe("GET /api/status/connections", () => {
  beforeEach(() => {
    checkConnectionArgs.length = 0;
    fixture.systemVideoTestOk = false;
    clearSharedHealthCache();
  });

  it("probes with the HYDRATED credential, not the secret:// reference", async () => {
    // First call starts the async probe; the route returns the stale-while-
    // refresh placeholder, so poll until the probe has actually run.
    await GET(new Request("http://local.test/api/status/connections"));
    await vi.waitFor(() => expect(checkConnectionArgs.length).toBeGreaterThan(0));

    expect(checkConnectionArgs[0]?.inputValues.apiKey).toBe(REAL_KEY);
    expect(checkConnectionArgs[0]?.inputValues.apiKey).not.toContain("secret://");
  });

  it("reports a working connection as connected once the probe settles", async () => {
    await GET(new Request("http://local.test/api/status/connections"));
    await vi.waitFor(() => checkConnectionArgs.length > 0);

    const res = await GET(new Request("http://local.test/api/status/connections"));
    const body = (await res.json()) as {
      connections: Record<string, { state: string; detail: string } | null>;
    };

    // The bug reported the text model as "disconnected" (red) purely because
    // the sealed ref 401'd. Green is the correct verdict for a live key.
    expect(body.connections.text?.state).toBe("connected");
  });

  it("counts a system-tier video fallback whose stored test FAILED as unconfigured", async () => {
    fixture.systemVideoTestOk = false;

    const res = await GET(new Request("http://local.test/api/status/connections"));
    const body = (await res.json()) as { connections: Record<string, unknown> };

    // The user never configured video (the panel's personal scope shows
    // nothing) and the official fallback's last verdict is broken — the light
    // must go gray (null), not amber "unverified". No probe may run for it
    // (the text probe still runs and is captured first).
    expect(body.connections.video).toBeNull();
    expect(checkConnectionArgs.some((c) => c.inputValues.apiKey === "sk-video-key")).toBe(false);
  });

  it("still reports a system-tier video fallback that was never tested", async () => {
    fixture.systemVideoTestOk = null;

    const res = await GET(new Request("http://local.test/api/status/connections"));
    const body = (await res.json()) as {
      connections: Record<string, { state: string } | null>;
    };

    // No verdict either way: the fallback counts, and the probe decides.
    expect(body.connections.video).not.toBeNull();
  });
});
