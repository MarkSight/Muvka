import { join } from "node:path";
import { GET as GET_ONE_MODELS } from "@/app/api/me/providers/[providerId]/models/route";
import { DELETE, PUT } from "@/app/api/me/providers/[providerId]/route";
import { POST as POST_TEST } from "@/app/api/me/providers/[providerId]/test/route";
import { GET as GET_ALL, POST } from "@/app/api/me/providers/route";
import {
  type MarkArtLandDb,
  createDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * T-E01-F01-004 — personal provider CRUD and connection diagnostics
 * (D-003 / D-006 / D-008 / D-010).
 *
 * Every case here is a behaviour the objective calls out by name: unauthenticated
 * 401, cross-user 404, reference 409, duplicate-POST idempotence, secrets never
 * leaving the server, and a failed save leaving nothing half-written. The routes
 * are exercised directly against a real migrated SQLite database.
 */

const state: {
  db: MarkArtLandDb;
  userId: string | null;
  fetchStatus: number;
  fetchBody: unknown;
  fetchCalls: number;
} = {
  db: undefined as never,
  userId: null,
  fetchStatus: 200,
  fetchBody: { data: [] },
  fetchCalls: 0,
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: state.db }) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => state.userId }));
vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async () => {
    state.fetchCalls += 1;
    if (state.fetchStatus === 0) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(state.fetchBody), { status: state.fetchStatus });
  }) as typeof fetch,
}));

// apps/web/src/app/api/me/providers → repo root is six levels up.
const DRIZZLE_DIR = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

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

const REQUEST_ID = "6f2f4c2e-6a1e-4a1c-9d5e-2a4f0b7c1d33";

const textDefinition = {
  name: "My text service",
  capabilities: ["text"],
  transport: "openai_compatible",
  endpoints: { submitPath: "/chat", pollPath: "" },
  inputs: [],
  models: [{ kind: "text", modelName: "my-text", name: "My text" }],
};

async function createProvider(
  overrides: Record<string, unknown> = {},
  requestId = REQUEST_ID,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await POST(
    jsonRequest("http://localhost/api/me/providers", {
      requestId,
      definition: { ...textDefinition, ...overrides },
      inputValues: {
        baseUrl: "https://custom.example.test/v1",
        apiKey: "sk-personal-secret",
      },
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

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
  state.fetchCalls = 0;
});

describe("POST /api/me/providers", () => {
  it("requires a signed-in user", async () => {
    state.userId = null;
    const response = await POST(
      jsonRequest("http://localhost/api/me/providers", { requestId: REQUEST_ID }),
    );
    expect(response.status).toBe(401);
  });

  it("creates the definition and a DISABLED connection with a server-generated personal id", async () => {
    const { status, body } = await createProvider();
    expect(status).toBe(201);
    const providerId = String(body.provider && (body.provider as { id: string }).id);
    expect(providerId.startsWith("personal_")).toBe(true);
    expect(body.revision).toBe(1);
    expect(body.reused).toBe(false);

    const row = state.db.select().from(personalProviderDefinitions).where(eqId(providerId)).get();
    expect(row?.userId).toBe("uA");
    expect(row?.revision).toBe(1);
    expect(row?.requestId).toBe(REQUEST_ID);
    expect(row?.capabilities).toEqual(["text"]);

    const config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.enabled).toBe(false);
    // The API key is stored as a secret reference, never in the definition.
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\/provider\//);
    expect(JSON.stringify(row?.definition)).not.toContain("sk-personal-secret");
  });

  it("never returns the key material or the stored secret reference to the client", async () => {
    const { body } = await createProvider();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("sk-personal-secret");
    expect(serialized).not.toContain("secret://provider/");
    const config = body.config as { inputValues: Record<string, string>; setKeys: string[] };
    expect(config.inputValues.apiKey).toBe("•••");
    // Non-sensitive declared fields echo back for editing.
    expect(config.inputValues.baseUrl).toBe("https://custom.example.test/v1");
    expect(config.setKeys).toContain("apiKey");
  });

  it("is idempotent for the same requestId + same body, and conflicts on a different body", async () => {
    const first = await createProvider();
    const firstId = (first.body.provider as { id: string }).id;

    // Same retry key, same body → the ORIGINAL row, no second connection.
    const retry = await createProvider();
    expect(retry.status).toBe(200);
    expect(retry.body.reused).toBe(true);
    expect((retry.body.provider as { id: string }).id).toBe(firstId);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
    expect(state.db.select().from(providerConfigs).all()).toHaveLength(1);

    // Same retry key, different body → conflict, nothing written.
    const conflict = await createProvider({ name: "A different form" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("request_conflict");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
  });

  it("rejects a protocol that cannot serve a declared capability", async () => {
    const response = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: { ...textDefinition, capabilities: ["video"], transport: "openai_compatible" },
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("unsupported_transport_kind");
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("rejects unknown fields and bad URLs without creating anything", async () => {
    const unknownField = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: textDefinition,
        userId: "uB",
      }),
    );
    expect(unknownField.status).toBe(400);

    const badUrl = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: textDefinition,
        inputValues: { baseUrl: "javascript:alert(1)" },
      }),
    );
    expect(badUrl.status).toBe(400);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("saves a zero-model draft, then refuses a cross-category duplicate model id", async () => {
    // An incomplete connection is legal and recoverable (D-002/D-003)…
    const draft = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: REQUEST_ID,
        definition: { ...textDefinition, models: [] },
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(draft.status).toBe(201);
    const draftId = ((await draft.json()) as { provider: { id: string } }).provider.id;
    // …it simply offers nothing for the category until a model is registered.
    const listed = (await (await GET_ALL()).json()) as {
      definitions: { id: string; capabilities: string[]; offeredKindList: string[] }[];
    };
    const draftRow = listed.definitions.find((d) => d.id === draftId);
    expect(draftRow?.capabilities).toEqual(["text"]);
    expect(draftRow?.offeredKindList).toEqual([]);

    // A named text connection, then a second connection claiming the SAME
    // model id under a different capability: a bare-name reference would
    // become ambiguous, so it is refused (D-002).
    const named = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: "10000000-0000-4000-8000-000000000002",
        definition: textDefinition,
        inputValues: { baseUrl: "https://custom.example.test/v1" },
      }),
    );
    expect(named.status).toBe(201);

    const duplicate = await POST(
      jsonRequest("http://localhost/api/me/providers", {
        requestId: "10000000-0000-4000-8000-000000000001",
        definition: {
          name: "My image service",
          capabilities: ["image"],
          transport: "openai_image",
          models: [{ kind: "image", modelName: "my-text", name: "Same id" }],
        },
        inputValues: { baseUrl: "https://images.example.test/v1" },
      }),
    );
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()) as { error: string }).toMatchObject({
      error: "provider_in_use",
    });
    // Nothing was written for the refused connection.
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(2);
  });
});

