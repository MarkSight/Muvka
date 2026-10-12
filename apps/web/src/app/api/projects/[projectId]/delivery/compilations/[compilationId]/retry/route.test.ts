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
  cancelDeliveryCompilation,
  createDeliveryCompilation,
  failDeliveryCompilation,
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
const row = () =>
  db.select().from(deliveryCompilations).where(eq(deliveryCompilations.id, compilationId)).get();

describe("POST delivery/compilations/[compilationId]/retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const kit = makeCompilationDb();
    db = kit.db;
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
    mocks.createOrReuseActive.mockReturnValue({ reused: false, task: { id: "tsk_2" } });
    const created = createDeliveryCompilation(db, owner, {
      compilationKey: "k",
      aspectRatio: "9:16",
      locale: "zh",
    });
    if (!created.ok) throw new Error(created.message);
    compilationId = created.value.compilation.id;
    for (const episode of kit.episodes)
      addCompilationMember(db, owner, compilationId, {
        scriptEpisodeId: episode.id,
        timelineId: episode.timelineId,
      });
  });

  it("他人项目、不存在的合集 404", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await post()).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await post("p", "cmp_missing")).status).toBe(404);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("失败的合集重试：换绑新任务回到 queued，202", async () => {
    startDeliveryCompilation(db, owner, compilationId, "tsk_1");
    markDeliveryCompilationRunning(db, owner, compilationId, "tsk_1");
    failDeliveryCompilation(db, owner, compilationId, "tsk_1", "ffmpeg_failed");
    const response = await post();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ createdTaskIds: ["tsk_2"] });
    expect(row()).toMatchObject({ status: "queued", taskId: "tsk_2" });
    expect(mocks.createOrReuseActive.mock.calls[0]?.[0]).toMatchObject({
      type: "delivery_assembly",
      payload: { scope: "series", compilationId },
    });
  });

  it("已取消的合集可重试", async () => {
    startDeliveryCompilation(db, owner, compilationId, "tsk_1");
    cancelDeliveryCompilation(db, owner, compilationId);
    expect((await post()).status).toBe(202);
  });

  it("不可重试的状态（preview）409，并取消刚建的任务", async () => {
    const response = await post();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("invalid_transition");
    expect(mocks.cancel).toHaveBeenCalledWith("tsk_2");
  });
});
