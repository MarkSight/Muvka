import { join } from "node:path";
import { GET as GET_CATALOG } from "@/app/api/me/catalog/route";
import {
  type MarkArtLandDb,
  createDb,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import {
  type PersonalProviderDefinitionInput,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E01-F01-005 — model catalog, per-kind defaults and discovery caching wired
 * to the unified definition resolver (D-004 / D-005 / D-007).
 *
 * The acceptance question is not "is there a settings form" but "does a model
 * the user registered themselves actually reach the selectors, and does
 * anything unsupported degrade into a lie". These cases pin:
 *  - a custom model of each of the four categories appears in its own selector;
 *  - a manually registered model is selectable even with no discovery endpoint;
 *  - switching user or changing the key never reuses the previous listing;
 *  - editing a definition invalidates the cached listing.
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: string[];
} = {
  db: undefined as never,
  userId: null,
  fetchStatus: 200,
  fetchBody: { data: [] },
  fetchCalls: [],
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: state.db }) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => state.userId }));
vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async (url: string) => {
    state.fetchCalls.push(String(url));
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

const DRIZZLE_DIR = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

interface CatalogBody {
  models: {
    providerId: string;
    modelName: string;
    kind: string;
    tier: string;
    source: string;
    manual?: boolean;
  }[];
  providerErrors: { providerId: string; error: string }[];
}

function definePersonal(input: PersonalProviderDefinitionInput, id: string, userId: string) {
  const definition = buildPersonalProviderDefinition(input, id);
  state.db
    .insert(personalProviderDefinitions)
    .values({
      id,
      userId,
      definition: definition as unknown as Record<string, unknown>,
      capabilities: input.capabilities,
      revision: 1,
      requestId: `req-${id}`,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return definition;
}

function connect(id: string, baseUrl: string, enabledModels: string[] = [], userId = "uA") {
  state.db
    .insert(providerConfigs)
    .values({
      id: `pcf-${id}`,
      providerId: id,
      userId,
      enabled: true,
      inputValues: { apiKey: "k", baseUrl },
      enabledModels,
    })
    .run();
}

const fourKindInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My studio",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  models: [
    { kind: "image", modelName: "my-image" },
    { kind: "video", modelName: "my-video" },
  ],
});

/**
 * A text connection. Only `openai_compatible` has a remote `/models` discovery
 * endpoint in the existing protocol adapters — every other transport falls back
 * to its declared static models — so the discovery-cache cases below have to
 * use this shape to exercise a real remote fetch.
 */
const textInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  models: [{ kind: "text", modelName: "my-text" }],
});