describe("GET /api/me/providers", () => {
  it("lists built-ins plus the caller's own definitions with origin metadata", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await GET_ALL();
    const body = (await response.json()) as {
      providers: { id: string }[];
      definitions: {
        id: string;
        origin: string;
        capabilities: string[];
        offeredKindList: string[];
        revision: number | null;
      }[];
      configs: { providerId: string; inputValues: Record<string, string> }[];
    };
    expect(body.providers.map((p) => p.id)).toContain(providerId);
    const personal = body.definitions.find((d) => d.id === providerId);
    expect(personal).toMatchObject({
      origin: "personal",
      capabilities: ["text"],
      offeredKindList: ["text"],
      revision: 1,
    });
    expect(body.definitions.find((d) => d.id === "deepseek")?.origin).toBe("builtin");
    expect(JSON.stringify(body)).not.toContain("sk-personal-secret");
    expect(JSON.stringify(body)).not.toContain("secret://provider/");
  });

  it("never lists another user's definition or credential", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    state.userId = "uB";
    const response = await GET_ALL();
    const body = (await response.json()) as {
      providers: { id: string }[];
      configs: unknown[];
    };
    expect(body.providers.map((p) => p.id)).not.toContain(providerId);
    expect(body.configs).toEqual([]);
  });

  it("requires a signed-in user", async () => {
    state.userId = null;
    expect((await GET_ALL()).status).toBe(401);
  });
});

