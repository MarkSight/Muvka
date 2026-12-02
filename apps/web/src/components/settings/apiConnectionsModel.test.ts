import { describe, expect, it } from "vitest";
import {
  type ConnectionCard,
  type ConnectionsResponse,
  buildConnectionCards,
  categoriesForDefinition,
  connectionCountsByKind,
  connectionHostLabel,
  declaredModelsOf,
  draftBlockReason,
  emptyDraft,
  extraInputsOf,
  filterConnectionCards,
  findDuplicateModel,
  formatTokenCount,
  isLastEnabledModel,
  isModelDeclared,
  isModelEnabled,
  missingRequiredInputKeys,
  modelTokenSummary,
  nextEnabledModels,
  parseModelLines,
  personalDefinitionUpdate,
  providerDefaultBaseUrl,
  resolveSubmittedInputs,
  selectableCapabilities,
  withModelAdded,
  withModelRemoved,
} from "./apiConnectionsModel";

/**
 * T-E01-F01-007 分类连接视图的派生层（D-001 / D-002 / D-007 / D-009）。
 *
 * 这些用例驱动界面渲染所依赖的派生结果，把验收点钉成行为而不是源码字符串：
 * 文本不与视频混在一起；没填模型的草稿仍能被搜到；清空搜索会回到「当前分类」；
 * 草稿不完整时说明缺什么，而不是默默拒绝保存。
 */

function definition(
  overrides: Partial<
    ConnectionsResponse["definitions"] extends (infer T)[] | undefined ? T : never
  >,
) {
  return {
    id: "personal_a",
    name: "My service",
    description: "",
    transport: "generic_async_job",
    origin: "personal" as const,
    capabilities: ["text"] as const as never,
    offeredKindList: ["text"] as const as never,
    modelsByKind: { text: ["m1"] },
    revision: 1,
    requestId: "req",
    ...overrides,
  };
}

function response(overrides: Partial<ConnectionsResponse> = {}): ConnectionsResponse {
  return {
    providers: [],
    definitions: [],
    configs: [],
    ...overrides,
  };
}

describe("category classification (D-002)", () => {
  it("uses the DECLARED categories, not the offered ones", () => {
    const def = definition({
      capabilities: ["image", "video"] as never,
      offeredKindList: ["image"] as never,
      modelsByKind: { image: ["i1"], video: [] },
    });
    // 这条连接声明了 video 却没有任何 video 模型：它仍以草稿身份归入视频分类页，
    // 在那里显示「待添加模型」。
    expect(categoriesForDefinition(def)).toEqual(["image", "video"]);
  });

  it("shows a category's own connections only — text never mixes with video", () => {
    const data = response({
      providers: [
        { id: "personal_text", name: "Text svc", description: "" },
        { id: "personal_video", name: "Video svc", description: "" },
      ],
      definitions: [
        definition({ id: "personal_text", name: "Text svc" }),
        definition({
          id: "personal_video",
          name: "Video svc",
          capabilities: ["video"] as never,
          offeredKindList: ["video"] as never,
          modelsByKind: { video: ["v1"] },
        }),
      ],
    });
    expect(buildConnectionCards(data, "text").map((card) => card.id)).toEqual(["personal_text"]);
    expect(buildConnectionCards(data, "video").map((card) => card.id)).toEqual(["personal_video"]);
    expect(buildConnectionCards(data, "tts")).toEqual([]);
  });

  it("keeps one multi-capability connection visible on every category it declares", () => {
    const data = response({
      providers: [{ id: "personal_multi", name: "Studio", description: "" }],
      definitions: [
        definition({
          id: "personal_multi",
          name: "Studio",
          capabilities: ["text", "image", "video", "tts"] as never,
          offeredKindList: ["text", "image"] as never,
          modelsByKind: { text: ["t"], image: ["i"], video: [], tts: [] },
        }),
      ],
    });
    for (const kind of ["text", "image", "video", "tts"] as const) {
      expect(buildConnectionCards(data, kind).map((card) => card.id)).toEqual(["personal_multi"]);
    }
    // 同一条连接、同一行凭证——只存在一行。
    expect(data.definitions).toHaveLength(1);
  });

  it("lists only the current category's models and flags a modelless one as a draft", () => {
    const data = response({
      providers: [{ id: "personal_multi", name: "Studio", description: "" }],
      definitions: [
        definition({
          id: "personal_multi",
          capabilities: ["text", "video"] as never,
          offeredKindList: ["text", "video"] as never,
          modelsByKind: { text: ["t1", "t2"], video: [] },
        }),
      ],
    });
    const text = buildConnectionCards(data, "text")[0]!;
    expect(text.isDraftForCurrentKind).toBe(false);
    expect(text.modelsInCurrentKind).toEqual(["t1", "t2"]);

    const video = buildConnectionCards(data, "video")[0]!;
    expect(video.isDraftForCurrentKind).toBe(true);
    expect(video.modelsInCurrentKind).toEqual([]);
  });
});

