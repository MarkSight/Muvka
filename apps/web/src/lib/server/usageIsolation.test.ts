/**
 * 用量记录的归属隔离与统计口径测试（D-007、D-009）。
 *
 * 守护的契约：`usageSummary` 按 ownerId 过滤，只统计属于该 owner 的行；带 projectId 的查询遇到别人的
 * 项目返回 404，不泄漏项目是否存在；按类别分开统计单位，未知 provider 计价计成 unknownCosts，不折进
 * 0 元总额；全局视图要显式 `scope=system` 且需要 admin。
 * 路由依赖的 `serverContext`/`currentUserId`/`requireSystemAdmin` 被 mock 成注入内存库，不发真实请求。
 */
import { join } from "node:path";
import { createDb, projects, runMigrations, usageRecords, users } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordTextUsage, recordUnitUsage, usageSummary } from "./usage";

const routeState: { db: ReturnType<typeof createDb>; userId: string | null; role: string } = {
  db: undefined as never,
  userId: null,
  role: "user",
};

vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: routeState.db }) }));
vi.mock("@/lib/server/auth", () => ({
  currentUserId: async () => routeState.userId,
}));
vi.mock("@/lib/server/adminGuard", () => ({
  requireSystemAdmin: async () => {
    const { NextResponse } = await import("next/server");
    if (routeState.role !== "admin") {
      return {
        ok: false as const,
        response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
      };
    }
    return { ok: true as const, user: { id: "usr_admin", name: "A", role: "admin" } };
  },
}));

import { GET as getUsage } from "@/app/api/usage/route";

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

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values([
      { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_a", userId: "usr_a", name: "A", createdAt: 1, updatedAt: 1 },
      { id: "prj_b", userId: "usr_b", name: "B", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  return db;
}

beforeEach(() => {
  routeState.db = makeDb();
  routeState.userId = "usr_a";
  routeState.role = "user";
});

describe("usage isolation and cost explainability (D-007/D-009)", () => {
  it("never aggregates one owner's usage into another owner's summary", () => {
    const db = routeState.db;
    recordTextUsage(db, {
      projectId: "prj_a",
      source: "agent_chat",
      providerId: "deepseek",
      model: "deepseek-v4-flash",
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    recordUnitUsage(db, {
      projectId: "prj_b",
      source: "task:video_generation",
      serviceKind: "video",
      providerId: "generic-video",
      model: "first-frame-default",
      units: 8,
    });

    const forA = usageSummary(db, { ownerId: "usr_a" });
    expect(forA.totals.requests).toBe(1);
    expect(forA.totals.promptTokens).toBe(100);
    expect(forA.byService.map((s) => s.serviceKind)).toEqual(["text"]);

    const forB = usageSummary(db, { ownerId: "usr_b" });
    expect(forB.totals.requests).toBe(1);
    expect(forB.byService[0]?.serviceKind).toBe("video");
    expect(forB.byService[0]?.units).toBe(8);

    // 全系统视图仍能看到两个用户的数据。
    expect(usageSummary(db).totals.requests).toBe(2);
  });

  it("exposes per-modality units and counts unknown-cost rows instead of showing $0", () => {
    const db = routeState.db;
    recordTextUsage(db, {
      projectId: "prj_a",
      source: "agent_chat",
      providerId: "unknown-provider",
      model: "never-priced-model",
      usage: { promptTokens: 10, completionTokens: 5 },
    });
    recordUnitUsage(db, {
      projectId: "prj_a",
      source: "task:image",
      serviceKind: "image",
      providerId: "generic-image",
      model: "default",
      units: 2,
    });

    const summary = usageSummary(db, { ownerId: "usr_a" });
    const unitFor = (kind: string) => summary.byService.find((s) => s.serviceKind === kind)?.unit;
    expect(unitFor("text")).toBe("token");
    expect(unitFor("image")).toBe("image");
    // 未知 provider 计价必须计成 unknownCosts，不能折算进 0 元总额。
    expect(summary.totals.unknownCosts).toBe(1);
    expect(summary.byService.find((s) => s.serviceKind === "text")?.unknownCosts).toBe(1);
  });

  it("maps another user's project to 404 and keeps project reads owner-only", async () => {
    routeState.userId = "usr_b";
    const response = await getUsage(new Request("http://x/api/usage?projectId=prj_a"));
    expect(response.status).toBe(404);
  });

  it("requires the explicit system scope for global reads and admin rights for it", async () => {
    routeState.userId = "usr_a";
    routeState.role = "user";
    const forbidden = await getUsage(new Request("http://x/api/usage?scope=system"));
    expect(forbidden.status).toBe(403);

    routeState.role = "admin";
    const ok = await getUsage(new Request("http://x/api/usage?scope=system"));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { summary: { totals: { requests: number } } };
    expect(body.summary.totals.requests).toBe(0);
  });

  it("returns the signed-in user's own cross-project summary without system scope", async () => {
    const db = routeState.db;
    recordTextUsage(db, {
      projectId: "prj_a",
      source: "agent_chat",
      providerId: "deepseek",
      model: "deepseek-v4-flash",
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    routeState.userId = "usr_a";
    routeState.role = "user";
    const response = await getUsage(new Request("http://x/api/usage"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { summary: { totals: { requests: number } } };
    expect(body.summary.totals.requests).toBe(1);
  });
});
