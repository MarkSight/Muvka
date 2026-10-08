/**
 * 回归来源：docs/fixlog/2026-10-07-home-connected-models.md。
 * 用真实启动、SQLite 与目录路由还原已启用连接更新工作流后图片/视频同时消失；
 * 只打桩身份和后台适配，不调用真实模型，不使用正式库。
 */
import { visibleCreationCatalog } from "@/lib/creationModelCatalog";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ db: undefined as unknown, userId: "usr_connected" }));
vi.mock("@markartland/db", async (importOriginal) => {
  const original = await importOriginal<typeof import("@markartland/db")>();
  return { ...original, createDb: () => fixture.db };
});
vi.mock("@/lib/server/auth", () => ({ currentUserId: async () => fixture.userId }));
vi.mock("@/lib/server/adminGuard", () => ({ requireSystemAdmin: async () => ({ ok: true }) }));
vi.mock("@/lib/server/comfyAdapt", () => ({ adaptComfyWorkflow: vi.fn(async () => undefined) }));

const original = await vi.importActual<typeof import("@markartland/db")>("@markartland/db");
const { comfyApiFiles, providerConfigs, users, eq, runMigrations } = original;
const { serverContext } = await import("./context");
const { GET } = await import("@/app/api/generations/catalog/route");
const { PUT } = await import("@/app/api/providers/[providerId]/route");
const globalRef = globalThis as unknown as { __markartland?: ReturnType<typeof serverContext> };

/** 旧版 studio ID 来自只读正式库诊断；它不等于当前 profile 钉住的 ID。 */
function prepare(enabled: boolean, system: boolean) {
  const db = original.createDb(":memory:");
  runMigrations(db);
  db.insert(users)
    .values({ id: fixture.userId, name: "Creator", passwordHash: "test", createdAt: 1 })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_old",
      providerId: "comfyui",
      userId: system ? null : fixture.userId,
      enabled,
      inputValues: { baseUrl: "http://127.0.0.1:8188" },
    })
    .run();
  db.insert(comfyApiFiles)
    .values({
      id: "cwf_31b95b90196be00e",
      name: "Qwen-Image Studio · 文生图",
      kind: "image",
      json: "{}",
      status: "ready",
      createdAt: 1,
    })
    .run();
  fixture.db = db;
  delete globalRef.__markartland;
  return db;
}

afterEach(() => {
  globalRef.__markartland?.taskCenter.stop();
  delete globalRef.__markartland;
  (fixture.db as ReturnType<typeof original.createDb>)?.$client.close();
});

describe("regression: 已连接图片与视频在首页消失（2026-10-07）", () => {
  it.each([true, false])("已有%s系统层连接启动后补齐当前工作流并保留旧行", async (system) => {
    const db = prepare(true, system);
    serverContext();
    const response = await GET();
    const { models } = await response.json();
    expect(response.status).toBe(200);
    const visible = visibleCreationCatalog(models).filter(
      (entry) => entry.capability.providerId === "comfyui",
    );
    expect(new Set(visible.map((entry) => entry.capability.modality))).toEqual(
      new Set(["image", "video"]),
    );
    const studioIds = Object.entries(COMFYUI_LOCAL_WORKFLOW_IDS)
      .filter(([key]) => key.startsWith("studio"))
      .map(([, id]) => id);
    expect(visible.map((entry) => entry.capability.modelName.split(":")[1]).sort()).toEqual(
      studioIds.sort(),
    );
    expect(studioIds).toContain(COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1);
    expect(studioIds).toContain(COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(10);
    expect(
      db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, "cwf_31b95b90196be00e")).get()
        ?.status,
    ).toBe("ready");
    expect(serverContext().db).toBe(db);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(10);
  });

  it("停用连接启动不登记，系统层启用后立即提供图片与视频", async () => {
    const db = prepare(false, true);
    serverContext();
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(1);
    const response = await PUT(
      new Request("http://localhost/api/providers/comfyui", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
      { params: Promise.resolve({ providerId: "comfyui" }) },
    );
    expect(response.status).toBe(200);
    const { models } = await (await GET()).json();
    expect(
      new Set(visibleCreationCatalog(models).map((entry) => entry.capability.modality)),
    ).toEqual(new Set(["image", "video"]));
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(10);
  });

  it("已启用系统连接只保存地址也补齐缺失工作流", async () => {
    const db = prepare(false, true);
    serverContext();
    db.update(providerConfigs).set({ enabled: true }).run();
    const response = await PUT(
      new Request("http://localhost/api/providers/comfyui", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inputValues: { baseUrl: "http://127.0.0.1:8188" } }),
      }),
      { params: Promise.resolve({ providerId: "comfyui" }) },
    );
    expect(response.status).toBe(200);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(10);
  });
});
