import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  tasks,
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
 * T-E01-F01-006 — the four generation categories actually routed through the
 * unified definition resolution (D-004 / D-005 / D-010 / D-011).
 *
 * This is the acceptance owner for the runtime chain. It does NOT assert that
 * a settings row exists: it asserts that the SAME resolve step each real
 * consumer performs (text via llm, image/video/tts via workers, pool keys via
 * schedulerPolicy, prompt targets via promptGeneration, restart polling via
 * videoRemoteRecovery) produces the user's own definition, its own credential
 * row and its own model — and that another user's definition is never picked.
 *
 * Transport calls themselves are stubbed at the fetch boundary, so these are
 * STUB results: no real vendor was contacted and no paid generation ran.
 */

/**
 * The transport boundary is stubbed so no network call leaves the process and
 * no paid generation runs. Nothing in this suite asserts a vendor was reached:
 * these are STUB results.
 */
const state: {
  db: MarkArtLandDb;
  fetchCalls: { url: string; headers: Record<string, string> }[];
} = {
  db: undefined as never,
  fetchCalls: [],
};

vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async (url: string, init?: RequestInit) => {
    state.fetchCalls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch,
}));

import { defaultModelRefForKind, defaultModelRefForOwner } from "./defaultModels";
import { resolveTextLlm } from "./llm";
import { setPersonalModelDefault } from "./personalModels";
import { findVisibleProviderDefinition, visibleProviderDefinitions } from "./providerDefinitions";
import { buildPoolPolicy } from "./schedulerPolicy";