describe("card state (D-001)", () => {
  it("keeps configured and enabled as two separate states", () => {
    const data = response({
      providers: [
        { id: "personal_a", name: "A", description: "" },
        { id: "personal_b", name: "B", description: "" },
      ],
      definitions: [
        definition({ id: "personal_a", name: "A" }),
        definition({ id: "personal_b", name: "B" }),
      ],
      configs: [
        {
          providerId: "personal_a",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { baseUrl: "https://a.example.test/v1" },
          lastTestOk: true,
          enabledModels: [],
        },
      ],
    });
    const [connected, unconfigured] = buildConnectionCards(data, "text");
    expect(connected).toMatchObject({ configured: true, enabled: true, testOk: true });
    // 「已配置」「已启用」「链接状态」三者各自独立：前两个是连接自身的属性，第三个是模型行整体
    // 测试写进 `lastTestOk` 的结论；没有配置行时是 null（未测试）。
    expect(unconfigured).toMatchObject({ configured: false, enabled: false, testOk: null });
  });

  it("缺必填密钥的启用行不算已配置（Kimi 未填 key 点启用）", () => {
    const keyInput = { key: "apiKey", type: "password", required: true };
    const data = response({
      providers: [{ id: "kimi", name: "Kimi", description: "", inputs: [keyInput] }],
      definitions: [definition({ id: "kimi", name: "Kimi", origin: "builtin" })],
      configs: [
        {
          providerId: "kimi",
          enabled: true,
          setKeys: [],
          inputValues: {},
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });
    expect(buildConnectionCards(data, "text")[0]).toMatchObject({
      configured: false,
      enabled: true,
    });
    // 补上 key 之后才算已配置。
    const [config] = data.configs;
    if (!config) throw new Error("missing config");
    config.setKeys = ["apiKey"];
    expect(buildConnectionCards(data, "text")[0]).toMatchObject({ configured: true });
  });

  it("shows only the credential-free hostname", () => {
    expect(connectionHostLabel("https://user:pass@api.example.test:8443/v1")).toBe(
      "api.example.test:8443",
    );
    expect(connectionHostLabel("http://127.0.0.1:1234/v1")).toBe("127.0.0.1:1234");
    expect(connectionHostLabel("not a url")).toBe("");
    expect(connectionHostLabel(undefined)).toBe("");
  });

  it("carries the declared URL/key inputs and the masked saved values", () => {
    const data = response({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          description: "",
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL" },
            { key: "apiKey", type: "password", label: "API Key" },
          ],
        },
      ],
      definitions: [definition({ id: "deepseek", name: "DeepSeek", origin: "builtin" })],
      configs: [
        {
          providerId: "deepseek",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { baseUrl: "https://api.deepseek.test/v1", apiKey: "•••" },
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });
    const card = buildConnectionCards(data, "text")[0]!;
    // 管理面板只渲染声明过的输入项——不多不少。
    expect(card.inputs.map((input) => input.key)).toEqual(["baseUrl", "apiKey"]);
    expect(card.inputValues.baseUrl).toBe("https://api.deepseek.test/v1");
    // 已保存的密钥回显服务端下发的掩码，从不回显明文。
    expect(card.inputValues.apiKey).toBe("•••");

    // provider 行没有 `inputs` 时，表单依然可编辑但为空。
    const bare = response({
      providers: [{ id: "personal_a", name: "A", description: "" }],
      definitions: [definition({ id: "personal_a", name: "A" })],
    });
    const unconfigured = buildConnectionCards(bare, "text")[0]!;
    expect(unconfigured.inputs).toEqual([]);
    expect(unconfigured.inputValues).toEqual({});
  });

  it("counts configured connections per category, not models", () => {
    const data = response({
      providers: [
        { id: "personal_a", name: "A", description: "" },
        { id: "personal_b", name: "B", description: "" },
      ],
      definitions: [
        definition({
          id: "personal_a",
          capabilities: ["text", "image"] as never,
          offeredKindList: ["text", "image"] as never,
          modelsByKind: { text: ["m1", "m2"], image: ["i"] },
        }),
        // 只声明、尚未配置 → 不计入。
        definition({ id: "personal_b", capabilities: ["text"] as never }),
      ],
      configs: [
        {
          providerId: "personal_a",
          enabled: true,
          setKeys: [],
          inputValues: {},
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });
    const counts = connectionCountsByKind(data);
    // 一条已配置连接同时服务 text 和 image：两个分类各计 1，尽管它有 3 个模型。
    expect(counts.text).toBe(1);
    expect(counts.image).toBe(1);
    expect(counts.video).toBe(0);
  });
});

describe("row link state reads the stored test verdict (2026-10-07)", () => {
  /** 同一份定义配一条 `lastTestOk` 给定的配置行，取回卡片。 */
  const cardWith = (lastTestOk: boolean | null) =>
    buildConnectionCards(
      response({
        providers: [{ id: "personal_a", name: "A", description: "" }],
        definitions: [definition({ id: "personal_a", name: "A" })],
        configs: [
          {
            providerId: "personal_a",
            enabled: true,
            setKeys: [],
            inputValues: {},
            lastTestOk,
            enabledModels: [],
          },
        ],
      }),
      "text",
    )[0]!;

  it("passes the stored verdict through to the card", () => {
    expect(cardWith(true).testOk).toBe(true);
    expect(cardWith(false).testOk).toBe(false);
    // 从未测过 → 未测试，不把「没跑过」当成「连不上」。
    expect(cardWith(null).testOk).toBeNull();
  });

  it("carries lastTestAt so the UI can tell 'never tested' from 'tested, no verdict' (2026-11-15)", () => {
    // `testOk` 为 null 覆盖两种完全不同的情况；能分开它们的只有 `lastTestAt`。
    const card = (lastTestOk: boolean | null, lastTestAt: number | null) =>
      buildConnectionCards(
        response({
          providers: [{ id: "personal_a", name: "A", description: "" }],
          definitions: [definition({ id: "personal_a", name: "A" })],
          configs: [
            {
              providerId: "personal_a",
              enabled: true,
              setKeys: [],
              inputValues: {},
              lastTestOk,
              lastTestAt,
              enabledModels: [],
            },
          ],
        }),
        "text",
      )[0]!;

    expect(card(null, null).lastTestAt).toBeNull();
    expect(card(null, 1794708077062).lastTestAt).toBe(1794708077062);
    // 有结论时时间戳同样保留，面板摘要要显示上次测试的时间。
    expect(card(true, 1794708077062).lastTestAt).toBe(1794708077062);
  });
});

describe("search and status filter (D-001 / D-009)", () => {
  const cards: ConnectionCard[] = [
    {
      id: "personal_text",
      name: "Alpha text",
      description: "",
      origin: "personal",
      configured: true,
      enabled: true,
      testOk: true,
      lastTestAt: 1790000000000,
      capabilities: ["text"],
      transport: "openai_compatible",
      enabledModels: [],
      defaultBaseUrl: "https://a.example.test/v1",
      modelsInCurrentKind: ["alpha-model"],
      declaredModels: [{ kind: "text", modelName: "alpha-model", name: "Alpha" }],
      endpoints: {
        submitPath: "",
        pollPath: "",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      extraInputs: [],
      revision: 3,
      isDraftForCurrentKind: false,
      hostLabel: "a.example.test",
      inputs: [
        { key: "baseUrl", type: "url", required: true, fixed: false },
        { key: "apiKey", type: "password", required: true, fixed: false },
      ],
      inputValues: { baseUrl: "https://a.example.test/v1", apiKey: "•••" },
      concurrencyOverride: null,
      effectiveConcurrency: 3,
      concurrencySource: "default",
      defaultConcurrency: 3,
      visionByModel: {},
    },
    {
      id: "personal_video",
      name: "Beta video",
      description: "",
      origin: "personal",
      configured: false,
      enabled: false,
      testOk: null,
      lastTestAt: null,
      capabilities: ["video"],
      transport: "generic_async_job",
      enabledModels: [],
      defaultBaseUrl: "",
      modelsInCurrentKind: ["beta-model"],
      declaredModels: [{ kind: "video", modelName: "beta-model", name: "Beta" }],
      endpoints: {
        submitPath: "/submit",
        pollPath: "/poll",
        authHeader: "Authorization",
        authPrefix: "Bearer ",
      },
      extraInputs: [],
      revision: null,
      isDraftForCurrentKind: false,
      hostLabel: "",
      inputs: [
        { key: "baseUrl", type: "url", required: true, fixed: false },
        { key: "apiKey", type: "password", required: true, fixed: false },
      ],
      inputValues: {},
      concurrencyOverride: null,
      effectiveConcurrency: 3,
      concurrencySource: "default",
      defaultConcurrency: 3,
      visionByModel: {},
    },
  ];

  it("matches on name, id and model name", () => {
    const inText = [cards[0]!];
    expect(
      filterConnectionCards(inText, { kind: "text", search: "alpha", status: "all" }),
    ).toHaveLength(1);
    expect(
      filterConnectionCards(inText, { kind: "text", search: "alpha-model", status: "all" }),
    ).toHaveLength(1);
    expect(filterConnectionCards(inText, { kind: "text", search: "nope", status: "all" })).toEqual(
      [],
    );
  });

  it("never lets a search term pull in another category's connection", () => {
    // 调用方只传「当前分类」的卡片；即便如此，命中视频卡片的关键词
    // 也不得把它从文本页带出来。
    const textOnly = [cards[0]!];
    expect(
      filterConnectionCards(textOnly, { kind: "text", search: "beta", status: "all" }),
    ).toEqual([]);
  });

  it("restores the current category when filters are cleared", () => {
    const cleared = filterConnectionCards([cards[0]!], { kind: "text", search: "", status: "all" });
    expect(cleared.map((card) => card.id)).toEqual(["personal_text"]);
  });

  it("filters by configured and enabled independently", () => {
    expect(
      filterConnectionCards(cards, { kind: "text", search: "", status: "configured" }).map(
        (c) => c.id,
      ),
    ).toEqual(["personal_text"]);
    expect(
      filterConnectionCards(cards, { kind: "text", search: "", status: "enabled" }).map(
        (c) => c.id,
      ),
    ).toEqual(["personal_text"]);
    expect(filterConnectionCards(cards, { kind: "text", search: "", status: "all" })).toHaveLength(
      2,
    );
  });
});

describe("add drawer draft (D-003 / D-009)", () => {
  it("preserves the category the drawer was opened from", () => {
    const draft = emptyDraft("video", "generic_async_job");
    expect(draft.kind).toBe("video");
    expect(draft.capabilities).toEqual(["video"]);
    expect(draft.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("gives every draft a fresh retry key so a resubmit is not a duplicate", () => {
    const first = emptyDraft("text", "openai_compatible");
    const second = emptyDraft("text", "openai_compatible");
    expect(first.requestId).not.toBe(second.requestId);
  });

  it("only offers capabilities the chosen protocol can serve", () => {
    expect(selectableCapabilities("openai_compatible")).toEqual(["text"]);
    expect(selectableCapabilities("generic_tts")).toEqual(["tts"]);
    // ComfyUI 一条连接同时提供图片、视频和语音。
    expect(selectableCapabilities("comfyui")).toEqual(["image", "video", "tts"]);
    expect(selectableCapabilities("not_a_transport")).toEqual([]);
  });

  it("explains what is missing instead of leaving the save button inert", () => {
    const base = emptyDraft("text", "openai_compatible");
    expect(draftBlockReason(base)).toBe("name_required");
    expect(draftBlockReason({ ...base, name: "N" })).toBe("base_url_required");
    expect(draftBlockReason({ ...base, name: "N", baseUrl: "https://x.test" })).toBeNull();
    expect(
      draftBlockReason({ ...base, name: "N", baseUrl: "https://x.test", capabilities: [] }),
    ).toBe("capabilities_required");
    // 协议服务不了所选能力时，明确给出 `transport_kind_mismatch` 这个原因码。
    expect(
      draftBlockReason({
        ...base,
        name: "N",
        baseUrl: "https://x.test",
        capabilities: ["text", "tts"],
      }),
    ).toBe("transport_kind_mismatch");
  });

  it("allows saving a draft with no models yet, but flags a cross-category duplicate id", () => {
    const draft = emptyDraft("text", "openai_compatible");
    draft.name = "N";
    draft.baseUrl = "https://x.test";
    draft.manualModels = [{ kind: "text", modelName: "shared" }];
    // 零模型的草稿是合法的；这条草稿有模型，所以原因为 null。
    expect(draftBlockReason(draft)).toBeNull();

    // 同一 id 落在不同分类下会被拒绝（D-002）。
    expect(
      findDuplicateModel(draft, [
        { providerId: "personal_other", kind: "video", modelName: "shared" },
      ]),
    ).toEqual({ kind: "video", modelName: "shared" });
    // 同一 id 落在同一分类下没问题。
    expect(
      findDuplicateModel(draft, [
        { providerId: "personal_other", kind: "text", modelName: "shared" },
      ]),
    ).toBeNull();
  });
});

describe("add-template picker data (ZCode-style catalog)", () => {
  it("carries the template's protocol and official endpoint on the card", () => {
    const data = response({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          description: "",
          transport: "openai_compatible",
          endpoints: { baseUrl: "https://api.deepseek.test/v1" },
          inputs: [{ key: "apiKey", type: "password", label: "API Key" }],
        },
      ],
      definitions: [
        definition({
          id: "deepseek",
          name: "DeepSeek",
          origin: "builtin",
          transport: "openai_compatible",
        }),
      ],
    });
    const card = buildConnectionCards(data, "text")[0]!;
    expect(card.transport).toBe("openai_compatible");
    expect(card.defaultBaseUrl).toBe("https://api.deepseek.test/v1");
  });

  it("never prefills a placeholder — only a declared endpoint counts", () => {
    expect(
      providerDefaultBaseUrl({
        id: "a",
        name: "A",
        description: "",
        inputs: [{ key: "baseUrl", type: "url", placeholder: "https://api.example.com/v1" }],
      }),
    ).toBe("");
    expect(
      providerDefaultBaseUrl({
        id: "b",
        name: "B",
        description: "",
        endpoints: { baseUrl: "https://api.real.test/v1" },
        inputs: [{ key: "baseUrl", type: "url", placeholder: "https://api.example.com/v1" }],
      }),
    ).toBe("https://api.real.test/v1");
    expect(providerDefaultBaseUrl({ id: "c", name: "C", description: "" })).toBe("");
  });
});

describe("内置本地供应商的 Base URL 默认值与 key 必填判定（F-002 / F-003）", () => {
  const inputs = [
    { key: "baseUrl", type: "url", required: true, fixed: false },
    { key: "apiKey", type: "password", required: false, fixed: false },
  ];

  it("本地内置卡片携带内置 endpoints.baseUrl 供表单当 placeholder", () => {
    const data = response({
      providers: [
        {
          id: "lmstudio",
          name: "LM Studio",
          description: "",
          transport: "openai_compatible",
          endpoints: { baseUrl: "http://127.0.0.1:1234/v1" },
          inputs: [
            { key: "baseUrl", type: "url", required: true },
            { key: "apiKey", type: "password", required: false },
          ],
        },
      ],
      definitions: [definition({ id: "lmstudio", name: "LM Studio", origin: "builtin" })],
    });
    expect(buildConnectionCards(data, "text")[0]?.defaultBaseUrl).toBe("http://127.0.0.1:1234/v1");
  });

  it("baseUrl 留空时提交内置默认值，已有值不被覆盖", () => {
    const values = { baseUrl: "  ", apiKey: "" };
    expect(resolveSubmittedInputs(values, "http://127.0.0.1:1234/v1")).toEqual({
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "",
    });
    expect(
      resolveSubmittedInputs({ baseUrl: "http://h:9/v1" }, "http://127.0.0.1:1234/v1"),
    ).toEqual({ baseUrl: "http://h:9/v1" });
    // 没有内置默认值时原样返回。
    expect(resolveSubmittedInputs(values, "")).toEqual(values);
  });

  it("按输入声明的 required 判定缺项：key 声明可选就不缺", () => {
    expect(missingRequiredInputKeys(inputs, { baseUrl: "http://x", apiKey: "" })).toEqual([]);
    expect(missingRequiredInputKeys(inputs, { baseUrl: "", apiKey: "" })).toEqual(["baseUrl"]);
    const required = inputs.map((input) =>
      input.key === "apiKey" ? { ...input, required: true } : input,
    );
    expect(missingRequiredInputKeys(required, { baseUrl: "http://x", apiKey: " " })).toEqual([
      "apiKey",
    ]);
  });
});

describe("连接并发：覆盖值与生效值（F-070）", () => {
  const withConcurrency = (override: number | null | undefined) =>
    buildConnectionCards(
      response({
        providers: [
          {
            id: "deepseek",
            name: "DeepSeek",
            description: "",
            transport: "openai_compatible",
            defaultConcurrency: 3,
          },
        ],
        definitions: [definition({ id: "deepseek", name: "DeepSeek", origin: "builtin" })],
        configs: [
          {
            providerId: "deepseek",
            enabled: true,
            setKeys: [],
            inputValues: {},
            lastTestOk: null,
            enabledModels: [],
            ...(override === undefined ? {} : { concurrency: override }),
          },
        ],
      }),
      "text",
    )[0]!;

  it("个人覆盖优先，来源标为 personal", () => {
    const card = withConcurrency(5);
    expect(card.concurrencyOverride).toBe(5);
    expect(card.effectiveConcurrency).toBe(5);
    expect(card.concurrencySource).toBe("personal");
  });

  it("没有覆盖时显示 provider 默认，来源标为 default", () => {
    for (const none of [null, undefined]) {
      const card = withConcurrency(none);
      expect(card.concurrencyOverride).toBeNull();
      expect(card.effectiveConcurrency).toBe(3);
      expect(card.concurrencySource).toBe("default");
    }
  });
});

describe("文本模型视觉能力来源（F-071）", () => {
  it("visionByModel 只收文本模型，取自定义里的 supportsVision，未声明保持 undefined", () => {
    const data = response({
      providers: [
        {
          id: "lmstudio",
          name: "LM Studio",
          description: "",
          transport: "openai_compatible",
          models: [
            { kind: "text", modelName: "vl", supportsVision: true },
            { kind: "text", modelName: "plain" },
            { kind: "text", modelName: "no-vision", supportsVision: false },
            { kind: "image", modelName: "img" },
          ],
        },
      ],
      definitions: [definition({ id: "lmstudio", name: "LM Studio", origin: "builtin" })],
    });
    const card = buildConnectionCards(data, "text")[0]!;
    expect(card.visionByModel).toEqual({ vl: true, plain: undefined, "no-vision": false });
    expect("img" in card.visionByModel).toBe(false);
  });

  it("declaredModels 回写不带 supportsVision，避免被个人更新的 strict schema 拒绝", () => {
    const provider = {
      id: "p",
      name: "P",
      description: "",
      models: [{ kind: "text", modelName: "vl", supportsVision: true }],
    };
    expect(declaredModelsOf(provider)[0]).not.toHaveProperty("supportsVision");
  });
});

describe("model list textarea (ZCode provider form)", () => {
  it("parses one model id per line, trimming and deduplicating in order", () => {
    expect(parseModelLines("  m1 \n\nm2\nm1\n  m3  ", "text")).toEqual([
      { kind: "text", modelName: "m1" },
      { kind: "text", modelName: "m2" },
      { kind: "text", modelName: "m3" },
    ]);
    expect(parseModelLines("   \n\r\n", "text")).toEqual([]);
    expect(parseModelLines("solo", "video")).toEqual([{ kind: "video", modelName: "solo" }]);
  });

  it("seeds the draft from a template without sharing state across drafts", () => {
    const seeded = emptyDraft("text", "openai_compatible", [{ kind: "text", modelName: "m1" }]);
    expect(seeded.manualModels).toEqual([{ kind: "text", modelName: "m1" }]);
    // 之后再建的空白草稿不会继承模板的模型。
    expect(emptyDraft("text", "openai_compatible").manualModels).toEqual([]);
    // 种子数据是副本：改它不会动到模板自己的数组。
    seeded.manualModels[0]!.modelName = "changed";
    expect(seeded.manualModels[0]!.modelName).toBe("changed");
  });
});

describe("scope rules (D-001 / D-004)", () => {
  it("classifies built-in and personal definitions with the same rules", () => {
    const data = response({
      providers: [
        { id: "deepseek", name: "DeepSeek", description: "" },
        { id: "personal_a", name: "Mine", description: "" },
      ],
      definitions: [
        definition({
          id: "deepseek",
          name: "DeepSeek",
          origin: "builtin",
          capabilities: ["text"] as never,
          offeredKindList: ["text"] as never,
        }),
        definition({ id: "personal_a", name: "Mine" }),
      ],
    });
    const cards = buildConnectionCards(data, "text");
    expect(cards.map((card) => card.origin).sort()).toEqual(["builtin", "personal"]);
  });

  it("sorts configured connections before presets", () => {
    const data = response({
      providers: [
        { id: "deepseek", name: "Zeta builtin", description: "" },
        { id: "personal_a", name: "Alpha personal", description: "" },
      ],
      definitions: [
        definition({
          id: "deepseek",
          name: "Zeta builtin",
          origin: "builtin",
          capabilities: ["text"] as never,
          offeredKindList: ["text"] as never,
        }),
        definition({ id: "personal_a", name: "Alpha personal" }),
      ],
      configs: [
        {
          providerId: "personal_a",
          enabled: true,
          setKeys: [],
          inputValues: {},
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });
    // 「我的连接」必须排在「可用预设」之前（D-001 默认展开已配置区）。
    expect(buildConnectionCards(data, "text").map((card) => card.id)).toEqual([
      "personal_a",
      "deepseek",
    ]);
  });
});

describe("personal models are edited as DECLARED models, never pulled (D-003)", () => {
  /** GET 路由为个人连接返回的 provider 行。 */
  const provider: ConnectionsResponse["providers"][number] = {
    id: "personal_a",
    name: "我的文本服务",
    description: "",
    transport: "openai_compatible",
    inputs: [
      { key: "baseUrl", type: "url", label: "Base URL", required: true, placeholder: "" },
      { key: "apiKey", type: "password", label: "API Key", required: false, placeholder: "" },
      { key: "orgId", type: "text", label: "Org", required: false, placeholder: "org" },
    ],
    endpoints: { submitPath: "", pollPath: "", authHeader: "X-Key", authPrefix: "" },
    models: [
      { kind: "text", modelName: "doubao-a", name: "Doubao A" },
      { kind: "text", modelName: "doubao-b", name: "Doubao B" },
      { kind: "image", modelName: "seedream", name: "Seedream", transport: "openai_image" },
    ],
  };

  /** 一条声明了两个分类的个人连接。 */
  const card = buildConnectionCards(
    response({
      providers: [provider],
      definitions: [
        definition({
          id: "personal_a",
          name: "我的文本服务",
          transport: "openai_compatible",
          capabilities: ["text", "image"] as never,
          offeredKindList: ["text", "image"] as never,
          modelsByKind: { text: ["doubao-a", "doubao-b"], image: ["seedream"] },
        }),
      ],
    }),
    "text",
  )[0]!;

  it("carries every category's models, so a text edit cannot delete the image model", () => {
    expect(card.declaredModels.map((model) => model.modelName)).toEqual([
      "doubao-a",
      "doubao-b",
      "seedream",
    ]);
    // 单模型的协议覆盖原样往返，不会丢。
    expect(card.declaredModels[2]!.transport).toBe("openai_image");
  });

  it("keeps endpoint overrides and extra inputs out of the baseUrl/apiKey pair", () => {
    expect(card.endpoints).toEqual({
      submitPath: "",
      pollPath: "",
      authHeader: "X-Key",
      authPrefix: "",
    });
    // baseUrl/apiKey 由 builder 重新声明，再回显一遍只会多出一个重复键。
    expect(extraInputsOf(provider)).toEqual([
      { key: "orgId", label: "Org", type: "text", required: false, placeholder: "org" },
    ]);
  });

  it("adds a model for the current category only", () => {
    const next = withModelAdded(card.declaredModels, {
      kind: "text",
      modelName: "  doubao-c  ",
      name: "",
    });
    expect(next.map((model) => model.modelName)).toEqual([
      "doubao-a",
      "doubao-b",
      "seedream",
      "doubao-c",
    ]);
    // 显示名为空时回退到 id：没有名字的 chip 会渲染成一个空药丸。
    expect(next[3]!.name).toBe("doubao-c");
  });

  it("refuses a duplicate within the category but allows the same id in another", () => {
    expect(isModelDeclared(card.declaredModels, "text", "doubao-a")).toBe(true);
    expect(isModelDeclared(card.declaredModels, "image", "doubao-a")).toBe(false);
    // 该分类下已声明的 id 不会带来任何变化，所以调用方可以给出解释，
    // 而不是写出一份校验器会拒绝的列表。
    expect(
      withModelAdded(card.declaredModels, { kind: "text", modelName: "doubao-a", name: "dup" }),
    ).toHaveLength(3);
    // 同一 id 放在另一个分类下就是另一个模型（D-002）。
    expect(
      withModelAdded(card.declaredModels, { kind: "image", modelName: "doubao-a", name: "" }),
    ).toHaveLength(4);
  });

  it("removes one model without touching the other categories", () => {
    expect(
      withModelRemoved(card.declaredModels, "text", "doubao-a").map((model) => model.modelName),
    ).toEqual(["doubao-b", "seedream"]);
    // 删掉 image 模型后 text 不受影响。
    expect(
      withModelRemoved(card.declaredModels, "image", "seedream").map((model) => model.modelName),
    ).toEqual(["doubao-a", "doubao-b"]);
  });

  it("submits the FULL definition with the revision the editor was reading", () => {
    const body = personalDefinitionUpdate(
      card,
      withModelRemoved(card.declaredModels, "text", "doubao-a"),
    );
    expect(body?.expectedRevision).toBe(1);
    expect(body?.definition.capabilities).toEqual(["text", "image"]);
    expect(body?.definition.transport).toBe("openai_compatible");
    expect(body?.definition.endpoints).toEqual({
      submitPath: "",
      pollPath: "",
      authHeader: "X-Key",
      authPrefix: "",
    });
    expect(body?.definition.inputs).toEqual([
      { key: "orgId", label: "Org", type: "text", required: false, placeholder: "org" },
    ]);
    // image 模型仍在声明里——只提交局部定义会把它弄丢。
    expect(body?.definition.models.map((model) => model.modelName)).toEqual([
      "doubao-b",
      "seedream",
    ]);
    expect(body?.definition.models[1]).toMatchObject({ transport: "openai_image" });
  });

  it("refuses to build an edit body for a built-in row", () => {
    const builtin = buildConnectionCards(
      response({
        providers: [{ id: "deepseek", name: "DeepSeek", description: "" }],
        definitions: [
          definition({
            id: "deepseek",
            name: "DeepSeek",
            origin: "builtin",
            revision: null,
            capabilities: ["text"] as never,
            offeredKindList: ["text"] as never,
          }),
        ],
      }),
      "text",
    )[0]!;
    // 内置定义永远不走这条编辑路径（D-004）。
    expect(personalDefinitionUpdate(builtin, [])).toBeNull();
  });

  it("normalizes a definition's models into the declared list", () => {
    expect(
      declaredModelsOf({
        id: "personal_a",
        name: "x",
        description: "",
        models: [
          { kind: "text", modelName: "m1" },
          // 未知分类永远无法路由，所以直接丢掉，
          // 而不是显示成一个没人能用的 chip。
          { kind: "audio", modelName: "junk" },
        ],
      }),
    ).toEqual([{ kind: "text", modelName: "m1", name: "m1" }]);
  });
});

describe("per-model enable switch (config.enabledModels)", () => {
  it("reads state with the registry's empty-list semantic: empty means every model on", () => {
    expect(isModelEnabled([], "m1")).toBe(true);
    expect(isModelEnabled(["m1", "m2"], "m1")).toBe(true);
    expect(isModelEnabled(["m1", "m2"], "m3")).toBe(false);
  });

  it("enabling writes the whitelist only when it changes something", () => {
    // 空列表就是「全部启用」，此时没有可启用的东西。
    expect(nextEnabledModels([], ["m1", "m2"], "m1", true)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m1", true)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m2", true)).toEqual(["m1", "m2"]);
  });

  it("disabling writes the whitelist minus the model, and never an empty list", () => {
    // 空白名单会把语义反转回「全部启用」，所以最后一个启用模型的开关不得写入。
    expect(nextEnabledModels([], ["m1"], "m1", false)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1"], "m1", false)).toBeNull();
    expect(nextEnabledModels(["m1", "m2"], ["m1", "m2"], "m1", false)).toEqual(["m2"]);
    // 关闭一个本来就关着的模型（白名单里没有它）是空操作。
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m2", false)).toBeNull();
  });

  it("flags the connection's last enabled model so its switch can be blocked", () => {
    expect(isLastEnabledModel([], ["m1"], "m1")).toBe(true);
    expect(isLastEnabledModel(["m1"], ["m1", "m2"], "m1")).toBe(true);
    expect(isLastEnabledModel(["m1", "m2"], ["m1", "m2"], "m1")).toBe(false);
    expect(isLastEnabledModel(["m1"], ["m1", "m2"], "m2")).toBe(false);
  });
});

describe("text model token limits round-trip (D-003)", () => {
  /**
   * 长度是用户确认过的模型能力，不是派生值：它必须能穿过「读定义 → 编辑 → 提交」整条往返。
   * 中间任何一环漏掉，用户改一次显示名就会把长度静默重置回默认值。
   */
  const providerWithLimits: ConnectionsResponse["providers"][number] = {
    id: "personal_limits",
    name: "Limits",
    description: "",
    transport: "openai_compatible",
    inputs: [
      { key: "baseUrl", type: "url", label: "Base URL", required: true, placeholder: "" },
      { key: "apiKey", type: "password", label: "API Key", required: false, placeholder: "" },
    ],
    endpoints: { submitPath: "", pollPath: "", authHeader: "Authorization", authPrefix: "Bearer " },
    models: [
      {
        kind: "text",
        modelName: "qwen3-27b",
        name: "Qwen3 27B",
        contextWindow: 262144,
        maxOutputTokens: 32768,
      },
      { kind: "text", modelName: "plain", name: "Plain" },
    ],
  };

  const limitsCard = buildConnectionCards(
    response({
      providers: [providerWithLimits],
      definitions: [
        definition({
          id: "personal_limits",
          name: "Limits",
          transport: "openai_compatible",
          modelsByKind: { text: ["qwen3-27b", "plain"] },
        }),
      ],
    }),
    "text",
  )[0]!;

  it("reads declared limits off the definition", () => {
    expect(declaredModelsOf(providerWithLimits)[0]).toEqual({
      kind: "text",
      modelName: "qwen3-27b",
      name: "Qwen3 27B",
      contextWindow: 262144,
      maxOutputTokens: 32768,
    });
    // 没声明长度的模型不会凭空多出字段。
    expect(declaredModelsOf(providerWithLimits)[1]).toEqual({
      kind: "text",
      modelName: "plain",
      name: "Plain",
    });
  });

  it("adds a model with limits", () => {
    const next = withModelAdded(limitsCard.declaredModels, {
      kind: "text",
      modelName: "new-model",
      name: "",
      contextWindow: 131072,
      maxOutputTokens: 8192,
    });
    expect(next[2]).toMatchObject({
      modelName: "new-model",
      contextWindow: 131072,
      maxOutputTokens: 8192,
    });
  });

  it("omits limits entirely when the caller has none, so the definition default applies", () => {
    const next = withModelAdded(limitsCard.declaredModels, {
      kind: "text",
      modelName: "no-limits",
      name: "",
    });
    expect(Object.keys(next[2]!)).not.toContain("contextWindow");
    expect(Object.keys(next[2]!)).not.toContain("maxOutputTokens");
  });

  it("keeps limits in the submitted definition when an unrelated field is edited", () => {
    // 只改显示名，长度必须原样带回。
    const renamed = limitsCard.declaredModels.map((model) =>
      model.modelName === "qwen3-27b" ? { ...model, name: "Renamed" } : model,
    );
    const body = personalDefinitionUpdate(limitsCard, renamed);
    expect(body?.definition.models[0]).toMatchObject({
      modelName: "qwen3-27b",
      name: "Renamed",
      contextWindow: 262144,
      maxOutputTokens: 32768,
    });
    // 没声明长度的模型在提交体里也不该出现这两个键。
    expect(Object.keys(body!.definition.models[1]!)).not.toContain("contextWindow");
  });
});

describe("token count formatting", () => {
  it("uses binary steps when they divide evenly", () => {
    expect(formatTokenCount(262144)).toBe("256K");
    expect(formatTokenCount(1048576)).toBe("1M");
    expect(formatTokenCount(65536)).toBe("64K");
  });

  it("falls back to decimal steps for the vendors that publish round thousands", () => {
    expect(formatTokenCount(200000)).toBe("200K");
    expect(formatTokenCount(1000000)).toBe("1M");
  });

  it("leaves values that divide evenly by neither step as-is", () => {
    expect(formatTokenCount(12345)).toBe("12345");
    expect(formatTokenCount(1)).toBe("1");
  });

  it("summarizes only the dimensions that were declared", () => {
    const labels = { context: "ctx", output: "out" };
    expect(modelTokenSummary({ contextWindow: 262144, maxOutputTokens: 32768 }, labels)).toBe(
      "256K ctx · 32K out",
    );
    expect(modelTokenSummary({ contextWindow: 262144 }, labels)).toBe("256K ctx");
    expect(modelTokenSummary({ maxOutputTokens: 8192 }, labels)).toBe("8K out");
    // 两个都没有时是空串，调用方据此不渲染这一行。
    expect(modelTokenSummary({}, labels)).toBe("");
  });
});
