import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MarkArtLandDb, deliveryTimelines } from "@markartland/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  holder: { db: null as unknown },
  deps: { current: null as unknown },
}));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.holder.db }) }));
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
import { GET } from "./route";

const ctx = (projectId: string, episodeId = KIT_EPISODE_ID) => ({
  params: Promise.resolve({ projectId, episodeId }),
});
const get = (query: string, projectId = "p", episodeId = KIT_EPISODE_ID) =>
  GET(new Request(`http://x/?${query}`), ctx(projectId, episodeId));
let db: MarkArtLandDb;
const dataRoot = mkdtempSync(join(tmpdir(), "mal-readiness-"));

describe("GET delivery/episodes/[episodeId]/readiness", () => {
  beforeEach(() => {
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    db = makeAssemblyDb();
    mocks.holder.db = db;
    mocks.deps.current = fakeReadinessDeps();
    mocks.currentUserId.mockResolvedValue("u");
  });

  it("他人的项目、不存在的剧集都是 404", async () => {
    mocks.currentUserId.mockResolvedValue("someone");
    expect((await get("aspect=9:16&locale=zh-CN")).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("u");
    expect((await get("aspect=9:16&locale=zh-CN", "p", "ep_missing")).status).toBe(404);
  });

  it("参数非法（画幅不在交付范围、缺语言、多余参数）400 invalid_input", async () => {
    for (const query of ["aspect=1:1&locale=zh-CN", "aspect=9:16", "aspect=9:16&locale=zh&x=1"]) {
      const response = await get(query);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("invalid_input");
    }
  });

  it("返回逐轨预检、时间线键与当前时间线（没有则 null）", async () => {
    addTrack(db, 1);
    const body = await (await get("aspect=9:16&locale=zh-CN")).json();
    expect(body).toMatchObject({ ready: true, draftOnly: false, draft: false, timeline: null });
    expect(body.tracks).toHaveLength(1);
    expect(body.timelineKey).toBe(
      `ep:${KIT_EPISODE_ID}:9:16:zh-CN:final:${body.sourceHash.slice(0, 16)}`,
    );
  });

  it("draft=true 用草稿键；已有同键成功时间线则带出输出候选", async () => {
    const { trackId } = addTrack(db, 1);
    const draft = await (await get("aspect=9:16&locale=zh-CN&draft=true")).json();
    expect(draft.timelineKey).toContain(":draft:");
    const key = draft.timelineKey as string;
    const timelineId = previewTimelineForTrack(db, trackId, key);
    const outputId = succeedTimeline(db, timelineId);
    const again = await (await get("aspect=9:16&locale=zh-CN&draft=true")).json();
    expect(again.timeline).toMatchObject({
      id: timelineId,
      effectiveStatus: "succeeded",
      outputCandidateId: outputId,
    });
  });

  it("成功时间线带成片 / 外挂字幕 / 署名的 data ref（只回项目相对引用，文件不在就是 null）", async () => {
    const { trackId } = addTrack(db, 1);
    const readiness = await (await get("aspect=9:16&locale=zh-CN")).json();
    const timelineId = previewTimelineForTrack(db, trackId, readiness.timelineKey);
    succeedTimeline(db, timelineId);
    const bare = (await (await get("aspect=9:16&locale=zh-CN")).json()).timeline;
    expect(bare).toMatchObject({
      outputPath: "storage/final/out.mp4",
      srtPath: null,
      creditsPath: null,
      errorCode: null,
    });
    mkdirSync(join(dataRoot, "storage", "final"), { recursive: true });
    writeFileSync(join(dataRoot, "storage", "final", "out.srt"), "1");
    writeFileSync(join(dataRoot, "storage", "final", "out.sound-credits.txt"), "c");
    const full = (await (await get("aspect=9:16&locale=zh-CN")).json()).timeline;
    expect(full).toMatchObject({
      outputPath: "storage/final/out.mp4",
      srtPath: "storage/final/out.srt",
      creditsPath: "storage/final/out.sound-credits.txt",
    });
  });

  it("失败的时间线带 errorCode，没有输出路径", async () => {
    const { trackId } = addTrack(db, 1);
    const readiness = await (await get("aspect=9:16&locale=zh-CN")).json();
    const timelineId = previewTimelineForTrack(db, trackId, readiness.timelineKey);
    db.update(deliveryTimelines)
      .set({ status: "failed", errorCode: "timeline_gate_unchecked" })
      .where(eq(deliveryTimelines.id, timelineId))
      .run();
    const { timeline } = await (await get("aspect=9:16&locale=zh-CN")).json();
    expect(timeline).toMatchObject({
      effectiveStatus: "failed",
      errorCode: "timeline_gate_unchecked",
      outputPath: null,
      srtPath: null,
      creditsPath: null,
    });
  });
});
