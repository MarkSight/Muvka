import { describe, expect, it } from "vitest";
import { ModelKind } from "../enums.js";
import { ProviderDefSchema, TransportKind } from "../provider.js";
import {
  CONNECTION_KINDS,
  CONNECTION_MAX_MODELS,
  CONNECTION_NAME_MAX_LENGTH,
  CONNECTION_TRANSPORTS_BY_KIND,
  CreatePersonalProviderBodySchema,
  PersonalProviderDefinitionInputSchema,
  UpdatePersonalProviderBodySchema,
  auditConnectionInputValues,
  baseUrlAlreadyContainsPath,
  buildPersonalProviderDefinition,
  conflictingPersonalModelRefs,
  connectionKindsForDefinition,
  looksLikeUrl,
  personalProviderInputs,
  suggestBaseUrlFromFullEndpoint,
  transportAllowsKind,
  validatePersonalProviderClearKeys,
  validatePersonalProviderDefinition,
  validatePersonalProviderInputValues,
} from "../providerConnections.js";

/**
 * T-E01-F01-001 — shared classification and form contract (D-002, D-008).
 * Every case here is behaviour the form and the server both consume, so a
 * drift in either direction shows up as a red test rather than a stored
 * surprise.
 */

const textOnly = {
  name: "My text service",
  description: "",
  capabilities: ["text"] as const,
  transport: "openai_compatible" as const,
  endpoints: {},
  inputs: [],
  models: [{ kind: "text" as const, modelName: "my-text-model", name: "My text model" }],
};

describe("connection category contract", () => {
  it("uses the four stable keys and keeps ModelKind in step", () => {
    expect(CONNECTION_KINDS).toEqual(["text", "image", "video", "tts"]);
    for (const kind of CONNECTION_KINDS) expect(ModelKind.parse(kind)).toBe(kind);
  });

  it("only allows protocols that a category can actually be served by", () => {
    expect(transportAllowsKind("openai_compatible", "text")).toBe(true);
    // A text protocol can never serve video, and an image-only protocol can
    // never serve TTS — "custom interface" is not "any protocol".
    expect(transportAllowsKind("openai_compatible", "video")).toBe(false);
    expect(transportAllowsKind("openai_image", "tts")).toBe(false);
    expect(transportAllowsKind("generic_tts", "text")).toBe(false);
    // ComfyUI serves image AND video off one connection (D-002).
    expect(transportAllowsKind("comfyui", "image")).toBe(true);
    expect(transportAllowsKind("comfyui", "video")).toBe(true);
    expect(transportAllowsKind("comfyui", "text")).toBe(false);
    for (const [, transports] of Object.entries(CONNECTION_TRANSPORTS_BY_KIND)) {
      for (const transport of transports) {
        expect(TransportKind.safeParse(transport).success).toBe(true);
      }
    }
  });

  it("derives categories from declared models and per-model transports, not brand names", () => {
    expect(
      connectionKindsForDefinition({
        transport: "openai_compatible",
        models: [{ kind: "text" }, { kind: "video", transport: "vidu_video" }],
      }),
    ).toEqual(["text", "video"]);
    // A declared model whose effective protocol cannot serve its category is
    // not advertised — the category is a capability claim, not a wish.
    expect(
      connectionKindsForDefinition({ transport: "openai_image", models: [{ kind: "tts" }] }),
    ).toEqual([]);
    // ComfyUI's two model families produce both categories off one connection.
    expect(
      connectionKindsForDefinition({
        transport: "comfyui",
        models: [{ kind: "image" }, { kind: "video" }],
      }),
    ).toEqual(["image", "video"]);
  });
});

