/**
 * 场景光影基准路由（图像精修设计 D-714）：设置 / 清除 / 幂等、非场景拒绝、越权与 schema 负例。
 *
 * 跨层：路由 → 真实 sqlite 与真实 `setSceneLightingBaseline`。替身：只替换 `requireProject`。
 * 基准只写一列，不触发任务：用例同时断言任务表保持为空。
 */
import { join } from "node:path";
import { assets, createDb, projects, runMigrations, tasks, users } from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "prj_1" ? { id: "prj_1", userId: "usr_1" } : null,
}));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.db }) }));

import { PUT } from "./route";

const LIGHTING = {
  version: 1,
  preset: "custom",
  key: { direction: "front_left", height: "high", quality: "soft" },
  rim: null,
  colorTempK: 5600,
  contrast: "low",
};

let db: ReturnType<typeof createDb>;

function call(body: unknown, assetId = "ast_scene", projectId = "prj_1", raw?: string) {
  return PUT(
    new Request("http://localhost/x", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: raw ?? JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, assetId }) },
  );
}

function stored(assetId = "ast_scene") {
  return db.select().from(assets).where(eq(assets.id, assetId)).get()?.lightingBaseline;
}

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(
    db,
    join(
      __dirname,
      "..",
      "..",
      "..",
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
    ),
  );
  mocks.db = db;
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 },
      { id: "prj_other", userId: "usr_1", name: "O", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_scene",
        projectId: "prj_1",
        type: "scene",
        name: "Street",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_char",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_foreign",
        projectId: "prj_other",
        type: "scene",
        name: "X",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
});

describe("D-714 lighting-baseline 路由", () => {
  it("设置后读回同一规格，再清除回到空", async () => {
    const set = await call({ lighting: LIGHTING });
    expect(set.status).toBe(200);
    const body = await set.json();
    expect(JSON.parse(body.asset.lightingBaseline)).toEqual(LIGHTING);
    expect(JSON.parse(stored() ?? "null")).toEqual(LIGHTING);

    const cleared = await call({ lighting: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).asset.lightingBaseline).toBeNull();
    expect(stored()).toBeNull();
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("相同值幂等：不改更新时间", async () => {
    await call({ lighting: LIGHTING });
    const before = db.select().from(assets).where(eq(assets.id, "ast_scene")).get();
    const again = await call({ lighting: LIGHTING });
    expect(again.status).toBe(200);
    expect(db.select().from(assets).where(eq(assets.id, "ast_scene")).get()).toEqual(before);
  });

  it("非场景资产 409 asset_not_scene，基准不写", async () => {
    const response = await call({ lighting: LIGHTING }, "ast_char");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "asset_not_scene" });
    expect(stored("ast_char")).toBeNull();
  });

  it("越权、别的项目的资产、不存在都是 404", async () => {
    for (const [assetId, projectId] of [
      ["ast_scene", "prj_other"],
      ["ast_foreign", "prj_1"],
      ["ast_missing", "prj_1"],
    ] as const) {
      const response = await call({ lighting: LIGHTING }, assetId, projectId);
      expect(response.status).toBe(404);
    }
    expect(stored("ast_foreign")).toBeNull();
  });

  it("schema 负例 400：缺 lighting、色温越界、多余字段、坏 JSON", async () => {
    const cases: Array<[unknown, string | undefined]> = [
      [{}, undefined],
      [{ lighting: { ...LIGHTING, colorTempK: 99999 } }, undefined],
      [{ lighting: LIGHTING, extra: 1 }, undefined],
      [null, "{not json"],
    ];
    for (const [body, raw] of cases) {
      const response = await call(body, "ast_scene", "prj_1", raw);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_input" });
    }
    expect(stored()).toBeNull();
  });
});