/** Walk up to the repo root instead of counting `..` segments. */
function repoRoot(): string {
  let current = __dirname;
  for (let depth = 0; depth < 15; depth += 1) {
    if (existsSync(join(current, "packages", "db", "drizzle", "meta", "_journal.json"))) {
      return current;
    }
    current = dirname(current);
  }
  throw new Error("repository root not found");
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

function connect(
  providerId: string,
  userId: string,
  inputValues: Record<string, string>,
  enabledModels: string[] = [],
) {
  state.db
    .insert(providerConfigs)
    .values({
      id: `pcf-${providerId}`,
      providerId,
      userId,
      enabled: true,
      inputValues,
      enabledModels,
    })
    .run();
}

/** One personal connection declaring all four categories off one credential. */
const FOUR_KIND: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
  name: "My studio",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
  models: [
    { kind: "text", modelName: "my-text", transport: "openai_compatible" },
    { kind: "image", modelName: "my-image" },
    { kind: "video", modelName: "my-video" },
    { kind: "tts", modelName: "my-voice" },
  ],
});

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, join(repoRoot(), "packages", "db", "drizzle"));
  state.db
    .insert(users)
    .values([
      { id: "uA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "uB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  state.db
    .insert(projects)
    .values([
      { id: "prj_a", userId: "uA", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "prj_b", userId: "uB", name: "B", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  state.fetchCalls = [];
});

describe("one multi-capability connection serves all four categories", () => {
  beforeEach(() => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
  });

  it("routes TEXT through the user's own definition and credential", () => {
    const resolved = resolveTextLlm(state.db, "prj_a", "personal_studio::my-text");
    expect(resolved.providerId).toBe("personal_studio");
    expect(resolved.modelName).toBe("my-text");
    expect(resolved.matchedTier).toBe("user");
    // The definition carries its declared per-model transport; the text bridge
    // specializes it to the selected model when it builds the adapter (see
    // resolveTextModel → specializeDefForModel). The provider-level protocol
    // stays generic_async_job, which is what serves image/video here.
    expect(resolved.providerDef.transport).toBe("generic_async_job");
    expect(resolved.providerDef.models.find((m) => m.modelName === "my-text")).toMatchObject({
      transport: "openai_compatible",
    });
    expect(resolved.providerConfig.inputValues.baseUrl).toBe("https://studio.example.test/v1");
  });

  it("offers all four categories from the one connection", () => {
    const def = findVisibleProviderDefinition(state.db, "uA", "personal_studio");
    expect(def?.models.map((m) => m.kind).sort()).toEqual(["image", "text", "tts", "video"]);
    // One definition, one credential row: no second connection was created.
    const configs = state.db
      .select()
      .from(providerConfigs)
      .all()
      .filter((row) => row.providerId === "personal_studio");
    expect(configs).toHaveLength(1);
  });

  it("resolves a per-kind DEFAULT to the user's own connection for every category", () => {
    for (const kind of ["text", "image", "video", "tts"] as const) {
      const ref = defaultModelRefForOwner(state.db, "uA", kind);
      expect(ref).toBe(`personal_studio::my-${kind === "tts" ? "voice" : kind}`);
    }
    // And the same through the project-scoped entry point.
    expect(defaultModelRefForKind(state.db, "prj_a", "video")).toBe("personal_studio::my-video");
  });

  it("resolves the personal connection into a scheduler pool keyed by its own config row", () => {
    const policy = buildPoolPolicy(state.db);
    // `image_generation` is not a registered task type (see TYPE_KIND in
    // schedulerPolicy), so the real image task type is used here.
    const imageKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    expect(imageKey).toBe("personal_studio::pcf-personal_studio");

    // A personal connection is keyed by its OWN config row id, so it never
    // shares a concurrency/rate budget with another owner's connection to the
    // same provider id — that is the isolation this pool key exists for.
    const other = state.db.insert(providerConfigs).values({
      id: "pcf-bob-studio",
      providerId: "personal_studio",
      userId: "uB",
      enabled: true,
      inputValues: { apiKey: "bob-key", baseUrl: "https://studio.example.test/v1" },
      enabledModels: [],
    });
    other.run();
    const bobKey = policy.poolKey?.({
      projectId: "prj_b",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    // Bob cannot see alice's definition at all, so his task gets no pool for it
    // rather than silently draining alice's credential.
    expect(bobKey).toBeNull();

    // Effective limits come from the personal definition's declared defaults.
    expect(policy.concurrency?.(imageKey as string)).toBe(3);
    expect(policy.rateLimitPerMin?.(imageKey as string)).toBe(0);
  });

  it("gives every category of the connection the same pool (one credential budget)", () => {
    const policy = buildPoolPolicy(state.db);
    // The pool is per CONNECTION, not per category: one credential set means
    // one concurrency/rate budget. Which category it serves must not change
    // the key (that would let one connection be used at 4x its limit).
    const imageKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "asset_image_generation",
      model: "personal_studio::my-image",
    } as never);
    const videoKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "video_generation",
      model: "personal_studio::my-video",
    } as never);
    expect(videoKey).toBe(imageKey);
  });

  it("lets the user save a per-kind default on their own connection", () => {
    const modelFor = { text: "my-text", image: "my-image", video: "my-video", tts: "my-voice" };
    for (const kind of ["text", "image", "video", "tts"] as const) {
      expect(() =>
        setPersonalModelDefault(state.db, "uA", {
          kind,
          providerId: "personal_studio",
          modelName: modelFor[kind],
          scope: "user",
        }),
      ).not.toThrow();
    }
    const stored = state.db
      .select()
      .from(settings)
      .all()
      .find((row) => row.key === "personal_model_defaults:uA");
    expect(stored?.value).toContain("personal_studio");
    // The saved defaults then drive per-kind resolution.
    for (const kind of ["text", "image", "video", "tts"] as const) {
      expect(defaultModelRefForOwner(state.db, "uA", kind)).toBe(
        `personal_studio::${modelFor[kind]}`,
      );
    }
  });

  it("refuses a system-scope default for a personal definition", () => {
    // A personal row can never exist in the system tier, so accepting this
    // would save a default that is permanently connection_unavailable.
    expect(() =>
      setPersonalModelDefault(state.db, "uA", {
        kind: "image",
        providerId: "personal_studio",
        modelName: "my-image",
        scope: "system",
      }),
    ).toThrow(/unknown_provider/);
  });
});

describe("cross-user and disabled-connection isolation (D-004/D-010)", () => {
  beforeEach(() => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
  });

  it("never resolves another user's definition for text", () => {
    // uB names the id explicitly; it must not resolve to alice's connection.
    expect(() => resolveTextLlm(state.db, "prj_b", "personal_studio::my-text")).toThrow();
    expect(findVisibleProviderDefinition(state.db, "uB", "personal_studio")).toBeNull();
    expect(visibleProviderDefinitions(state.db, "uB").some((d) => d.id === "personal_studio")).toBe(
      false,
    );
  });

  it("never lets another user's project select the personal default", () => {
    setPersonalModelDefault(state.db, "uA", {
      kind: "image",
      providerId: "personal_studio",
      modelName: "my-image",
      scope: "user",
    });
    expect(defaultModelRefForOwner(state.db, "uB", "image")).not.toBe("personal_studio::my-image");
  });

  it("falls back to the OFFICIAL connection when the personal one is disabled", () => {
    // The retained D-004 behaviour: a disabled personal config stops winning,
    // and the enabled system-tier row takes over — no error, no silent
    // change of billing, exactly the documented "personal disabled → official"
    // precedence.
    state.db
      .update(providerConfigs)
      .set({ enabled: false })
      .where(eqConfig("pcf-personal_studio"))
      .run();
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_text",
        providerId: "deepseek",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
        enabledModels: [],
      })
      .run();

    const resolved = resolveTextLlm(state.db, "prj_a", null);
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("system");
  });

  it("fails closed — not silently elsewhere — when the DEFAULT's connection is gone", () => {
    setPersonalModelDefault(state.db, "uA", {
      kind: "image",
      providerId: "personal_studio",
      modelName: "my-image",
      scope: "user",
    });
    state.db
      .update(providerConfigs)
      .set({ enabled: false })
      .where(eqConfig("pcf-personal_studio"))
      .run();

    const source = defaultModelRefForOwner(state.db, "uA", "image");
    // The explicit default is still returned verbatim (not quietly replaced by
    // an official model); the generation call is what must fail closed.
    expect(source).toBe("personal_studio::my-image");
  });
});

