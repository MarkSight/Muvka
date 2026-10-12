import { type MarkArtLandDb, deliveryCompilations } from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  createOrReuseActive: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.holder.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive, cancel: mocks.cancel },
  }),
}));

import { KIT_PROJECT_ID, makeCompilationDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import {
  addCompilationMember,
  completeDeliveryCompilation,
  createDeliveryCompilation,
  markDeliveryCompilationRunning,
  startDeliveryCompilation,
} from "@/lib/server/deliveryCompilation";
import { POST } from "./route";

const ctx = (projectId: string, compilationId: string) => ({
  params: Promise.resolve({ projectId, compilationId }),
});
const owner = {
  projectId: KIT_PROJECT_ID,
  actor: "user" as const,
  source: "api" as const,
  operationId: "op",
};
const post = (projectId = "p", id = compilationId) =>
  POST(new Request("http://x", { method: "POST" }), ctx(projectId, id));
let db: MarkArtLandDb;
let compilationId: string;
let episodes: ReturnType<typeof makeCompilationDb>["episodes"];

function addMembers(count: number) {
  for (const episode of episodes.slice(0, count)) {
    const added = addCompilationMember(db, owner, compilationId, {
      scriptEpisodeId: episode.id,
      timelineId: episode.timelineId,
    });
    if (!added.ok) throw new Error(added.message);
  }
}
const row = () =>
  db.select().from(deliveryCompilations).where(eq(deliveryCompilations.id, compilationId)).get();

describe("POST delivery/compilations/[compilationId]/start", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ({ db, episodes } = makeCompilationDb());
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
    mocks.createOrReuseActive.mockReturnValue({ reused: false, task: { id: "tsk_1" } });
    const created = createDeliveryCompilation(db, owner, {
      compilationKey: "k",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    compilationId = created.value.compilation.id;
  });

  it("他人项目、不存在的合集 404，不入队", async () => {
    addMembers(2);
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await post()).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await post("p", "cmp_missing")).status).toBe(404);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("B-510-series-blocked：缺集 409，原样透出 missingEpisodeIds，不留下孤儿任务", async () => {
    addMembers(1);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "series_blocked",
      missingEpisodeIds: ["e2"],
    });
    expect(row()?.status).toBe("preview");
    expect(mocks.cancel).toHaveBeenCalledWith("tsk_1");
  });

  it("启动：202 任务提交结构，合集转 queued 并记任务 id；payload 形状为 series 变体", async () => {
    addMembers(2);
    const response = await post();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ taskIds: ["tsk_1"], createdTaskIds: ["tsk_1"] });
    expect(row()).toMatchObject({ status: "queued", taskId: "tsk_1" });
    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p",
        type: "delivery_assembly",
        relatedObject: { kind: "project", id: "p" },
        maxRetries: 0,
        payload: {
          scope: "series",
          compilationId,
          aspect: "9:16",
          locale: "zh",
          sourceFingerprint: row()?.sourceFingerprint,
        },
      }),
    );
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("任务活动中再次启动：复用同一任务（幂等）", async () => {
    addMembers(2);
    await post();
    mocks.createOrReuseActive.mockReturnValue({ reused: true, task: { id: "tsk_1" } });
    const again = await post();
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({ reusedTaskIds: ["tsk_1"], deduped: true });
  });

  it("已成功且未过期：200 reused，不建任务", async () => {
    addMembers(2);
    startDeliveryCompilation(db, owner, compilationId, "tsk_0");
    markDeliveryCompilationRunning(db, owner, compilationId, "tsk_0");
    const done = completeDeliveryCompilation(
      db,
      owner,
      compilationId,
      "tsk_0",
      "storage/final/s.mp4",
    );
    if (!done.ok) throw new Error(done.message);
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      compilationId,
      outputCandidateId: done.value.compilation.outputCandidateId,
      reused: true,
    });
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });
});
