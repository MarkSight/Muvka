import { describe, expect, it } from "vitest";
import {
  type ConnectionCard,
  type ConnectionsResponse,
  buildConnectionCards,
  categoriesForDefinition,
  connectionCountsByKind,
  connectionHostLabel,
  draftBlockReason,
  emptyDraft,
  filterConnectionCards,
  findDuplicateModel,
  selectableCapabilities,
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

  it("marks a declared-but-modelless category as a draft and counts models per category", () => {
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
    expect(text.modelCountInCurrentKind).toBe(2);

    const video = buildConnectionCards(data, "video")[0]!;
    expect(video.isDraftForCurrentKind).toBe(true);
    expect(video.modelCountInCurrentKind).toBe(0);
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
      modelCountInCurrentKind: 1,
      modelsInCurrentKind: ["alpha-model"],
      isDraftForCurrentKind: false,
      hostLabel: "a.example.test",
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
      modelCountInCurrentKind: 1,
      modelsInCurrentKind: ["beta-model"],
      isDraftForCurrentKind: false,
      hostLabel: "",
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
