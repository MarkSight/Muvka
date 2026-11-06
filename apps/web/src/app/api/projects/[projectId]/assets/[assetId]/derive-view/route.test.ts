/**
 * 资产视角衍生路由（图像精修设计 D-713）：创建 / 复用视角衍生行、入队生成任务、前置条件与错误映射。
 *
 * 跨层：路由 → 真实 sqlite、真实 `deriveViewPose` 与真实 `TaskCenter`（任务行与衍生行就是断言对象）。
 * 替身：只替换 `requireProject`（鉴权）与默认模型解析；不访问任何供应商。
 */
import { join } from "node:path";
import { assets, createDb, derivedAssets, projects, runMigrations, tasks, users } from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: undefined as unknown,
  taskCenter: undefined as unknown,
  defaultModel: "prov::image-model" as string | null,
}));

vi.mock("@/lib/server/guard", () => ({
  requireProject: async (projectId: string) =>
    projectId === "prj_1" ? { id: "prj_1", userId: "usr_1" } : null,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.db, taskCenter: mocks.taskCenter }),
}));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => mocks.defaultModel }));

import { POST } from "./route";

const VIEW = { version: 1, azimuthDeg: 45, elevationDeg: 15, shotSize: "medium", lensMm: 50 };

let db: ReturnType<typeof createDb>;

function call(body: unknown, assetId = "ast_char", projectId = "prj_1", raw?: string) {
  return POST(
    new Request("http://localhost/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw ?? JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, assetId }) },
  );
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
  mocks.taskCenter = new TaskCenter(db);
  mocks.defaultModel = "prov::image-model";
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
        id: "ast_char",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        generatedImagePath: "storage/images/hero.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_bare",
        projectId: "prj_1",
        type: "character",
        name: "Bare",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_voice",
        projectId: "prj_1",
        type: "audio",
        name: "Line",
        generatedImagePath: "storage/images/x.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_foreign",
        projectId: "prj_other",
        type: "character",
        name: "Foreign",
        generatedImagePath: "storage/images/f.png",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
});

describe("D-713 derive-view 路由", () => {
  it("创建视角衍生行并入队生成任务，衍生行置为排队", async () => {
    const response = await call({ view: VIEW, name: "右前 45°", model: null });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.reused).toBe(false);
    expect(body.derivedAsset).toMatchObject({
      baseAssetId: "ast_char",
      kind: "pose",
      name: "右前 45°",
      referenceImagePath: "storage/images/hero.png",
    });
    expect(JSON.parse(body.derivedAsset.viewSpec)).toEqual(VIEW);
    const [task] = db.select().from(tasks).all();
    expect(task).toMatchObject({
      type: "derived_asset_generation",
      model: "prov::image-model",
      relatedObject: { kind: "derived_asset", id: body.derivedAsset.id },
      payload: { promptMode: "regenerate" },
    });
    expect(body.taskSubmission.createdTaskIds).toEqual([task?.id]);
    expect(db.select().from(derivedAssets).get()?.generationState).toBe("queued");
  });

  it("同一视角再次提交复用衍生行与活动任务，不新建也不改名", async () => {
    const first = await (await call({ view: VIEW, name: "A", model: null })).json();
    const second = await (await call({ view: VIEW, name: "B", model: null })).json();

    expect(second.reused).toBe(true);
    expect(second.derivedAsset.id).toBe(first.derivedAsset.id);
    expect(second.derivedAsset.name).toBe("A");
    expect(second.taskSubmission.reusedTaskIds).toEqual(first.taskSubmission.createdTaskIds);
    expect(db.select().from(derivedAssets).all()).toHaveLength(1);
    expect(db.select().from(tasks).all()).toHaveLength(1);
  });

  it("不同视角是新的衍生行；显式 model 优先于项目默认", async () => {
    await call({ view: VIEW, name: "A", model: null });
    const other = await (
      await call({ view: { ...VIEW, azimuthDeg: -90 }, name: "左侧", model: "prov::other" })
    ).json();
    expect(other.reused).toBe(false);
    expect(db.select().from(derivedAssets).all()).toHaveLength(2);
    expect(
      db
        .select()
        .from(tasks)
        .all()
        .map((row) => row.model),
    ).toContain("prov::other");
  });

  it("schema 负例 400：角度不是 15 的倍数、缺视角、多余字段、空名称、坏 JSON", async () => {
    const cases: Array<[unknown, string | undefined]> = [
      [{ view: { ...VIEW, azimuthDeg: 20 }, name: "x" }, undefined],
      [{ name: "x" }, undefined],
      [{ view: VIEW, name: "x", extra: 1 }, undefined],
      [{ view: VIEW, name: "  " }, undefined],
      [null, "{not json"],
    ];
    for (const [body, raw] of cases) {
      const response = await call(body, "ast_char", "prj_1", raw);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_input" });
    }
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("他人项目、别的项目的资产、不存在或不支持类型的基础资产都是 404", async () => {
    for (const [assetId, projectId] of [
      ["ast_char", "prj_other"],
      ["ast_foreign", "prj_1"],
      ["ast_missing", "prj_1"],
      ["ast_voice", "prj_1"],
    ] as const) {
      const response = await call({ view: VIEW, name: "x" }, assetId, projectId);
      expect(response.status).toBe(404);
    }
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
  });

  it("基础资产还没有图是 400，不建衍生行也不建任务", async () => {
    const response = await call({ view: VIEW, name: "x" }, "ast_bare");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_transition" });
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });

  it("没有图片模型时 409 model_not_configured，不建任务", async () => {
    mocks.defaultModel = null;
    const response = await call({ view: VIEW, name: "x" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "model_not_configured", kind: "image" });
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
});
