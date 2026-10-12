import type { MarkArtLandDb } from "@markartland/db";
import { scriptEpisodes } from "@markartland/db";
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
  KIT_PROJECT_ID,
  addTrack,
  fakeReadinessDeps,
  makeAssemblyDb,
  previewTimelineForTrack,
  succeedTimeline,
} from "@/lib/server/__fixtures__/deliveryAssemblyKit";
import { deliveryAssemblyReadiness } from "@/lib/server/deliveryAssemblyReadiness";
import { POST } from "./route";

const ctx = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const post = (body: unknown, projectId = "p") =>
  POST(
    new Request("http://x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(projectId),
  );
const base = { aspect: "9:16", locale: "zh-CN" };
let db: MarkArtLandDb;

describe("POST delivery/assemble-all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db = makeAssemblyDb();
    mocks.holder.db = db;
    mocks.deps.current = fakeReadinessDeps();
    mocks.currentUserId.mockResolvedValue("u");
    let n = 0;
    mocks.createOrReuseActive.mockImplementation(() => ({
      reused: false,
      task: { id: `tsk_${++n}` },
    }));
  });

  it("他人项目 404；body 非法 400", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await post(base)).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await post({ aspect: "1:1", locale: "zh" })).status).toBe(400);
    expect((await post({ ...base, extra: true })).status).toBe(400);
  });

  it("逐集独立预检：可装配的各入队一条，阻断的集列入 blocked，不影响其它集", async () => {
    addTrack(db, 1);
    db.insert(scriptEpisodes)
      .values({
        id: "ep2",
        projectId: KIT_PROJECT_ID,
        episode: 2,
        name: "ep2",
        content: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const response = await post(base);
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body.submitted).toEqual([{ episodeId: KIT_EPISODE_ID, taskId: "tsk_1", reused: false }]);
    expect(body.blocked).toEqual([
      { episodeId: "ep2", draftOnly: false, episodeBlockers: ["no_tracks"], tracks: [] },
    ]);
    expect(body.upToDate).toEqual([]);
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(1);
    expect(mocks.createOrReuseActive.mock.calls[0]?.[0]).toMatchObject({
      type: "delivery_assembly",
      relatedObject: { kind: "script_episode", id: KIT_EPISODE_ID },
    });
  });

  it("已有当前成功成片的集不重复入队，列入 upToDate", async () => {
    const { trackId } = addTrack(db, 1);
    const readiness = await deliveryAssemblyReadiness(
      db,
      { projectId: "p", scriptEpisodeId: KIT_EPISODE_ID, ...base, draft: false },
      fakeReadinessDeps(),
    );
    const key = `ep:${KIT_EPISODE_ID}:9:16:zh-CN:final:${readiness.sourceHash.slice(0, 16)}`;
    succeedTimeline(db, previewTimelineForTrack(db, trackId, key));
    const body = await (await post(base)).json();
    expect(body.upToDate).toEqual([KIT_EPISODE_ID]);
    expect(body.submitted).toEqual([]);
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("草稿模式：只有草稿条件的集也入队；正式模式列入 blocked 且 draftOnly 为 true", async () => {
    addTrack(db, 1);
    mocks.deps.current = fakeReadinessDeps({
      probeVideoSize: async () => ({ width: 540, height: 960 }),
    });
    const finalBody = await (await post(base)).json();
    expect(finalBody.blocked).toEqual([
      expect.objectContaining({ episodeId: KIT_EPISODE_ID, draftOnly: true }),
    ]);
    const draftBody = await (await post({ ...base, draft: true })).json();
    expect(draftBody.submitted).toHaveLength(1);
  });
});