describe("PersonalProviderDefinitionInputSchema (D-008 value domains)", () => {
  it("accepts a legal four-category draft body", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      name: "Local studio",
      description: "self-hosted",
      capabilities: ["tts", "text", "image", "video"],
      transport: "generic_async_job",
      endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
      models: [
        { kind: "image", modelName: "sd-xl" },
        { kind: "video", modelName: "svd" },
      ],
    });
    expect(parsed.success).toBe(true);
    // Capabilities normalise into stable display order regardless of input order.
    expect(parsed.success && parsed.data.capabilities).toEqual(["text", "image", "video", "tts"]);
  });

  it("rejects unknown fields instead of silently dropping them", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      apiKey: "sk-smuggled",
      brand: "SomeVendor",
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects Chinese category labels — stored values are always stable keys", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      capabilities: ["文本"],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects empty, duplicate and over-long fields", () => {
    for (const bad of [
      { ...textOnly, capabilities: [] },
      { ...textOnly, capabilities: ["text", "text"] },
      { ...textOnly, name: "   " },
      { ...textOnly, name: "n".repeat(CONNECTION_NAME_MAX_LENGTH + 1) },
      { ...textOnly, description: "d".repeat(501) },
      { ...textOnly, models: new Array(CONNECTION_MAX_MODELS + 1).fill(textOnly.models[0]) },
      { ...textOnly, models: [{ kind: "text", modelName: "bad\u0000id" }] },
      { ...textOnly, models: [{ kind: "text", modelName: "" }] },
    ]) {
      expect(PersonalProviderDefinitionInputSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("allows a zero-model draft so an unfinished connection can still be saved", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({ ...textOnly, models: [] });
    expect(parsed.success).toBe(true);
  });

  it("rejects an unknown transport outright", () => {
    const parsed = PersonalProviderDefinitionInputSchema.safeParse({
      ...textOnly,
      transport: "definitely_not_a_transport",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("validatePersonalProviderDefinition (D-002 category/protocol rules)", () => {
  it("passes a legal single-category connection", () => {
    const input = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(validatePersonalProviderDefinition(input)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a declared capability that NOTHING can serve", () => {
    // openai_compatible serves text but not tts, and no model declares a tts
    // route — so the connection would advertise a category it can never serve.
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      capabilities: ["text", "tts"],
      transport: "openai_compatible",
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]?.code).toBe("unsupported_transport_kind");
  });

  it("allows a multimodal connection whose provider transport serves only SOME categories", () => {
    // A vendor offering text on one API and image/video on another over a
    // single credential set is exactly what per-model transport overrides
    // exist for; the provider-level protocol need not serve every category.
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "My studio",
      capabilities: ["text", "image", "video"],
      transport: "generic_async_job",
      models: [
        { kind: "text", modelName: "my-text", transport: "openai_compatible" },
        { kind: "image", modelName: "my-image" },
        { kind: "video", modelName: "my-video" },
      ],
    });
    expect(validatePersonalProviderDefinition(input)).toEqual({ ok: true, errors: [] });
  });

  it("refuses a provider-level protocol that serves none of the declared capabilities", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      capabilities: ["text"],
      transport: "generic_tts",
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors[0]?.code).toBe("unsupported_transport_kind");
  });

  it("refuses a model whose capability was not declared", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      models: [
        { kind: "text", modelName: "a" },
        { kind: "image", modelName: "b" },
      ],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.map((error) => error.path.join("."))).toContain(
      "models.1.kind",
    );
  });

  it("refuses a per-model protocol that cannot serve that model's capability", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "Mixed",
      capabilities: ["text", "video"],
      // generic_async_job legally serves video but not text
      transport: "generic_async_job",
      models: [{ kind: "text", modelName: "t" }],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
  });

  it("refuses a duplicate model id inside one connection", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      ...textOnly,
      models: [
        { kind: "text", modelName: "same" },
        { kind: "text", modelName: "same" },
      ],
    });
    const result = validatePersonalProviderDefinition(input);
    expect(result.ok).toBe(false);
  });
});

