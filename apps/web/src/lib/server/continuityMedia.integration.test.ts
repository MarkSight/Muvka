import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  projects,
  runMigrations,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { upsertLastFrameReference } from "./dataObjects/trackCommands";
import { extractLastFrame } from "./ffmpeg";
import { createPromoClipPipeline } from "./promoClipPipeline";

function mediaDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: "A stable shot",
      durationSec: 2,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const operation = {
  projectId: "prj_1",
  actor: "worker" as const,
  source: "task" as const,
  operationId: "op_last_frame",
};

describe("连贯性媒体运行时链路", () => {
  it("原子发布 EOF 回退帧，并拒绝 worker 的过期指纹", async () => {
    const root = mkdtempSync(join(tmpdir(), "markartland-continuity-media-"));
    const db = mediaDb();
    try {
      db.insert(videoCandidates)
        .values({
          id: "candidate_1",
          projectId: "prj_1",
          trackId: "track_1",
          filePath: "storage/videos/candidate-1.mp4",
          state: "succeeded",
          inputFingerprint: "fingerprint-1",
          durationSec: 2,
          createdAt: 1,
        })
        .run();
      const outputPath = join(root, "last-frame.png");
      let attempt = 0;
      const artifact = await extractLastFrame({
        sourcePath: join(root, "candidate-1.mp4"),
        outputPath,
        epsilonSec: 0.1,
        fallbackOffsetsSec: [0.2],
        runCommand: async (command, args) => {
          if (command === "ffprobe") return { stdout: "2.0" };
          attempt += 1;
          const target = args.at(-1);
          if (!target) throw new Error("missing_output");
          writeFileSync(target, attempt === 1 ? Buffer.alloc(0) : Buffer.from("frame"));
          return {};
        },
      });

      expect(artifact).toMatchObject({ attempts: 2, positionSec: 1.8, sizeBytes: 5 });
      expect(readFileSync(outputPath, "utf8")).toBe("frame");
      expect(
        upsertLastFrameReference(db, operation, "track_1", {
          artifactPath: outputPath,
          sourceCandidateId: "candidate_1",
          sourceFingerprint: "fingerprint-1",
        }),
      ).toMatchObject({ ok: true });

      db.insert(videoCandidates)
        .values({
          id: "candidate_2",
          projectId: "prj_1",
          trackId: "track_1",
          filePath: "storage/videos/candidate-2.mp4",
          state: "succeeded",
          inputFingerprint: "fingerprint-2",
          durationSec: 2,
          createdAt: 2,
        })
        .run();
      expect(
        upsertLastFrameReference(db, operation, "track_1", {
          artifactPath: join(root, "stale-frame.png"),
          sourceCandidateId: "candidate_1",
          sourceFingerprint: "fingerprint-1",
        }),
      ).toMatchObject({ ok: false, code: "version_conflict" });
      expect(
        db
          .select({ sourceId: videoTrackReferences.sourceId })
          .from(videoTrackReferences)
          .where(eq(videoTrackReferences.role, "last_frame"))
          .get(),
      ).toEqual({ sourceId: outputPath });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("宣发前驱失败后不创建或发布视频媒体", () => {
    const created: Array<{ id: string; stage: string }> = [];
    const pipeline = createPromoClipPipeline({
      projectId: "prj_1",
      clipId: "clip_1",
      brief: {
        id: "clip-1",
        title: "The gate opens",
        narrativeStyleId: "promo-narrative-cinematic-teaser",
        sceneStyleId: "style-cinematic",
        durationSec: 15,
        purpose: "ua_creative",
        hookType: "mystery",
        cta: "Play now",
        aspects: ["16:9"],
        gameplayProofAssetId: "asset-gameplay-1",
        gameplayProofAtSec: 2,
        gameplayProofProvenance: "imported",
      },
      createTask: ({ stage }) => {
        const task = { id: `task_${stage}`, stage };
        created.push(task);
        return task;
      },
    });

    pipeline.start();
    pipeline.onTaskFailed(pipeline.state.activeTaskId ?? "missing", "continuity_unavailable");

    expect(pipeline.state).toMatchObject({
      stage: "blocked",
      blockedReason: "continuity_unavailable",
    });
    expect(created.map((task) => task.stage)).toEqual(["script"]);
  });
});