describe("PUT /api/me/providers/[providerId]", () => {
  it("updates a personal definition under an optimistic lock and bumps the revision", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        {
          expectedRevision: 1,
          definition: { ...textDefinition, name: "Renamed service" },
        },
        "PUT",
      ),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { revision: number; provider: { name: string } };
    expect(body.revision).toBe(2);
    expect(body.provider.name).toBe("Renamed service");
  });

  it("requires expectedRevision when the declaration is edited", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { definition: { ...textDefinition, name: "No lock" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(response.status).toBe(400);
    const stored = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqId(providerId))
      .get();
    expect((stored?.definition as { name: string }).name).toBe("My text service");
  });

  it("rejects a stale revision with 409 and writes nothing", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    // Editor 1 saves.
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...textDefinition, name: "Editor one" } },
        "PUT",
      ),
      params(providerId),
    );
    // Editor 2 still holds revision 1.
    const stale = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { expectedRevision: 1, definition: { ...textDefinition, name: "Editor two" } },
        "PUT",
      ),
      params(providerId),
    );
    expect(stale.status).toBe(409);
    const body = (await stale.json()) as { error: string; currentRevision: number };
    expect(body.error).toBe("revision_conflict");
    expect(body.currentRevision).toBe(2);

    const stored = state.db
      .select()
      .from(personalProviderDefinitions)
      .where(eqId(providerId))
      .get();
    expect((stored?.definition as { name: string }).name).toBe("Editor one");
    expect(stored?.revision).toBe(2);
  });

  it("keeps the saved key when the submitted value is blank, and clears it on request", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { enabled: true, inputValues: { baseUrl: "https://custom.example.test/v1", apiKey: "" } },
        "PUT",
      ),
      params(providerId),
    );
    let config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toMatch(/^secret:\/\//);
    expect(config?.enabled).toBe(true);

    await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { clearKeys: ["apiKey"] }, "PUT"),
      params(providerId),
    );
    config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.inputValues.apiKey).toBeUndefined();
  });

  it("404s an unknown id and another user's id without mutating anything", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const before = state.db.select().from(personalProviderDefinitions).all();

    expect(
      (
        await PUT(
          jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
          params("personal_ghost"),
        )
      ).status,
    ).toBe(404);

    state.userId = "uB";
    const crossUser = await PUT(
      jsonRequest("http://localhost/api/me/providers/x", { enabled: true }, "PUT"),
      params(providerId),
    );
    expect(crossUser.status).toBe(404);
    state.userId = "uA";
    expect(state.db.select().from(personalProviderDefinitions).all()).toEqual(before);
  });

  it("still accepts the original built-in body and never deletes a built-in definition", async () => {
    const response = await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { enabled: true, inputValues: { apiKey: "sk-builtin" } },
        "PUT",
      ),
      params("deepseek"),
    );
    expect(response.status).toBe(200);
    // No personal definition row is created for a built-in id.
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    const config = state.db.select().from(providerConfigs).where(eqConfig("deepseek")).get();
    expect(config?.userId).toBe("uA");
    expect(config?.enabled).toBe(true);
    const builtin = state.db.select().from(personalProviderDefinitions).all();
    expect(builtin).toHaveLength(0);
    expect(BUILTIN_PROVIDERS.some((def) => def.id === "deepseek")).toBe(true);
  });
});