describe("buildPersonalProviderDefinition", () => {
  it("produces a ProviderDef the closed provider schema accepts, with a server-generated id", () => {
    const input = PersonalProviderDefinitionInputSchema.parse({
      name: "My video service",
      capabilities: ["video"],
      transport: "seedance_ark",
      models: [{ kind: "video", modelName: "my-video", name: "My video" }],
    });
    const def = buildPersonalProviderDefinition(input, "personal_abc");
    expect(ProviderDefSchema.safeParse(def).success).toBe(true);
    expect(def.id).toBe("personal_abc");
    expect(def.name).toBe("My video service");
    expect(def.models).toHaveLength(1);
    expect(def.models[0]).toMatchObject({ kind: "video", modelName: "my-video" });
  });

  it("always declares baseUrl and apiKey so existing credential sealing applies", () => {
    const inputs = personalProviderInputs({ inputs: [] });
    expect(inputs.map((entry) => entry.key)).toEqual(["baseUrl", "apiKey"]);
    expect(inputs.find((entry) => entry.key === "apiKey")?.type).toBe("password");
    expect(inputs.find((entry) => entry.key === "baseUrl")?.type).toBe("url");
  });

  it("keeps advanced inputs after the base pair and drops duplicate keys", () => {
    const inputs = personalProviderInputs({
      inputs: [
        { key: "region", label: "Region", type: "text", required: true, placeholder: "" },
        { key: "apiKey", label: "Sneaky", type: "text", required: true, placeholder: "" },
      ],
    });
    expect(inputs.map((entry) => entry.key)).toEqual(["baseUrl", "apiKey", "region"]);
  });

  it("does not mutate the built-in ids it was not asked about", () => {
    const def = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse(textOnly),
      "personal_x",
    );
    expect(def.id.startsWith("personal_")).toBe(true);
  });
});

describe("input value validation reuses the existing closed contract", () => {
  const profile = { inputs: personalProviderInputs({ inputs: [] }), models: [] };

  it("accepts an http(s) base URL with a key", () => {
    expect(
      validatePersonalProviderInputValues(profile, {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "sk-test",
      }).ok,
    ).toBe(true);
  });

  it("rejects non-http URLs, embedded credentials and undeclared keys", () => {
    for (const baseUrl of [
      "javascript:alert(1)",
      "https://user:pass@api.example.test",
      "not-a-url",
    ]) {
      expect(validatePersonalProviderInputValues(profile, { baseUrl, apiKey: "k" }).ok).toBe(false);
    }
    expect(
      validatePersonalProviderInputValues(profile, {
        baseUrl: "https://api.example.test",
        adminBypass: "1",
      }).ok,
    ).toBe(false);
  });

  it("rejects clearing an undeclared key", () => {
    expect(validatePersonalProviderClearKeys(profile, ["apiKey"]).ok).toBe(true);
    expect(validatePersonalProviderClearKeys(profile, ["nope"]).ok).toBe(false);
  });
});

describe("create/update body schemas (D-006 / D-008)", () => {
  it("requires a UUID requestId on create and rejects unknown fields", () => {
    const definition = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(
      CreatePersonalProviderBodySchema.safeParse({
        requestId: "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33",
        definition,
      }).success,
    ).toBe(true);
    expect(
      CreatePersonalProviderBodySchema.safeParse({ requestId: "not-a-uuid", definition }).success,
    ).toBe(false);
    expect(
      CreatePersonalProviderBodySchema.safeParse({
        requestId: "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33",
        definition,
        userId: "someone-else",
      }).success,
    ).toBe(false);
  });

  it("requires a positive expectedRevision when the declaration is edited", () => {
    const definition = PersonalProviderDefinitionInputSchema.parse(textOnly);
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ expectedRevision: 3, definition }).success,
    ).toBe(true);
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ expectedRevision: 0, definition }).success,
    ).toBe(false);
    // A pure connection toggle (enable, save a key) carries no declaration
    // change, so it must not be blocked on a revision the page may not hold.
    expect(
      UpdatePersonalProviderBodySchema.safeParse({ enabled: true, inputValues: { apiKey: "k" } })
        .success,
    ).toBe(true);
    // Categories live inside `definition`; a separate top-level field would be
    // a second source of truth, so it is rejected outright.
    expect(UpdatePersonalProviderBodySchema.safeParse({ capabilities: ["text"] }).success).toBe(
      false,
    );
    expect(UpdatePersonalProviderBodySchema.safeParse({ userId: "uB" }).success).toBe(false);
  });
});

