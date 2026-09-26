import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 侧栏连接指示灯的回归守卫（2026-09-24）。
 *
 * 密码类输入在 `provider_configs` 里存的是 `secret://provider/<id>/<key>` 引用，只有 vault 会解引用。
 * 状态路由曾把原始行直接交给 `checkConnection`，于是引用原文被当成 bearer token 发出去：所有探测都
 * 返回 HTTP 401，一条本来正常的连接（用户正在聊天的那个文本模型）显示红灯，而一条探不了的倒显示琥珀色。
 * 指示灯必须反映真实调用会用的那份凭证，所以必须先 hydrate。
 *
 * 同日的第二条规则：系统层兜底行（用户从没配过）存的连接测试结论是失败时，要读成「未配置」（null →
 * 灰灯）而不是琥珀色——远端厂商的 transport 从不真探测，琥珀色会把一条已知不可用的官方连接永久钉在
 * 「等待验证」上。
 *
 * 夹具把凭证解析、provider 定义、默认绑定、secrets 与连接探测全部打桩；探针桩只认真钥匙，收到
 * `secret://` 引用一律回 401，这正是旧实现翻车的地方。`lastTestAt` 是固定时间戳，只用于表示该行
 * 做过连接测试。
 */

// 一对配套夹具：`SEALED` 是库里存的引用原文，`REAL_KEY` 是 vault 解引用后的真钥匙。
const SEALED = "secret://provider/pcf_text/apiKey";
const REAL_KEY = "sk-real-deepseek-key";

const fixture = vi.hoisted(() => ({
  /** 系统层视频兜底行里存的 `lastTestOk`；`null` 表示从没测过。 */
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
      // 官方视频兜底：有 key 也启用了，但存的连接测试结论是失败（`systemVideoTestOk = false`）——
      // 就是那条曾经把视频指示灯永久钉在琥珀色的遗留行。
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
  // 文本类的个人默认绑定——真实调用用的就是它。
  defaultModelRefForOwner: (_db: unknown, _owner: unknown, kind: string) =>
    kind === "video"
      ? "seedance-volcengine::doubao-seedance-1-5-pro-251215"
      : "deepseek::deepseek-v4-flash",
  defaultModelRefForKind: (_db: unknown, _project: unknown, kind: string) =>
    kind === "video"
      ? "seedance-volcengine::doubao-seedance-1-5-pro-251215"
      : "deepseek::deepseek-v4-flash",
}));
// 只把 `SEALED` 换成 `REAL_KEY`，其余输入原样通过——hydrate 的语义就是「解引用密码类输入」。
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
      // 代替真实端点：只有真钥匙能通过鉴权，`secret://` 引用一律 401。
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
    // 健康缓存是进程级共享状态，不清会让上一个用例的探测结论漏进下一个。
    clearSharedHealthCache();
  });

  it("probes with the HYDRATED credential, not the secret:// reference", async () => {
    // 第一次 GET 只是启动后台探测并返回「先用旧值/占位」的响应，所以要等到探针真的跑过一次。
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

    // 旧实现只因为引用原文 401 就把文本模型报成「已断开」（红灯）；钥匙是真的就该是绿灯。
    expect(body.connections.text?.state).toBe("connected");
  });

  it("counts a system-tier video fallback whose stored test FAILED as unconfigured", async () => {
    fixture.systemVideoTestOk = false;

    const res = await GET(new Request("http://local.test/api/status/connections"));
    const body = (await res.json()) as { connections: Record<string, unknown> };

    // 用户从没配过视频（面板的个人视图里这类是空的），官方兜底的上一次结论又是失败——灯必须是灰色
    // （null），不是琥珀色的「未验证」。这条也不该被探测（文本那条照探，所以参数列表里先出现的是它）。
    expect(body.connections.video).toBeNull();
    expect(checkConnectionArgs.some((c) => c.inputValues.apiKey === "sk-video-key")).toBe(false);
  });

  it("still reports a system-tier video fallback that was never tested", async () => {
    fixture.systemVideoTestOk = null;

    const res = await GET(new Request("http://local.test/api/status/connections"));
    const body = (await res.json()) as {
      connections: Record<string, { state: string } | null>;
    };

    // 没有任何先验结论：兜底行照常计入，交给探测决定。
    expect(body.connections.video).not.toBeNull();
  });
});
