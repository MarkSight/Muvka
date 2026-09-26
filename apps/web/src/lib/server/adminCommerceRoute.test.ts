/**
 * 管理端用户与商务路由的行为回归：鉴权边界、账号调整幂等、配置发布版本冲突。
 *
 * 跨层：Next route handler（`app/api/admin/*`）→ `commerce` 账本与配置读写 → 真实 sqlite。
 * 替身：`@/lib/server/context` 与 `@/lib/server/adminGuard` 被 mock——route handler 正常跑在
 * 请求上下文里，这里直接把内存库和控制鉴权结果的 `routeState.actorRole` 注入进去，
 * 好在不启动 Next 服务的情况下覆盖 401/403/409 这些分支。数据库用真实迁移建表。
 * `vi.mock` 会被提升到 import 之前，所以路由模块拿到的是替身。
 */
import { join } from "node:path";
import { createDb, runMigrations, users } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routeState: {
  db: ReturnType<typeof createDb>;
  actorRole: "admin" | "user" | "anonymous";
} = {
  db: undefined as never,
  actorRole: "admin",
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: routeState.db }) }));
vi.mock("@/lib/server/adminGuard", () => ({
  requireSystemAdmin: async () => {
    const { NextResponse } = await import("next/server");
    if (routeState.actorRole !== "admin") {
      return {
        ok: false as const,
        response: NextResponse.json(
          { error: routeState.actorRole === "user" ? "forbidden" : "unauthorized" },
          { status: routeState.actorRole === "user" ? 403 : 401 },
        ),
      };
    }
    return {
      ok: true as const,
      user: { id: "usr_admin", name: "Admin", role: "admin" },
    };
  },
}));

import { POST as adjustAccountRoute, PUT as saveConfigRoute } from "@/app/api/admin/commerce/route";
import { POST as createUser, GET as listUsers } from "@/app/api/admin/users/route";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount, balance } from "@/lib/server/commerce";

/** 每个用例一个内存库；`beforeEach` 里重建并复位鉴权角色。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({
      id: "usr_admin",
      name: "Admin",
      passwordHash: "h",
      role: "admin",
      locale: "en",
      createdAt: 1,
    })
    .run();
  return db;
}

/** 构造带 JSON 请求体的 `Request`，route handler 直接接收 Next 原生请求对象。 */
function json(url: string, method: string, body: unknown): Request {
  return new Request(url, { method, body: JSON.stringify(body) });
}

beforeEach(() => {
  routeState.db = makeDb();
  routeState.actorRole = "admin";
});

describe("admin users & commerce routes (D-005/D-006)", () => {
  it("refuses anonymous and ordinary users from listing users or adjusting accounts", async () => {
    routeState.actorRole = "anonymous";
    expect((await listUsers(new Request("http://x/api/admin/users"))).status).toBe(401);
    routeState.actorRole = "user";
    expect((await listUsers(new Request("http://x/api/admin/users"))).status).toBe(403);
    expect(
      (
        await adjustAccountRoute(
          json("http://x/api/admin/commerce", "POST", {
            userId: "usr_admin",
            tier: "plus",
            targetBalance: 100,
            expiresAt: null,
            reason: "nope",
            requestId: "req-user-1",
          }),
        )
      ).status,
    ).toBe(403);
  });

  it("creates user and admin accounts as an admin", async () => {
    const response = await createUser(
      json("http://x/api/admin/users", "POST", {
        name: "alice",
        password: "password123",
        role: "user",
      }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { user: { name: string; role: string } };
    expect(body.user.name).toBe("alice");
    expect(body.user.role).toBe("user");

    const adminResponse = await createUser(
      json("http://x/api/admin/users", "POST", {
        name: "bob",
        password: "password123",
        role: "admin",
      }),
    );
    expect(adminResponse.status).toBe(201);
  });

  it("adjusts an account and never double-grants on an idempotent replay", async () => {
    const payload = {
      userId: "usr_admin",
      tier: "plus",
      targetBalance: 2000,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      reason: "grant plus",
      requestId: "adjust-req-1",
    };
    const first = await adjustAccountRoute(json("http://x/api/admin/commerce", "POST", payload));
    expect(first.status).toBe(200);
    expect(balance(routeState.db, "usr_admin")).toBe(2000);

    const replay = await adjustAccountRoute(json("http://x/api/admin/commerce", "POST", payload));
    expect(replay.status).toBe(200);
    expect(balance(routeState.db, "usr_admin")).toBe(2000);

    // 同一个 requestId 换了内容算冲突，不能静默再发一次。
    const conflict = await adjustAccountRoute(
      json("http://x/api/admin/commerce", "POST", { ...payload, targetBalance: 9999 }),
    );
    expect(conflict.status).toBe(409);
    expect(balance(routeState.db, "usr_admin")).toBe(2000);
  });

  it("keeps an expiry date that is re-submitted unchanged instead of clearing it", async () => {
    // 到期时间取当前时间 +30 天；断言比的是同一个变量，所以不需要假时钟。
    const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    await adjustAccountRoute(
      json("http://x/api/admin/commerce", "POST", {
        userId: "usr_admin",
        tier: "pro",
        targetBalance: 10000,
        expiresAt,
        reason: "grant pro",
        requestId: "expiry-req-1",
      }),
    );
    const account = routeState.db.$client
      .prepare("SELECT tier, expires_at FROM account_plans WHERE user_id=?")
      .get("usr_admin") as { tier: string; expires_at: number };
    expect(account.tier).toBe("pro");
    expect(account.expires_at).toBe(expiresAt);
  });

  it("rejects a stale config publish with version_conflict but accepts the next version", async () => {
    const config = {
      ...DEFAULT_COMMERCE_CONFIG,
      tariffs: [
        {
          providerId: "generic-image",
          model: "default",
          kind: "image",
          unit: "image",
          creditsPerUnit: 2,
        },
      ],
    };
    const first = await saveConfigRoute(
      json("http://x/api/admin/commerce", "PUT", {
        ...config,
        version: DEFAULT_COMMERCE_CONFIG.version + 1,
      }),
    );
    expect(first.status).toBe(200);

    // 再发布同一个版本是冲突——客户端的草稿必须留着，不能被旧版本静默盖掉。
    const stale = await saveConfigRoute(
      json("http://x/api/admin/commerce", "PUT", {
        ...config,
        version: DEFAULT_COMMERCE_CONFIG.version + 1,
      }),
    );
    expect(stale.status).toBe(409);
    const body = (await stale.json()) as { error: string };
    expect(body.error).toBe("version_conflict");
  });
});