describe("conflictingPersonalModelRefs (D-002 cross-category duplicate rule)", () => {
  it("flags the same model id claimed by two connections in different categories", () => {
    const conflicts = conflictingPersonalModelRefs(
      { providerId: "personal_b", models: [{ kind: "text", modelName: "shared-id" }] },
      [{ providerId: "personal_a", kind: "video", modelName: "shared-id" }],
    );
    expect(conflicts).toHaveLength(1);
  });

  it("ignores the same id under the same category, and the same connection", () => {
    expect(
      conflictingPersonalModelRefs(
        { providerId: "personal_b", models: [{ kind: "text", modelName: "shared-id" }] },
        [{ providerId: "personal_a", kind: "text", modelName: "shared-id" }],
      ),
    ).toEqual([]);
    expect(
      conflictingPersonalModelRefs(
        {
          providerId: "personal_a",
          models: [
            { kind: "text", modelName: "shared-id" },
            { kind: "video", modelName: "shared-id" },
          ],
        },
        [{ providerId: "personal_a", kind: "text", modelName: "shared-id" }],
      ),
    ).toEqual([]);
  });
});

/**
 * Input-mistake detection: the two mis-fills that make a vendor answer with a
 * uniform 401/404 and leave the user with no clue which FIELD was wrong. These
 * are the exact values from the reported "豆包图片连不上" case — a URL in the
 * API key field, and a base URL that already carries the submit path.
 */
describe("connection input advice", () => {
  it("recognises a URL where a credential belongs", () => {
    expect(looksLikeUrl("https://ark.cn-beijing.volces.com/api/plan/v3/images/generations")).toBe(
      true,
    );
    expect(looksLikeUrl("  HTTP://example.test  ")).toBe(true);
    expect(looksLikeUrl("ark-a5611b7c-1234-5678-90ab-cdef12345678")).toBe(false);
    expect(looksLikeUrl("sk-39359f4fabcdef")).toBe(false);
  });

  it("flags a base URL that already ends with the submit path", () => {
    expect(
      baseUrlAlreadyContainsPath(
        "https://ark.cn-beijing.volces.com/api/v3/images/generations",
        "/images/generations",
      ),
    ).toBe(true);
    expect(
      baseUrlAlreadyContainsPath("https://ark.cn-beijing.volces.com/api/v3", "/images/generations"),
    ).toBe(false);
    // A path of "/" (or empty) is the transport's own concern, not a duplicate.
    expect(baseUrlAlreadyContainsPath("https://x.test", "/")).toBe(false);
    expect(baseUrlAlreadyContainsPath("https://x.test", "")).toBe(false);
  });

  it("derives the working base URL from a pasted full endpoint", () => {
    expect(
      suggestBaseUrlFromFullEndpoint(
        "https://ark.cn-beijing.volces.com/api/v3/images/generations",
        "/images/generations",
      ),
    ).toBe("https://ark.cn-beijing.volces.com/api/v3");
    expect(suggestBaseUrlFromFullEndpoint("https://x.test/api/v3", "/images/generations")).toBe(null);
  });

  it("names both mistakes at once for the reported doubao configuration", () => {
    const advice = auditConnectionInputValues(
      { endpoints: { submitPath: "/images/generations" } },
      {
        baseUrl: "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
        apiKey: "https://ark.cn-beijing.volces.com/api/plan/v3/images/generations",
      },
    );
    expect(advice.map((entry) => entry.reason).sort()).toEqual([
      "api_key_is_url",
      "base_url_repeats_submit_path",
    ]);
    const base = advice.find((entry) => entry.reason === "base_url_repeats_submit_path");
    expect(base?.suggestion).toBe("https://ark.cn-beijing.volces.com/api/plan/v3");
  });

  it("stays silent for a correctly filled connection", () => {
    expect(
      auditConnectionInputValues(
        { endpoints: { submitPath: "/images/generations" } },
        {
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
          apiKey: "ark-a5611b7c1234567890abcdef1234567890abcd",
        },
      ),
    ).toEqual([]);
  });
});