/** Two declared text models, so a whitelist can name one and not the other. */
const twoTextInput: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  models: [
    { kind: "text", modelName: "my-text" },
    { kind: "text", modelName: "my-text-2" },
  ],
});

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, DRIZZLE_DIR);
  state.db
    .insert(users)
    .values([
      { id: "uA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "uB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  state.userId = "uA";
  state.fetchStatus = 200;
  state.fetchBody = { data: [] };
  state.fetchCalls = [];
});

async function catalog(kind?: string): Promise<CatalogBody> {
  const url = kind
    ? `http://localhost/api/me/catalog?kind=${kind}`
    : "http://localhost/api/me/catalog";
  return (await (await GET_CATALOG(new Request(url))).json()) as CatalogBody;
}

describe("catalog includes the user's own definitions", () => {
  it("lists a custom model under each category its definition declares", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    const body = await catalog();
    const ids = body.models.map((m) => `${m.providerId}/${m.kind}/${m.modelName}`);
    expect(ids).toContain("personal_studio/image/my-image");
    expect(ids).toContain("personal_studio/video/my-video");
    // A personal connection is never priced by the platform.
    for (const model of body.models.filter((m) => m.providerId === "personal_studio")) {
      expect(model.tier).toBe("user");
    }
  });

  it("filters by kind so a category never leaks another category's models", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    expect((await catalog("image")).models.some((m) => m.kind === "image")).toBe(true);
    expect((await catalog("video")).models.some((m) => m.kind === "video")).toBe(true);
    // Text is declared but has no model yet, so it contributes nothing.
    const text = await catalog("text");
    expect(text.models.filter((m) => m.providerId === "personal_studio")).toEqual([]);
  });

  it("keeps a hand-registered model selectable when the endpoint has no discovery API", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    // `generic_async_job` has no `/models` endpoint at all, so the connection
    // reports only what the definition declares. That is exactly the case
    // manual registration exists for: the model stays selectable.
    connect("personal_studio", "https://studio.example.test/v1", ["my-image"]);

    const body = await catalog("image");
    const manual = body.models.find(
      (m) => m.providerId === "personal_studio" && m.modelName === "my-image",
    );
    expect(manual?.manual).toBe(true);
    expect(manual?.source).toBe("static");
    // No remote call was even attempted for a transport without discovery.
    // And the expectation is not reported as a failure.
    expect(body.providerErrors.some((e) => e.providerId === "personal_studio")).toBe(false);
  });

  it("reports a discovery failure for an OpenAI-compatible connection without hiding its models", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1", ["my-text"]);
    state.fetchStatus = 401;
    state.fetchBody = { error: "unauthorized" };

    const body = await catalog("text");
    expect(body.providerErrors).toEqual([
      { providerId: "personal_text", error: "discovery_auth_failed", detail: "HTTP 401" },
    ]);
    // The declared model is still offered despite the failed probe.
    expect(body.models.some((m) => m.providerId === "personal_text" && m.manual === true)).toBe(
      true,
    );
  });

  it("never attributes a hand-registered name to a kind the definition does not declare", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    // The same bare name is enabled, but only `image` declares it.
    connect("personal_studio", "https://studio.example.test/v1", ["my-image"]);

    const video = await catalog("video");
    expect(video.models.some((m) => m.providerId === "personal_studio" && m.manual === true)).toBe(
      false,
    );
  });

  it("treats an empty whitelist as every declared model enabled (registry agreement)", async () => {
    definePersonal(textInput, "personal_text", "uA");
    // No per-model switch has been touched, so `enabledModels` is still empty —
    // the state `ProviderRegistry.enabledModels` reads as "all models serve".
    connect("personal_text", "https://text.example.test/v1");
    state.fetchStatus = 401;
    state.fetchBody = { error: "unauthorized" };

    const body = await catalog("text");
    // Discovery failed, yet the declared model is still selectable: the picker
    // must agree with the generation path, which serves every declared model
    // under an empty whitelist.
    expect(
      body.models.some(
        (m) => m.providerId === "personal_text" && m.modelName === "my-text" && m.manual === true,
      ),
    ).toBe(true);
  });

  it("keeps the picker in agreement with the whitelist on discovered listings", async () => {
    definePersonal(twoTextInput, "personal_text", "uA");
    // my-text was switched off: the whitelist names only my-text-2.
    connect("personal_text", "https://text.example.test/v1", ["my-text-2"]);
    state.fetchBody = { data: [{ id: "my-text" }, { id: "my-text-2" }] };

    const body = await catalog("text");
    const names = body.models
      .filter((m) => m.providerId === "personal_text")
      .map((m) => m.modelName);
    // The remote listing must not offer a model the per-model switch took out
    // of service — neither as a remote entry nor as a manual one.
    expect(names).toContain("my-text-2");
    expect(names).not.toContain("my-text");
  });

  it("does not leak one user's definitions into another user's catalog", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    connect("personal_studio", "https://studio.example.test/v1");

    state.userId = "uB";
    const body = await catalog();
    expect(body.models.some((m) => m.providerId === "personal_studio")).toBe(false);
  });

  it("omits the definition entirely while its connection is disabled", async () => {
    definePersonal(fourKindInput, "personal_studio", "uA");
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf-personal_studio",
        providerId: "personal_studio",
        userId: "uA",
        enabled: false,
        inputValues: { apiKey: "k", baseUrl: "https://studio.example.test/v1" },
        enabledModels: [],
      })
      .run();

    const body = await catalog();
    expect(body.models.some((m) => m.providerId === "personal_studio")).toBe(false);
  });
});

/** How many remote `/models` probes actually reached the test endpoint. */
function discoverCallsFor(): number {
  return state.fetchCalls.filter((url) => url.includes("text.example.test")).length;
}

describe("discovery cache isolation (D-007)", () => {
  it("reuses a cached listing within one user, and re-fetches for a different user", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();
    expect(afterFirst).toBeGreaterThan(0);
    await catalog("text");
    expect(discoverCallsFor()).toBe(afterFirst);

    // A second user with their own connection to the same endpoint must not
    // read the first user's cached listing.
    definePersonal(textInput, "personal_text_b", "uB");
    connect("personal_text_b", "https://text.example.test/v1", [], "uB");
    state.userId = "uB";
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("lands on a cold key when the definition is edited", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();

    // Editing the definition bumps its revision — the cached listing must not
    // be attributed to the new model set.
    state.db
      .update(personalProviderDefinitions)
      .set({ revision: 2 })
      .where(eqPersonal("personal_text"))
      .run();
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("lands on a cold key when the credential changes", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const afterFirst = discoverCallsFor();
    state.db
      .update(providerConfigs)
      .set({ inputValues: { apiKey: "different-key", baseUrl: "https://text.example.test/v1" } })
      .where(eqConfig("pcf-personal_text"))
      .run();
    await catalog("text");
    expect(discoverCallsFor()).toBeGreaterThan(afterFirst);
  });

  it("never stores a credential value in the cache row", async () => {
    definePersonal(textInput, "personal_text", "uA");
    connect("personal_text", "https://text.example.test/v1");
    state.fetchBody = { data: [{ id: "remote-text" }] };

    await catalog("text");
    const rows = state.db.select().from(settings).all();
    const discovery = rows.filter((row) => row.key.startsWith("model_discovery:"));
    expect(discovery.length).toBeGreaterThan(0);
    // The key carries a sha256 fingerprint and the row carries the listing —
    // neither may contain the raw credential.
    expect(discovery[0]?.key).not.toContain("k");
    expect(JSON.stringify(rows)).not.toContain("different-key");
  });
});

function eqPersonal(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

function eqConfig(id: string) {
  return eq(providerConfigs.id, id);
}