describe("DELETE /api/me/providers/[providerId]", () => {
  it("clears a built-in personal connection idempotently", async () => {
    await PUT(
      jsonRequest(
        "http://localhost/api/me/providers/x",
        { inputValues: { apiKey: "sk-x" } },
        "PUT",
      ),
      params("deepseek"),
    );
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(204);
    expect(state.db.select().from(providerConfigs).where(eqConfig("deepseek")).all()).toHaveLength(
      0,
    );
    // Deleting an already-absent connection is still 204.
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(204);
    // The built-in definition itself is untouched.
    expect(BUILTIN_PROVIDERS.some((def) => def.id === "deepseek")).toBe(true);
  });

  it("removes an unreferenced personal definition together with its connection", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
    expect(state.db.select().from(providerConfigs).where(eqConfig(providerId)).all()).toHaveLength(
      0,
    );
  });

  it("blocks deletion while the definition is still referenced, with an actionable summary", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.db
      .insert(modelBindings)
      .values({
        id: "bnd_a",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId,
        modelName: "my-text",
      })
      .run();
    state.db
      .insert(settings)
      .values({
        key: "personal_model_defaults:uA",
        value: JSON.stringify({ text: { providerId, modelName: "my-text", scope: "user" } }),
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: string;
      references: { kind: string; href: string | null }[];
    };
    expect(body.error).toBe("provider_in_use");
    expect(body.references.map((r) => r.kind).sort()).toEqual(["default_model", "project_binding"]);
    expect(body.references.every((r) => r.href !== undefined)).toBe(true);
    // Nothing was cascaded: neither the row nor the references were removed.
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);
    expect(state.db.select().from(modelBindings).all()).toHaveLength(1);
  });

  it("blocks deletion while an active task still pins the connection", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const { tasks } = await import("@markartland/db");
    const { projects } = await import("@markartland/db");
    state.db
      .insert(projects)
      .values({ id: "prj_a", userId: "uA", name: "P", createdAt: 1, updatedAt: 1 })
      .run();
    state.db
      .insert(tasks)
      .values({
        id: "tsk_a",
        projectId: "prj_a",
        type: "image_generation",
        state: "queued",
        model: `${providerId}::my-text`,
        payload: {},
        createdAt: 1,
      })
      .run();

    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { references: { kind: string }[] };
    expect(body.references.map((r) => r.kind)).toContain("active_task");
  });

  it("does not count a FAILED task as a blocking reference", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const { tasks } = await import("@markartland/db");
    const { projects } = await import("@markartland/db");
    state.db
      .insert(projects)
      .values({ id: "prj_a", userId: "uA", name: "P", createdAt: 1, updatedAt: 1 })
      .run();
    state.db
      .insert(tasks)
      .values({
        id: "tsk_failed",
        projectId: "prj_a",
        type: "story_bible_generation",
        state: "failed",
        model: `${providerId}::my-text`,
        payload: {},
        createdAt: 1,
      })
      .run();

    // A failed row is terminal: the scheduler never dispatches it and restart
    // recovery never resumes it. The only way back is the user's explicit
    // 重试 — which for a text task re-resolves the CURRENT default model —
    // so a tombstone task must not block removing the connection forever
    // (there is no task delete to clear it with).
    const response = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(response.status).toBe(204);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(0);
  });

  it("404s another user's definition and 204s an already-removed one", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;

    state.userId = "uB";
    const crossUser = await DELETE(
      new Request("http://localhost", { method: "DELETE" }),
      params(providerId),
    );
    expect(crossUser.status).toBe(404);
    expect(state.db.select().from(personalProviderDefinitions).all()).toHaveLength(1);

    state.userId = "uA";
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(204);
    // A repeat delete of the user's own, already-gone object is a no-op 204.
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params(providerId)))
        .status,
    ).toBe(204);
  });

  it("requires a signed-in user", async () => {
    state.userId = null;
    expect(
      (await DELETE(new Request("http://localhost", { method: "DELETE" }), params("deepseek")))
        .status,
    ).toBe(401);
  });
});

describe("connection diagnostics", () => {
  it("tests the saved version and records the verdict", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.fetchStatus = 200;

    const response = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const config = state.db.select().from(providerConfigs).where(eqConfig(providerId)).get();
    expect(config?.lastTestAt).not.toBeNull();
  });

  it("reports not_configured when the connection row is missing", async () => {
    const response = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params("personal_ghost"),
    );
    expect(response.status).toBe(404);

    // A visible built-in with no personal row is a diagnosable state, not a 404.
    const builtin = await POST_TEST(
      new Request("http://localhost", { method: "POST" }),
      params("deepseek"),
    );
    expect(builtin.status).toBe(400);
    expect(((await builtin.json()) as { error: string }).error).toBe("not_configured");
  });

  it("400s a category the definition does not declare instead of returning an empty list", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    const response = await GET_ONE_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=video`),
      params(providerId),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("unsupported_kind");
  });

  it("discovers models for a personal definition using its own endpoint", async () => {
    const created = await createProvider();
    const providerId = (created.body.provider as { id: string }).id;
    state.fetchBody = { data: [{ id: "discovered-model" }] };

    const response = await GET_ONE_MODELS(
      new Request(`http://localhost/api/me/providers/${providerId}/models?kind=text`),
      params(providerId),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { models: { modelName: string }[]; revision: string };
    expect(body.models.map((m) => m.modelName)).toContain("discovered-model");
    expect(state.fetchCalls).toBeGreaterThan(0);
    // The revision token scopes the cache entry to this definition version.
    expect(body.revision.startsWith(`${providerId}@`)).toBe(true);
  });

  it("404s a definition this user cannot see", async () => {
    const response = await GET_ONE_MODELS(
      new Request("http://localhost/api/me/providers/personal_ghost/models?kind=text"),
      params("personal_ghost"),
    );
    expect(response.status).toBe(404);
  });
});

function eqId(id: string) {
  return eq(personalProviderDefinitions.id, id);
}

function eqConfig(providerId: string) {
  return and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, "uA"));
}
