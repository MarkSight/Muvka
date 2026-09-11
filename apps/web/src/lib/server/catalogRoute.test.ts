import { join } from "node:path";
import { GET as getCatalog } from "@/app/api/me/catalog/route";
import { DEFAULT_COMMERCE_CONFIG } from "@/lib/server/commerce";
import { createDb, runMigrations, users } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routeState: {
  db: ReturnType<typeof createDb>;
  userId: string | null;
  fetchBody: unknown;
  fetchStatus: number;
  fetchCalls: string[];
} = {
  db: undefined as never,
  userId: null,
  fetchBody: undefined,
  fetchStatus: 200,
  fetchCalls: [],
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: routeState.db }) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => routeState.userId }));
vi.mock("@/lib/server/outboundPolicy", () => ({
  providerPolicyFetch: (async (url: string) => {
    routeState.fetchCalls.push(String(url));
    return new Response(
      typeof routeState.fetchBody === "string"
        ? routeState.fetchBody
        : JSON.stringify(routeState.fetchBody),
      { status: routeState.fetchStatus },
    );
  }) as typeof fetch,
}));

function makeDb() {
  return createDb(":memory:");
}

beforeEach(() => {
  const db = makeDb();
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_me", name: "me", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  routeState.db = db;
  routeState.userId = "usr_me";
  routeState.fetchStatus = 200;
  routeState.fetchBody = { data: [{ id: "remote-text-model" }] };
  routeState.fetchCalls = [];
});

describe("GET /api/me/catalog", () => {
  it("requires a signed-in user", async () => {
    routeState.userId = null;
    const response = await getCatalog(new Request("http://localhost/api/me/catalog"));
    expect(response.status).toBe(401);
  });

  it("lists enabled connections' models with official prices and never leaks credentials", async () => {
    const { db } = routeState;
    const { providerConfigs, settings } = await import("@markartland/db");
    // Personal connection — platform never prices personal calls.
    db.insert(providerConfigs)
      .values({
        id: "pcf_personal",
        providerId: "deepseek",
        userId: "usr_me",
        enabled: true,
        inputValues: { apiKey: "personal-secret-key" },
        enabledModels: [],
      })
      .run();
    // System connection (different provider, so no tier shadowing) with an official tariff.
    db.insert(providerConfigs)
      .values({
        id: "pcf_system",
        providerId: "openai-compatible",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-secret-key", baseUrl: "https://official.example.test/v1" },
        enabledModels: [],
      })
      .run();
    db.insert(settings)
      .values({
        key: "commerce.config.v1",
        value: JSON.stringify({
          ...DEFAULT_COMMERCE_CONFIG,
          tariffs: [
            {
              providerId: "openai-compatible",
              model: "remote-text-model",
              kind: "text",
              unit: "token",
              creditsPerUnit: 2,
            },
          ],
        }),
      })
      .run();

    const response = await getCatalog(new Request("http://localhost/api/me/catalog?kind=text"));
    const body = (await response.json()) as {
      models: {
        providerId: string;
        modelName: string;
        tier: string;
        creditsPerUnit: number | null;
      }[];
      providerErrors: unknown[];
    };

    expect(response.status).toBe(200);
    expect(body.providerErrors).toEqual([]);
    const remote = body.models.filter(
      (model) =>
        model.modelName === "remote-text-model" && model.providerId === "openai-compatible",
    );
    expect(remote).toHaveLength(1);
    expect(remote[0]?.tier).toBe("system");
    expect(remote[0]?.creditsPerUnit).toBe(2);
    // Personal deepseek row resolved with tier=user and no platform price.
    const personal = body.models.find((model) => model.tier === "user");
    expect(personal?.providerId).toBe("deepseek");
    expect(personal?.creditsPerUnit).toBeNull();
    // Credentials must never enter the public catalog.
    expect(JSON.stringify(body)).not.toContain("personal-secret-key");
    expect(JSON.stringify(body)).not.toContain("official-secret-key");
    // Remote discovery hit both enabled connections' endpoints.
    expect(routeState.fetchCalls).toContain("https://official.example.test/v1/models");
    expect(routeState.fetchCalls).toContain("https://api.deepseek.com/v1/models");
  });

  it("surfaces provider discovery failures instead of silently hiding the provider", async () => {
    const { db } = routeState;
    const { providerConfigs } = await import("@markartland/db");
    db.insert(providerConfigs)
      .values({
        id: "pcf_system",
        providerId: "deepseek",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-secret-key", baseUrl: "https://official.example.test/v1" },
        enabledModels: [],
      })
      .run();
    routeState.fetchStatus = 401;

    const response = await getCatalog(new Request("http://localhost/api/me/catalog?kind=text"));
    const body = (await response.json()) as { providerErrors: { error: string }[] };
    expect(body.providerErrors).toEqual([
      { providerId: "deepseek", error: "discovery_auth_failed", detail: "HTTP 401" },
    ]);
  });

  it("rejects unknown kinds", async () => {
    const response = await getCatalog(new Request("http://localhost/api/me/catalog?kind=hologram"));
    expect(response.status).toBe(400);
  });
});
