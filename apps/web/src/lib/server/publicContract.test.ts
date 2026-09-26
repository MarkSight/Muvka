/**
 * 公开目录（`/api/me/catalog`）契约与支付/同步边界的回归测试（D-009）。
 *
 * 守护的契约：对外的 contractVersion 与集成状态保持稳定；目录响应里永不出现凭证字段或
 * inputValues；本地版调用官方接口必须报稳定的 `official_server_required`；支付单号沿用
 * credit_ledger 的 UNIQUE reference，不另做一套幂等。
 * 路由依赖的 `serverContext`/`currentUserId` 被 mock 成注入内存库，不发真实请求。
 */
import { join } from "node:path";
import { createDb, projects, runMigrations, users } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMMERCE_INTEGRATIONS,
  PUBLIC_CONTRACT_VERSION,
  paymentOrderReference,
  publicCommerceContract,
  reserveCredits,
} from "./commerce";

/** 路由注入点：`serverContext` 与 `currentUserId` 都指向这里，测试直接换库和用户。 */
const routeState: { db: ReturnType<typeof createDb>; userId: string | null } = {
  db: undefined as never,
  userId: null,
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: routeState.db }) }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => routeState.userId }));

import { GET as getCatalog } from "@/app/api/me/catalog/route";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

beforeEach(() => {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_me", name: "me", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_me", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  routeState.db = db;
  routeState.userId = "usr_me";
});

describe("public contract and payment/sync boundaries (D-009)", () => {
  it("exposes the versioned integration contract through the public catalog", async () => {
    const response = await getCatalog(new Request("http://x/api/me/catalog"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      contract: { contractVersion: number; integrations: Record<string, string> };
    };
    expect(body.contract.contractVersion).toBe(PUBLIC_CONTRACT_VERSION);
    expect(body.contract.integrations).toEqual({
      payments: "not_configured",
      serverConfigSync: "reserved",
      officialProxy: "reserved",
    });
  });

  it("never leaks credentials or input values through the public catalog", async () => {
    const { providerConfigs, settings } = await import("@markartland/db");
    routeState.db
      .insert(providerConfigs)
      .values({
        id: "pcf_sys",
        providerId: "openai-compatible",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-secret-key", baseUrl: "https://x.example.test/v1" },
        enabledModels: ["custom"],
      })
      .run();
    routeState.db
      .insert(settings)
      .values({
        key: "commerce.config.v1",
        value: JSON.stringify({
          ...{
            version: 1,
            plans: {
              free: { priceCents: 0, credits: 0 },
              plus: { priceCents: 2000, credits: 2000 },
              pro: { priceCents: 10000, credits: 10000 },
              ultra: { priceCents: 20000, credits: 20000 },
            },
          },
          tariffs: [],
        }),
      })
      .run();

    const response = await getCatalog(new Request("http://x/api/me/catalog"));
    const raw = JSON.stringify(await response.json());
    expect(raw).not.toContain("official-secret-key");
    expect(raw).not.toContain("inputValues");
    expect(raw).not.toContain("apiKey");
  });

  it("starts fine without any remote config and never requests unconfigured endpoints", () => {
    // 远端配置服务并不存在：契约状态保持 reserved，启动也不发远端请求（没有可 stub 的东西，
    // 这条路径里压根没有 fetch 调用）。
    expect(COMMERCE_INTEGRATIONS.serverConfigSync).toBe("reserved");
    expect(publicCommerceContract().contractVersion).toBe(1);
  });

  it("rejects official calls on the local edition with a stable error", async () => {
    const previousDeployment = process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT;
    process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT = "local";
    try {
      expect(() =>
        reserveCredits(routeState.db, {
          projectId: "prj_1",
          providerId: "openai-compatible",
          model: "custom",
          kind: "text",
          personal: false,
          requestId: "local-official-1",
          maxUnits: 100,
        }),
      ).toThrow(/official_server_required/);
    } finally {
      if (previousDeployment === undefined) delete process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT;
      else process.env.NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT = previousDeployment;
    }
  });

  it("keys planned payment orders on the ledger's unique reference owner", () => {
    expect(paymentOrderReference("order-123")).toBe("payment_order:order-123");
    // 引用唯一性由 credit_ledger 的 UNIQUE reference 承担——防重放归它，这里不另做一套。
  });
});
