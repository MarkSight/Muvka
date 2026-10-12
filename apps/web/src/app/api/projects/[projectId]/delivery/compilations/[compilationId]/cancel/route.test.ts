import { type MarkArtLandDb, deliveryCompilations } from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  cancel: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.holder.db, taskCenter: { cancel: mocks.cancel } }),
}));

import { KIT_PROJECT_ID, makeCompilationDb } from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import {
  addCompilationMember,
  createDeliveryCompilation,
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

describe("POST delivery/compilations/[compilationId]/cancel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const kit = makeCompilationDb();
    db = kit.db;
    mocks.holder.db = db;
    mocks.currentUserId.mockResolvedValue("u");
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
  });

  it("排队中的合集取消：合集 cancelled，并取消它持有的任务", async () => {
    startDeliveryCompilation(db, owner, compilationId, "tsk_9");
    const response = await post();
    expect(response.status).toBe(200);
    expect(row()?.status).toBe("cancelled");
    expect(mocks.cancel).toHaveBeenCalledWith("tsk_9");
  });

  it("预览态取消没有任务可取消；重复取消幂等", async () => {
    expect((await post()).status).toBe(200);
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);
  });
});
