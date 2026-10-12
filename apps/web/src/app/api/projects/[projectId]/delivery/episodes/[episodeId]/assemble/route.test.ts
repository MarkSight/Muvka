import type { MarkArtLandDb } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  deps: { current: null as unknown },
  createOrReuseActive: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: mocks.holder.db,
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));
vi.mock("@/lib/server/deliveryAssemblyReadiness", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/server/deliveryAssemblyReadiness")>();
  return {
    ...original,
    deliveryAssemblyReadiness: (db: MarkArtLandDb, input: never) =>
      original.deliveryAssemblyReadiness(db, input, mocks.deps.current as never),
  };
});

import {
  KIT_EPISODE_ID,
  addTrack,
  fakeReadinessDeps,
  makeAssemblyDb,
  previewTimelineForTrack,
  succeedTimeline,
} from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { deliveryAssemblyReadiness } from "@/lib/server/deliveryAssemblyReadiness";
import { POST } from "./route";

const ctx = (projectId: string, episodeId = KIT_EPISODE_ID) => ({
  params: Promise.resolve({ projectId, episodeId }),
});
const post = (body: unknown, projectId = "p", episodeId = KIT_EPISODE_ID) =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId, episodeId),
  );
const base = { aspect: "9:16", locale: "zh-CN" };
let db: MarkArtLandDb;

describe("POST delivery/episodes/[episodeId]/assemble", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = makeAssemblyDb();
    mocks.holder.db = db;
    mocks.deps.current = fakeReadinessDeps();
    mocks.currentUserId.mockResolvedValue("u");
    mocks.createOrReuseActive.mockReturnValue({ reused: false, task: { id: "tsk_1" } });
  });

  it("B-506-auth：他人项目、不存在的剧集 404，不入队", async () => {
    addTrack(db, 1);
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await post(base)).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await post(base, "p", "ep_missing")).status).toBe(404);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("body 严格校验：未知字段、非法画幅、缺语言都是 400", async () => {
    for (const body of [
      { ...base, extra: 1 },
      { aspect: "1:1", locale: "zh" },
      { aspect: "9:16" },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("B-506-blocked：任一轨有硬阻断 409 assembly_blocked 带逐轨原因，不入队", async () => {
    addTrack(db, 1);
    addTrack(db, 2, { selected: false });
    const response = await post(base);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("assembly_blocked");
    expect(body.tracks.find((t: { trackId: string }) => t.trackId === "trk_2").blockers).toEqual([
      "no_selected_video",
    ]);
    expect((await post({ ...base, draft: true })).status).toBe(409);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("U-2：只有草稿条件时，正式装配 409，草稿装配入队", async () => {
    addTrack(db, 1);
    mocks.deps.current = fakeReadinessDeps({
      probeVideoSize: async () => ({ width: 540, height: 960 }),
    });
    const finalResponse = await post(base);
    expect(finalResponse.status).toBe(409);
    expect((await finalResponse.json()).draftOnly).toBe(true);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();

    const draft = await post({ ...base, draft: true });
    expect(draft.status).toBe(202);
    expect(mocks.createOrReuseActive.mock.calls[0]?.[0].payload).toMatchObject({ draft: true });
  });

  it("可装配：202 任务提交结构；任务类型、关联对象、payload 带源哈希，不自动重试", async () => {
    addTrack(db, 1);
    const readiness = await deliveryAssemblyReadiness(
      db,
      { projectId: "p", scriptEpisodeId: KIT_EPISODE_ID, ...base, draft: false },
      fakeReadinessDeps(),
    );
    const response = await post(base);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ taskIds: ["tsk_1"], createdTaskIds: ["tsk_1"] });
    expect(mocks.createOrReuseActive).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "p",
        type: "delivery_assembly",
        relatedObject: { kind: "script_episode", id: KIT_EPISODE_ID },
        maxRetries: 0,
        payload: {
          scope: "episode",
          episodeId: KIT_EPISODE_ID,
          aspect: "9:16",
          locale: "zh-CN",
          draft: false,
          sourceHash: readiness.sourceHash,
        },
      }),
    );
  });

  it("B-506-dedupe：任务活动中再次触发复用同一任务", async () => {
    addTrack(db, 1);
    mocks.createOrReuseActive.mockReturnValue({ reused: true, task: { id: "tsk_1" } });
    const body = await (await post(base)).json();
    expect(body).toMatchObject({ reusedTaskIds: ["tsk_1"], deduped: true });
  });

  it("B-506-reuse-success：同输入已成功且未过期 200 reused，不建任务", async () => {
    const { trackId } = addTrack(db, 1);
    const readiness = await deliveryAssemblyReadiness(
      db,
      { projectId: "p", scriptEpisodeId: KIT_EPISODE_ID, ...base, draft: false },
      fakeReadinessDeps(),
    );
    const key = `ep:${KIT_EPISODE_ID}:9:16:zh-CN:final:${readiness.sourceHash.slice(0, 16)}`;
    const timelineId = previewTimelineForTrack(db, trackId, key);
    const outputCandidateId = succeedTimeline(db, timelineId);
    const response = await post(base);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ timelineId, outputCandidateId, reused: true });
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("B-506-stale-selection：expectedSelections 与当前选择不符 400 并带当前选择", async () => {
    addTrack(db, 1);
    const ok = await post({ ...base, expectedSelections: { trk_1: "vc_1" } });
    expect(ok.status).toBe(202);
    const response = await post({ ...base, expectedSelections: { trk_1: "vc_old" } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "stale_selection",
      expectedSelections: { trk_1: "vc_1" },
    });
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(1);
  });
});
