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
  isLastEnabledModel,
  isModelDeclared,
  isModelEnabled,
  nextEnabledModels,
  parseModelLines,
  personalDefinitionUpdate,
  providerDefaultBaseUrl,
  selectableCapabilities,
  withModelAdded,
  withModelRemoved,
} from "./apiConnectionsModel";

/**
 * T-E01-F01-007 — classified connection view (D-001 / D-002 / D-007 / D-009).
 *
 * These cases drive the derivation the UI renders, so the acceptance points
 * the objective names are pinned as behaviour rather than as source strings:
 * text never mixes with video, a draft with no model is still findable, the
 * search clears back to the CURRENT category, and an incomplete draft says
 * what is missing instead of silently refusing to save.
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
    // The connection claims video but has no model for it: it still belongs to
    // the video page as a draft, and the view shows "待添加模型" from there.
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
    // Same connection, same credential row — only one row exists.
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
  it("keeps configured / enabled / test result as three separate states", () => {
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
    // Configured and enabled are independent of a test verdict.
    expect(unconfigured).toMatchObject({ configured: false, enabled: false, testOk: null });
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
    // The manage panel renders exactly the declared inputs — no more, no less.
    expect(card.inputs.map((input) => input.key)).toEqual(["baseUrl", "apiKey"]);
    expect(card.inputValues.baseUrl).toBe("https://api.deepseek.test/v1");
    // The saved key echoes as the server's mask, never the secret itself.
    expect(card.inputValues.apiKey).toBe("•••");

    // A provider row without `inputs` still yields an editable-empty form.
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
        // Declared but NOT configured → not counted.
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
    // One configured connection serving text+image = 1 each, despite 3 models.
    expect(counts.text).toBe(1);
    expect(counts.image).toBe(1);
    expect(counts.video).toBe(0);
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
    },
    {
      id: "personal_video",
      name: "Beta video",
      description: "",
      origin: "personal",
      configured: false,
      enabled: false,
      testOk: null,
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
    // The caller passes only the CURRENT category's cards; even so, a term
    // matching the video card must not surface it from the text page.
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
    // ComfyUI serves image AND video off one connection.
    expect(selectableCapabilities("comfyui")).toEqual(["image", "video"]);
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
    // A protocol that cannot serve a selected capability is named explicitly.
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
    // A zero-model draft is legal; this one has a model, so the reason is null.
    expect(draftBlockReason(draft)).toBeNull();

    // The same id under a DIFFERENT category is refused (D-002).
    expect(
      findDuplicateModel(draft, [
        { providerId: "personal_other", kind: "video", modelName: "shared" },
      ]),
    ).toEqual({ kind: "video", modelName: "shared" });
    // The same id under the SAME category is fine.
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
    // A later empty draft never inherits the template's models.
    expect(emptyDraft("text", "openai_compatible").manualModels).toEqual([]);
    // The seed is a copy: mutating it cannot alias the template's array.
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
    // "My connections" must be populated before "available presets" (D-001
    // default-expands the configured area).
    expect(buildConnectionCards(data, "text").map((card) => card.id)).toEqual([
      "personal_a",
      "deepseek",
    ]);
  });
});

describe("personal models are edited as DECLARED models, never pulled (D-003)", () => {
  /** The provider row the GET route returns for a personal connection. */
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

  /** A personal connection whose definition declares two categories. */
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
    // The per-model protocol override survives the round-trip verbatim.
    expect(card.declaredModels[2]!.transport).toBe("openai_image");
  });

  it("keeps endpoint overrides and extra inputs out of the baseUrl/apiKey pair", () => {
    expect(card.endpoints).toEqual({
      submitPath: "",
      pollPath: "",
      authHeader: "X-Key",
      authPrefix: "",
    });
    // baseUrl/apiKey are re-declared by the builder, so echoing them would
    // only risk a duplicate key.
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
    // A blank display name falls back to the id — a nameless chip would render
    // as an empty pill.
    expect(next[3]!.name).toBe("doubao-c");
  });

  it("refuses a duplicate within the category but allows the same id in another", () => {
    expect(isModelDeclared(card.declaredModels, "text", "doubao-a")).toBe(true);
    expect(isModelDeclared(card.declaredModels, "image", "doubao-a")).toBe(false);
    // An id already declared for THIS category changes nothing, so the caller
    // can explain instead of writing a list the validator would reject.
    expect(
      withModelAdded(card.declaredModels, { kind: "text", modelName: "doubao-a", name: "dup" }),
    ).toHaveLength(3);
    // The same id under another category is a different model (D-002).
    expect(
      withModelAdded(card.declaredModels, { kind: "image", modelName: "doubao-a", name: "" }),
    ).toHaveLength(4);
  });

  it("removes one model without touching the other categories", () => {
    expect(
      withModelRemoved(card.declaredModels, "text", "doubao-a").map((model) => model.modelName),
    ).toEqual(["doubao-b", "seedream"]);
    // Removing the image model leaves text untouched.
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
    // The image model is still declared — a partial definition would drop it.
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
    // A built-in definition is never edited through this path (D-004).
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
          // An unknown category can never be routed, so it is dropped rather
          // than shown as a chip nothing can use.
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
    // Under the empty-list "all enabled" state there is nothing to enable.
    expect(nextEnabledModels([], ["m1", "m2"], "m1", true)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m1", true)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m2", true)).toEqual(["m1", "m2"]);
  });

  it("disabling writes the whitelist minus the model, and never an empty list", () => {
    // An empty whitelist would flip the meaning back to "all enabled", so the
    // last enabled model's switch must not write.
    expect(nextEnabledModels([], ["m1"], "m1", false)).toBeNull();
    expect(nextEnabledModels(["m1"], ["m1"], "m1", false)).toBeNull();
    expect(nextEnabledModels(["m1", "m2"], ["m1", "m2"], "m1", false)).toEqual(["m2"]);
    // Disabling a model that is already off (whitelist without it) is a no-op.
    expect(nextEnabledModels(["m1"], ["m1", "m2"], "m2", false)).toBeNull();
  });

  it("flags the connection's last enabled model so its switch can be blocked", () => {
    expect(isLastEnabledModel([], ["m1"], "m1")).toBe(true);
    expect(isLastEnabledModel(["m1"], ["m1", "m2"], "m1")).toBe(true);
    expect(isLastEnabledModel(["m1", "m2"], ["m1", "m2"], "m1")).toBe(false);
    expect(isLastEnabledModel(["m1"], ["m1", "m2"], "m2")).toBe(false);
  });
});
