import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generationStream } from "./generationStream";
import { enqueueObjectPromptGeneration, runObjectPromptGeneration } from "./promptGeneration";

// reviewMode 候选交付（D-005/D-006）：候选写入 generationStream 的
// `prompt_review:{kind}:{id}` 流，对 DB 零写入；非 reviewMode 保持既有直写路径。
// 断言针对 stream 快照与 videoTracks.prompt 行，不依赖源码字符串。

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "ReviewMode fixture",
      artStyle: "2d_flat_design",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pc_video",
      providerId: "generic-video",
      enabled: true,
      inputValues: {},
      enabledModels: ["first-frame-default"],
    })
    .run();
  return db;
}

function insertEpisode(db: MarkArtLandDb) {
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "第一集",
      content: "主角进入车站并发现目标。",
      structured: { plot: "station encounter" },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function insertTrackFixture(db: MarkArtLandDb, trackId = "trk_1") {
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      sceneNo: 1,
      order: 0,
      videoDesc: { visual: "入口", characterAction: "进入" },
      imagePath: "objects/sb_1.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: trackId,
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      order: 0,
      model: "generic-video::first-frame-default",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: `vts_${trackId}`,
      projectId: "prj_1",
      videoTrackId: trackId,
      storyboardId: "sb_1",
      order: 0,
    })
    .run();
}

// generationStream 是 globalThis 单例，跨用例会保留已 settle 的流（retainMs
// 内不驱逐）。为让「无流」断言可靠，每个用例使用不同 track id 天然隔离 key。
describe("D-005/D-006 reviewMode 候选交付", () => {
  it("reviewMode=true：候选进入 prompt_review 流且 DB 零写入", async () => {
    const db = makeDb();
    insertEpisode(db);
    insertTrackFixture(db, "trk_1");
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
      reviewMode: true,
    });
    expect(result.task.payload.reviewMode).toBe(true);

    await runObjectPromptGeneration(db, result.task, async () => "候选提示词：少女在雨中奔跑。");

    const stream = generationStream.get("prj_1", "prompt_review:video_track:trk_1");
    expect(stream?.status).toBe("done");
    expect(stream?.text).toBe("候选提示词：少女在雨中奔跑。");
    // DB 零写入：prompt 仍为空。
    expect(db.select().from(videoTracks).get()?.prompt ?? "").toBe("");
  });

  it("reviewMode 缺省时保持既有直写路径（无候选流，prompt 由 formatter 落库）", async () => {
    const db = makeDb();
    insertEpisode(db);
    insertTrackFixture(db, "trk_2");
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_2" },
      mode: "generate",
    });
    expect(result.task.payload.reviewMode).toBeFalsy();

    await runObjectPromptGeneration(db, result.task, async () => {
      db.update(videoTracks).set({ prompt: "直写提示词" }).run();
      return undefined;
    });

    expect(generationStream.get("prj_1", "prompt_review:video_track:trk_2")).toBeNull();
    expect(db.select().from(videoTracks).get()?.prompt).toBe("直写提示词");
  });

  it("reviewMode=true 且候选为空串：仍交付空候选到流，不落库、不抛 prompt_empty_response", async () => {
    const db = makeDb();
    insertEpisode(db);
    insertTrackFixture(db, "trk_3");
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_3" },
      mode: "generate",
      reviewMode: true,
    });

    await runObjectPromptGeneration(db, result.task, async () => "");

    const stream = generationStream.get("prj_1", "prompt_review:video_track:trk_3");
    expect(stream?.status).toBe("done");
    expect(stream?.text).toBe("");
    expect(db.select().from(videoTracks).get()?.prompt ?? "").toBe("");
  });
});
