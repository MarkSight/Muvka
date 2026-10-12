import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  createOrReuseActive: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.holder.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));

import { makeRouteKitDb } from "@/lib/server/__fixtures__/voiceSoundRouteKit";
import { POST } from "./route";

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const post = (projectId: string, body: unknown) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId),
  );
let db: MarkArtLandDb;

describe("POST voice-profiles/design", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = makeRouteKitDb();
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("usr_1");
    mocks.createOrReuseActive.mockReturnValue({ reused: false, task: { id: "tsk_1" } });
  });

  it("别人的项目 404 且不入队", async () => {
    expect((await post("prj_2", { assetId: "ast_lin", model: "p:m" })).status).toBe(404);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("缺 model、候选数超范围、描述过长都是 400 invalid_input", async () => {
    for (const body of [
      { assetId: "ast_lin" },
      { assetId: "ast_lin", model: "p:m", candidateCount: 5 },
      { assetId: "ast_lin", model: "p:m", candidateCount: 0 },
      { assetId: "ast_lin", model: "p:m", instructions: "x".repeat(2001) },
    ]) {
      const response = await post("prj_1", body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("别的项目的角色 404，非角色资产 400", async () => {
    expect((await post("prj_1", { assetId: "ast_foreign", model: "p:m" })).status).toBe(404);
    const scene = await post("prj_1", { assetId: "ast_scene", model: "p:m" });
    expect(scene.status).toBe(400);
    expect((await scene.json()).error).toBe("invalid_input");
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("入队 voice_design，payload 只带描述与候选数", async () => {
    const response = await post("prj_1", {
      assetId: "ast_lin",
      model: "p:m",
      instructions: " 沉稳的年轻女声 ",
      candidateCount: 2,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ taskIds: ["tsk_1"], createdTaskIds: ["tsk_1"] });
    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "prj_1",
        type: "voice_design",
        model: "p:m",
        relatedObject: { kind: "asset", id: "ast_lin" },
        payload: { instructions: "沉稳的年轻女声", candidateCount: 2 },
      }),
    );
  });

  it("不给描述时 payload 为空，由 worker 生成描述", async () => {
    await post("prj_1", { assetId: "ast_lin", model: "p:m" });
    expect(mocks.createOrReuseActive.mock.calls[0]?.[0].payload).toEqual({});
  });
});