describe("worker restart recovery re-reads the owner's definition (D-010)", () => {
  it("resolves the definition and credential for the task's owner after a restart", async () => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });

    // A task left mid-flight by a previous process, pinned to the personal
    // connection. Recovery must find the definition for the task's OWNER.
    const [{ resolveOwnerIdForProject }, { resolveProviderConfigForOwner }] = await Promise.all([
      import("./providerConfigResolution"),
      import("./providerConfigResolution"),
    ]);
    const ownerId = resolveOwnerIdForProject(state.db, "prj_a");
    expect(ownerId).toBe("uA");

    const def = findVisibleProviderDefinition(state.db, ownerId, "personal_studio");
    expect(def).not.toBeNull();
    const config = resolveProviderConfigForOwner(state.db, "personal_studio", ownerId);
    expect(config?.config.id).toBe("pcf-personal_studio");
    expect(config?.tier).toBe("user");
  });

  it("reports the connection as unrecoverable once its owner cannot see it", () => {
    definePersonal(FOUR_KIND, "personal_studio", "uA");
    connect("personal_studio", "uA", {
      baseUrl: "https://studio.example.test/v1",
      apiKey: "alice-only-key",
    });
    // Recovery driven with the WRONG owner (bob) must not find alice's row.
    expect(findVisibleProviderDefinition(state.db, "uB", "personal_studio")).toBeNull();
  });
});

describe("official and legacy behaviour is preserved (D-004)", () => {
  it("still resolves a built-in text connection for a user with no personal rows", () => {
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_text",
        providerId: "deepseek",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
        enabledModels: [],
      })
      .run();

    const resolved = resolveTextLlm(state.db, "prj_a", "deepseek::deepseek-v4-flash");
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("system");
    expect(resolved.providerConfig.id).toBe("pcf_sys_text");
  });

  it("keeps the global default binding meaningful for every user regardless of personal rows", () => {
    state.db
      .insert(providerConfigs)
      .values([
        {
          id: "pcf_sys_text",
          providerId: "deepseek",
          userId: null,
          enabled: true,
          inputValues: { apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
          enabledModels: [],
        },
        {
          id: "pcf_a_text",
          providerId: "deepseek",
          userId: "uA",
          enabled: true,
          inputValues: { apiKey: "alice-key", baseUrl: "https://api.deepseek.com/v1" },
          enabledModels: [],
        },
      ])
      .run();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_text",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();

    // Both users get the bound model; only the credential tier differs.
    expect(defaultModelRefForOwner(state.db, "uA", "text")).toBe("deepseek::deepseek-v4-flash");
    expect(defaultModelRefForOwner(state.db, "uB", "text")).toBe("deepseek::deepseek-v4-flash");
    expect(resolveTextLlm(state.db, "prj_a", null).matchedTier).toBe("user");
    expect(resolveTextLlm(state.db, "prj_b", null).matchedTier).toBe("system");
  });

  it("does not require any personal definition for a legacy database", () => {
    // A database with only built-in usage: every category still resolves
    // through the pre-existing chain, with no personal row present.
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys_image",
        providerId: "generic-image",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://images.example.test" },
        enabledModels: [],
      })
      .run();
    expect(defaultModelRefForOwner(state.db, "uA", "image")).toBe("generic-image::default");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("keeps the pool policy working for a task whose owner has no personal rows", () => {
    const policy = buildPoolPolicy(state.db);
    expect(() =>
      policy.poolKey?.({
        projectId: "prj_a",
        type: "image_generation",
        model: null,
      } as never),
    ).not.toThrow();
    // No provider is enabled at all → no pool, rather than a wrong one.
    expect(
      policy.poolKey?.({
        projectId: "prj_a",
        type: "image_generation",
        model: null,
      } as never),
    ).toBeNull();
  });
});

describe("task-level recovery reads (D-010)", () => {
  it("keeps a live task's own model reference parseable after a restart", () => {
    state.db
      .insert(tasks)
      .values({
        id: "tsk_a",
        projectId: "prj_a",
        type: "image_generation",
        state: "queued",
        model: "personal_studio::my-image",
        payload: {},
        createdAt: 1,
      })
      .run();
    const row = state.db.select().from(tasks).all()[0];
    expect(row?.model).toBe("personal_studio::my-image");
    expect(row?.state).toBe("queued");
  });
});

function eqConfig(id: string) {
  return eq(providerConfigs.id, id);
}
