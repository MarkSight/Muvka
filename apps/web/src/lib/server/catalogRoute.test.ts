/**
 * `GET /api/me/catalog` 的行为回归：登录校验、连接模型目录、官方价格与凭证不外泄。
 *
 * 跨层：route handler → `commerce` 配置（`settings` 表的 `commerce.config.v1`）与连接表 →
 * 真实 sqlite。替身：`@/lib/server/context`、`@/lib/server/auth`、`@/lib/server/outboundPolicy`
 * 被 mock，用来注入内存库、指定当前用户，并把出站的模型发现换成可编程响应（含 401 场景）。
 * 这样取舍是为了不打真实 provider 也能覆盖「发现失败要在 `providerErrors` 里报出来」。
 */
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

/** 每个用例一个内存库；`beforeEach` 里跑迁移、建用户并复位替身状态。 */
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
    // 个人连接：平台不给个人调用定价。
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
    // 系统连接（换一家 provider，避免两层连接互相遮蔽）带一条官方价目。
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
    // 个人 deepseek 那条解析成 tier=user，且没有平台价。
    const personal = body.models.find((model) => model.tier === "user");
    expect(personal?.providerId).toBe("deepseek");
    expect(personal?.creditsPerUnit).toBeNull();
    // 凭证绝不能出现在公开目录里。
    expect(JSON.stringify(body)).not.toContain("personal-secret-key");
    expect(JSON.stringify(body)).not.toContain("official-secret-key");
    // 远端发现要打到两条已启用连接各自的端点。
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
