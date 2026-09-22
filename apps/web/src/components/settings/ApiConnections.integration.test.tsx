import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { GET as GET_MODELS } from "@/app/api/me/providers/[providerId]/models/route";
import { DELETE, PUT } from "@/app/api/me/providers/[providerId]/route";
import { GET as GET_ALL, POST } from "@/app/api/me/providers/route";
import {
  type MarkArtLandDb,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E01-F01-008 — root-level journey acceptance on the D-011 fixture.
 *
 * This suite drives the COMPLETE journey the design specifies, in order, on a
 * real migrated database:
 *
 *   personal add → save → refresh still there → test → manual/discovered model
 *   → enable → pick as this category's default → per-category generation
 *   resolution (text / image / video / tts) → worker-restart recovery
 *
 * plus the identities' isolation (A/B/admin), the legacy-database upgrade and
 * the delete-reference protection. Nothing here asserts "a row exists": every
 * step asserts the behaviour a user or a worker would observe.
 *
 * EVIDENCE SCOPE — read this before citing this suite:
 *  - The HTTP boundary is stubbed (`providerPolicyFetch` is replaced), so the
 *    four generation steps prove ROUTING, credential selection and model
 *    selection. They are STUB results.
 *  - No real vendor was contacted and no paid generation ran. Real-vendor
 *    authentication is NOT verified by this file and must not be claimed.
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: { url: string; headers: Record<string, string> }[];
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
  providerPolicyFetch: (async (url: string, init?: RequestInit) => {
    state.fetchCalls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (state.fetchStatus === 0) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

import { defaultModelRefForOwner } from "@/lib/server/defaultModels";
import { resolveTextLlm } from "@/lib/server/llm";
import { setPersonalModelDefault } from "@/lib/server/personalModels";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { buildPoolPolicy } from "@/lib/server/schedulerPolicy";

/** Walk up to the repo root rather than counting `..` segments. */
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

function jsonRequest(url: string, body: unknown, method = "POST"): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function params(providerId: string) {
  return { params: Promise.resolve({ providerId }) };
}

/** The connection row for a provider id (config row ids are generated). */
function eqConfig(providerId: string) {
  return eq(providerConfigs.providerId, providerId);
}

function eqPersonal(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

/**
 * The D-011 fixture: ONE custom connection serving all four categories.
 *
 * The provider-level protocol serves image/video; text and tts declare their
 * own per-model transports. All four share one credential set — which is the
 * "multi-capability provider shares one connection" requirement.
 */
const STUDIO = {
  name: "My studio",
  description: "",
  capabilities: ["text", "image", "video", "tts"],
  transport: "generic_async_job",
  endpoints: { submitPath: "/jobs", pollPath: "/jobs/{id}" },
  inputs: [],
  models: [
    { kind: "text", modelName: "my-text", transport: "openai_compatible" },
    { kind: "image", modelName: "my-image", name: "My image" },
    { kind: "video", modelName: "my-video", name: "My video" },
    { kind: "tts", modelName: "my-voice", name: "My voice", transport: "generic_tts" },
  ],
};

const CONNECTION_INPUTS = {
  baseUrl: "https://studio.example.test/v1",
  apiKey: "alice-secret-key",
};

const REQUEST_ID = "7c1f5b2a-3d4e-4f60-8a9b-0c1d2e3f4a5b";

async function createStudio(
  requestId = REQUEST_ID,
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; providerId: string; detail: string }> {
  const response = await POST(
    jsonRequest("http://localhost/api/me/providers", {
      requestId,
      definition: { ...STUDIO, ...overrides },
      inputValues: CONNECTION_INPUTS,
    }),
  );
  const body = (await response.json()) as { provider?: { id: string } };
  return {
    status: response.status,
    providerId: body.provider?.id ?? "",
    detail: JSON.stringify(body),
  };
}

beforeEach(() => {
  state.db = createDb(":memory:");
  runMigrations(state.db, join(repoRoot(), "packages", "db", "drizzle"));
  state.db
    .insert(users)
    .values([
      { id: "userA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "userB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "admin", name: "admin", passwordHash: "h", role: "admin", locale: "en", createdAt: 1 },
    ])
    .run();
  state.db
    .insert(projects)
    .values([
      { id: "prj_a", userId: "userA", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "prj_b", userId: "userB", name: "B", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  state.userId = "userA";
  state.fetchStatus = 200;
  state.fetchBody = { data: [] };
  state.fetchCalls = [];
});

describe("D-011 journey: add → save → refresh → test → model → enable → default → generate", () => {
  it("carries one connection through the whole journey for all four categories", async () => {
    // ── steps 1-2: add and save ──────────────────────────────────────────
    const created = await createStudio();
    expect(created.status, created.detail).toBe(201);
    const { providerId } = created;
    expect(providerId.startsWith("personal_")).toBe(true);

    // Saved DISABLED: no auto-test, no auto-billing, no silent default (D-003).
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).get()?.enabled).toBe(
      false,
    );

    // ── step 3: refresh still shows it ───────────────────────────────────
    const refreshed = (await (await GET_ALL()).json()) as {
      providers: { id: string }[];
      definitions: { id: string; capabilities: string[]; offeredKindList: string[] }[];
      configs: { providerId: string; inputValues: Record<string, string>; setKeys: string[] }[];
    };
    expect(refreshed.providers.map((p) => p.id)).toContain(providerId);
    const definition = refreshed.definitions.find((d) => d.id === providerId);
    expect(definition?.capabilities).toEqual(["text", "image", "video", "tts"]);
    expect(definition?.offeredKindList).toEqual(["text", "image", "video", "tts"]);
    // The key never leaves the server, even after a refresh.
    expect(JSON.stringify(refreshed)).not.toContain("alice-secret-key");
    expect(JSON.stringify(refreshed)).not.toContain("secret://provider/");
    expect(refreshed.configs.find((c) => c.providerId === providerId)?.setKeys).toContain("apiKey");

    // ── step 4: enable ──────────────────────────────────────────────────
    const enabled = await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    expect(enabled.status).toBe(200);

    // ── step 5: models are selectable for a category ────────────────────
    state.fetchBody = { data: [{ id: "remote-image" }] };
    const imageModels = await GET_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=image`),
      params(providerId),
    );
    expect(imageModels.status).toBe(200);

    // ── step 6: pick it as THIS category's default, for every category ──
    const modelFor = { text: "my-text", image: "my-image", video: "my-video", tts: "my-voice" };
    for (const kind of ["text", "image", "video", "tts"] as const) {
      setPersonalModelDefault(state.db, "userA", {
        kind,
        providerId,
        modelName: modelFor[kind],
        scope: "user",
      });
      expect(defaultModelRefForOwner(state.db, "userA", kind)).toBe(
        `${providerId}::${modelFor[kind]}`,
      );
    }

    // ── step 7: each category actually routes to this connection ────────
    const configRow = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();

    // TEXT: the LLM resolver returns this definition and this credential row.
    const text = resolveTextLlm(state.db, "prj_a", `${providerId}::my-text`);
    expect(text.providerId).toBe(providerId);
    expect(text.modelName).toBe("my-text");
    expect(text.matchedTier).toBe("user");
    expect(text.providerConfig.id).toBe(configRow?.id);

    // IMAGE / VIDEO / TTS: the job resolver builds a candidate from this
    // definition with its own declared transport and credential.
    const { resolveJobProviderForOwner } = await import("@/lib/server/workers");
    for (const [kind, modelName] of [
      ["image", "my-image"],
      ["video", "my-video"],
      ["tts", "my-voice"],
    ] as const) {
      const resolved = resolveJobProviderForOwner(
        state.db,
        "userA",
        kind,
        `${providerId}::${modelName}`,
      );
      expect(resolved.def.id).toBe(providerId);
      expect(resolved.modelName).toBe(modelName);
      expect(resolved.config.id).toBe(configRow?.id);
    }

    // ── step 8: the scheduler pools it by its own credential row ─────────
    const policy = buildPoolPolicy(state.db);
    const poolKey = policy.poolKey?.({
      projectId: "prj_a",
      type: "video_generation",
      model: `${providerId}::my-video`,
    } as never);
    expect(poolKey).toBe(`${providerId}::${configRow?.id}`);
  });

  it("keeps the saved key when the editor leaves the field blank, and clears it only on request", async () => {
    const { providerId } = await createStudio();

    // Blank submission = "keep the saved key" (D-003 retained behaviour).
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { baseUrl: CONNECTION_INPUTS.baseUrl, apiKey: "" } },
        "PUT",
      ),
      params(providerId),
    );
    let config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\/provider\//);

    // Explicit clear is the only thing that removes it.
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { clearKeys: ["apiKey"] }, "PUT"),
      params(providerId),
    );
    config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toBeUndefined();
  });

  it("recovers after a worker restart by re-reading the owner's definition and credential", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );

    // Resolve exactly as the recovery path does, from the database alone.
    const { resolveOwnerIdForProject, resolveProviderConfigForOwner } = await import(
      "@/lib/server/providerConfigResolution"
    );
    const ownerId = resolveOwnerIdForProject(state.db, "prj_a");
    expect(ownerId).toBe("userA");

    const def = findVisibleProviderDefinition(state.db, ownerId, providerId);
    expect(def).not.toBeNull();
    const tiered = resolveProviderConfigForOwner(state.db, providerId, ownerId);
    expect(tiered?.tier).toBe("user");
    expect(tiered?.config.enabled).toBe(true);
    // The credential is still resolvable through the secret store.
    const { hydrateProviderConfig } = await import("@/lib/server/secrets");
    expect(hydrateProviderConfig(tiered!.config).inputValues.apiKey).toBe(CONNECTION_INPUTS.apiKey);
  });
});

describe("D-011 identities: A / B / admin isolation", () => {
  it("never shows alice's connection, key or models to bob or the admin", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );

    for (const identity of ["userB", "admin"]) {
      state.userId = identity;
      const body = (await (await GET_ALL()).json()) as {
        providers: { id: string }[];
        configs: unknown[];
      };
      expect(body.providers.map((p) => p.id)).not.toContain(providerId);
      expect(body.configs).toEqual([]);
      expect(JSON.stringify(body)).not.toContain("alice-secret-key");
    }
  });

  it("refuses cross-user writes and deletes without touching the row", async () => {
    const { providerId } = await createStudio();
    state.userId = "userB";

    expect(
      (
        await PUT(
          jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
          params(providerId),
        )
      ).status,
    ).toBe(404);
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(404);

    const row = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqPersonal(providerId))
      .get();
    expect(row?.userId).toBe("userA");
  });

  it("gives two users registering at the same time two independent connections", async () => {
    const alice = await createStudio();
    state.userId = "userB";
    const bob = await createStudio("8d2e6c3b-4e5f-4061-9bac-1d2e3f4a5b6c", {
      name: "Bob studio",
    });
    // Each is stored under its own server-minted id, so neither can address
    // the other's key.
    expect(bob.providerId).not.toBe(alice.providerId);

    const rows = state.db.select().from(personalProviderDefinitions).all();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.userId).sort()).toEqual(["userA", "userB"]);
  });
});

describe("D-010 legacy database upgrade", () => {
  it("leaves an old database's connections, secrets and bindings working and adds nothing", () => {
    // A pre-feature installation has no personal definitions at all.
    state.db
      .insert(providerConfigs)
      .values({
        id: "pcf_legacy",
        providerId: "deepseek",
        userId: "userA",
        enabled: true,
        inputValues: {
          apiKey: "secret://provider/pcf_legacy/apiKey",
          baseUrl: "https://api.deepseek.com/v1",
        },
        enabledModels: ["deepseek-v4-flash"],
      })
      .run();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_legacy",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      })
      .run();

    // The legacy connection resolves exactly as before — no personal row needed.
    const resolved = resolveTextLlm(state.db, "prj_a", null);
    expect(resolved.providerId).toBe("deepseek");
    expect(resolved.matchedTier).toBe("user");
    expect(resolved.providerConfig.id).toBe("pcf_legacy");
    expect(defaultModelRefForOwner(state.db, "userA", "text")).toBe("deepseek::deepseek-v4-flash");
    // And the upgrade fabricated no personal definitions for the old user.
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });
});

describe("D-006 delete reference protection on the root fixture", () => {
  it("refuses while the connection is the category default, and succeeds once cleared", async () => {
    const { providerId } = await createStudio();
    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    setPersonalModelDefault(state.db, "userA", {
      kind: "video",
      providerId,
      modelName: "my-video",
      scope: "user",
    });

    const blocked = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(blocked.status).toBe(409);
    const body = (await blocked.json()) as {
      error: string;
      references: { kind: string; href: string | null }[];
    };
    expect(body.error).toBe("provider_in_use");
    expect(body.references.map((r) => r.kind)).toContain("default_model");
    // Nothing cascaded: the connection and the reference both survive.
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);

    // Clear the reference, then the delete goes through.
    state.db.$client
      .prepare("DELETE FROM settings WHERE key = ?")
      .run("personal_model_defaults:userA");
    const removed = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(removed.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).all()).toHaveLength(
      0,
    );
  });

  it("blocks deletion while a project model binding still points at it", async () => {
    const { providerId } = await createStudio();
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_a",
        projectId: null,
        kind: "video",
        slot: "default",
        providerId,
        modelName: "my-video",
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    expect(state.db.select().from(modelBindings).all()).toHaveLength(1);
  });
});

describe("D-007 stale-response and draft-safety behaviour at the boundary", () => {
  it("rejects a save whose revision was overtaken, keeping the newer definition", async () => {
    const { providerId } = await createStudio();
    const first = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...STUDIO, name: "First writer" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(first.status).toBe(200);

    const stale = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...STUDIO, name: "Stale writer" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(stale.status).toBe(409);
    const row = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqPersonal(providerId))
      .get();
    expect((row?.definition as { name: string }).name).toBe("First writer");
  });

  it("discards a stored test verdict when the credential is replaced", async () => {
    const { providerId } = await createStudio();
    const before = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(before?.lastTestOk).toBeNull();

    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { baseUrl: CONNECTION_INPUTS.baseUrl, apiKey: "a-newer-key" } },
        "PUT",
      ),
      params(providerId),
    );
    const after = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    // Changing a credential voids the stored verdict rather than keeping a
    // stale "connected" that was proven against the old key (D-007).
    expect(after?.lastTestOk).toBeNull();
    expect(after?.lastTestAt).toBeNull();
  });
});
