/**
 * 回归守卫：改提示词、换参考素材、改选候选三条修改路径互不覆盖
 * （来源：backlog 2026-08-06-游戏宣发视频流程 T-E05-F02-007，覆盖项 D-044）。
 *
 * 守护的契约：三条路径只追加候选或只改轨道字段，`videoCandidates` 的既有行不得被覆盖或删除；
 * `replaceTrackReferences` 虽然是整轨引用的全量刷新，但不碰候选行。
 * 断言读运行时数据库（跑过真实迁移的内存 sqlite），不扫源码文本，所以不限制被覆盖源文件的注释措辞。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  eq,
  projects,
  runMigrations,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import { replaceTrackReferences, updateTrack } from "../dataObjects/trackCommands";
import { completeVideoCandidate, createVideoGenerationCandidate } from "../videoRemoteRecovery";

/** 一个项目 + 两个角色资产 + 一条轨道 + 一条已完成候选；时间戳固定为 1/2。 */
function fixture() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Promo",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values([
      {
        id: "asset_hero_a",
        projectId: "prj_1",
        type: "character",
        name: "Hero A",
        referenceImagePath: "storage/images/hero-a.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "asset_hero_b",
        projectId: "prj_1",
        type: "character",
        name: "Hero B",
        referenceImagePath: "storage/images/hero-b.png",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: "原始提示词",
      durationSec: 15,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoCandidates)
    .values({
      id: "candidate_original",
      projectId: "prj_1",
      trackId: "track_1",
      filePath: "storage/videos/original.mp4",
      state: "succeeded",
      durationSec: 15,
      createdAt: 1,
    })
    .run();
  return db;
}

/** 读该轨道当前的候选行，用来断言「只增不减」。 */
function candidatesFor(db: ReturnType<typeof fixture>) {
  return db.select().from(videoCandidates).where(eq(videoCandidates.trackId, "track_1")).all();
}

/** 按生成路径追加一条候选并置为完成，模拟「又生成了一版」。 */
function appendCandidate(
  db: ReturnType<typeof fixture>,
  id: string,
  taskId: string,
  fileName: string,
) {
  createVideoGenerationCandidate(db, {
    id,
    projectId: "prj_1",
    trackId: "track_1",
    taskId,
    durationSec: 15,
    timestamp: 2,
  });
  completeVideoCandidate(db, id, {
    filePath: `storage/videos/${fileName}`,
    remoteSubmitted: false,
  });
}

/** 画布/API 上下文：只能改轨道字段（提示词、引用），不能直接改选候选。 */
const canvasContext = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "canvas" as const,
  operationId: "op_track_revision",
};
// 换候选归内部选择 owner，且要消费过连续性 gate 的证据；画布或 API 调用方不能直接选。
const gatedSelectionContext = {
  ...canvasContext,
  actor: "worker" as const,
  source: "task" as const,
};

describe("regression: 三条修改路径互不覆盖（2026-08-07）", () => {
  it("改提示词、换参考素材、改选候选后 videoCandidates 行数单调不减且旧候选保留", () => {
    const db = fixture();
    const initial = candidatesFor(db);
    expect(initial).toHaveLength(1);

    expect(updateTrack(db, canvasContext, "track_1", { prompt: "修改后的提示词" })).toMatchObject({
      ok: true,
    });
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()).toMatchObject({
      prompt: "修改后的提示词",
    });
    appendCandidate(db, "candidate_prompt", "task_prompt", "prompt.mp4");
    const afterPrompt = candidatesFor(db);
    expect(afterPrompt.length).toBeGreaterThanOrEqual(initial.length);
    expect(afterPrompt.map((candidate) => candidate.id)).toEqual(
      expect.arrayContaining(["candidate_original", "candidate_prompt"]),
    );

    expect(
      replaceTrackReferences(db, canvasContext, "track_1", [
        { sourceKind: "asset", sourceId: "asset_hero_b" },
      ]),
    ).toMatchObject({ ok: true });
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()).toMatchObject({
      referenceAssetIds: ["asset_hero_b"],
    });
    appendCandidate(db, "candidate_reference", "task_reference", "reference.mp4");
    const afterReference = candidatesFor(db);
    expect(afterReference.length).toBeGreaterThanOrEqual(afterPrompt.length);
    expect(afterReference.map((candidate) => candidate.id)).toEqual(
      expect.arrayContaining(["candidate_original", "candidate_prompt", "candidate_reference"]),
    );

    expect(
      updateTrack(db, gatedSelectionContext, "track_1", {
        selectedCandidateId: "candidate_prompt",
      }),
    ).toMatchObject({ ok: true });
    const afterSelection = candidatesFor(db);
    expect(afterSelection).toHaveLength(afterReference.length);
    expect(afterSelection.map((candidate) => candidate.id)).toEqual(
      expect.arrayContaining(["candidate_original", "candidate_prompt", "candidate_reference"]),
    );
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()).toMatchObject({
      selectedCandidateId: "candidate_prompt",
    });

    expect(
      updateTrack(db, gatedSelectionContext, "track_1", {
        selectedCandidateId: "candidate_reference",
      }),
    ).toMatchObject({ ok: true });
    expect(candidatesFor(db)).toHaveLength(afterSelection.length);
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()).toMatchObject({
      selectedCandidateId: "candidate_reference",
    });
  });
});
