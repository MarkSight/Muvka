import { join } from "node:path";
import {
  createDb,
  mediaCandidates,
  projects,
  runMigrations,
  tasks,
  users,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { clearFfmpegProbeCache } from "./ffmpeg";
import { runExport } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function makeDb(
  promoPurpose: "ua_creative" | "social_short" | "official_trailer" = "official_trailer",
) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_export", name: "Export User", passwordHash: "hash", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project_export",
      userId: "usr_export",
      name: "Crystal Quest",
      promoPurpose,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_export",
      projectId: "project_export",
      order: 0,
      selectedCandidateId: "video_selected",
      aspectRatio: "16:9",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function createExportTask(db: ReturnType<typeof makeDb>, payload: Record<string, unknown>) {
  return new TaskCenter(db).create({
    projectId: "project_export",
    type: "export",
    relatedObject: { kind: "media_candidate", id: "candidate_export" },
    payload,
    maxRetries: 0,
  });
}

function insertCandidate(db: ReturnType<typeof makeDb>, errorReason: string, selected = false) {
  db.insert(mediaCandidates)
    .values({
      id: "candidate_export",
      projectId: "project_export",
      targetKind: "video_track",
      targetId: "track_export",
      mediaKind: "video_composite",
      filePath: "/input/selected.mp4",
      state: "succeeded",
      errorReason,
      selected,
      selectedAt: selected ? 1 : null,
      createdAt: 1,
    })
    .run();
}

const exportPayload = {
  candidateId: "candidate_export",
  outputDirectory: "/output/promos",
  sequence: 7,
  narrativeStyle: "cinematic teaser",
  durationSec: 15,
  aspect: "16:9",
  locale: "en",
  aiDisclosure: {
    generationModel: "video-model-v1",
    generatedRatio: 0.75,
    humanIntervention: ["keyframe cleanup", "final review"],
  },
};

function expectedOutputPath(fileName: string): string {
  return join(exportPayload.outputDirectory, fileName);
}

describe("export worker", () => {
  beforeEach(() => clearFfmpegProbeCache());

  it("rejects a selected composite whose delivery gate did not pass before invoking ffmpeg", async () => {
    const db = makeDb();
    insertCandidate(db, JSON.stringify({ gate: "fail", reason: "text_integrity" }));
    const task = createExportTask(db, exportPayload);
    const calls: string[] = [];

    await expect(
      runExport(db, task, new AbortController().signal, {
        runCommand: async (command) => {
          calls.push(command);
          return { stdout: "ffmpeg version 7.0" };
        },
      }),
    ).rejects.toMatchObject({ code: "export_delivery_gate_failed" });
    expect(calls).toEqual([]);
  });

  it("rejects an official trailer without the complete AI disclosure", async () => {
    const db = makeDb();
    insertCandidate(db, JSON.stringify({ gate: "pass" }));
    const task = createExportTask(db, { ...exportPayload, aiDisclosure: undefined });
    const calls: string[] = [];

    await expect(
      runExport(db, task, new AbortController().signal, {
        runCommand: async (command) => {
          calls.push(command);
          return { stdout: "ffmpeg version 7.0" };
        },
      }),
    ).rejects.toMatchObject({ code: "export_ai_disclosure_required" });
    expect(calls).toEqual([]);
  });

  it("rejects a composite when its track has no selected video candidate", async () => {
    const db = makeDb();
    db.update(videoTracks)
      .set({ selectedCandidateId: null })
      .where(eq(videoTracks.id, "track_export"))
      .run();
    insertCandidate(db, JSON.stringify({ gate: "pass" }));
    const task = createExportTask(db, exportPayload);
    const calls: string[] = [];

    await expect(
      runExport(db, task, new AbortController().signal, {
        runCommand: async (command) => {
          calls.push(command);
          return { stdout: "ffmpeg version 7.0" };
        },
      }),
    ).rejects.toMatchObject({ code: "export_candidate_not_selected" });
    expect(calls).toEqual([]);
  });

  it("exports the selected gated composite and embeds official disclosure metadata", async () => {
    const db = makeDb();
    insertCandidate(db, JSON.stringify({ gate: "pass" }));
    const task = createExportTask(db, exportPayload);
    const calls: Array<{ command: string; args: string[] }> = [];

    await runExport(db, task, new AbortController().signal, {
      runCommand: async (command, args) => {
        calls.push({ command, args });
        return { stdout: `${command} version 7.0` };
      },
    });

    const exportCall = calls.find(
      ({ command, args }) => command === "ffmpeg" && !args.includes("-version"),
    );
    expect(exportCall?.args).toEqual(
      expect.arrayContaining([
        "-i",
        "/input/selected.mp4",
        "-metadata",
        "ai_generated=true",
        "-metadata",
        "ai_disclosure_model=video-model-v1",
        "-metadata",
        "ai_disclosure_generated_ratio=0.75",
        "-metadata",
        "ai_disclosure_human_intervention=keyframe cleanup;final review",
        expectedOutputPath("Crystal_Quest_007_cinematic_teaser_15s_16x9.mp4"),
      ]),
    );

    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload).toMatchObject({
      exportResult: {
        fileName: "Crystal_Quest_007_cinematic_teaser_15s_16x9.mp4",
        outputPath: expectedOutputPath("Crystal_Quest_007_cinematic_teaser_15s_16x9.mp4"),
        mediaMetadata: { aiGenerated: true, promoPurpose: "official_trailer" },
        aiDisclosure: exportPayload.aiDisclosure,
      },
    });
  });

  it("replays the same task into the same deterministic result", async () => {
    const db = makeDb();
    insertCandidate(db, JSON.stringify({ gate: "pass" }));
    const task = createExportTask(db, exportPayload);
    const calls: Array<{ command: string; args: string[] }> = [];
    const runCommand = async (command: string, args: string[]) => {
      calls.push({ command, args });
      return { stdout: `${command} version 7.0` };
    };

    clearFfmpegProbeCache();
    await runExport(db, task, new AbortController().signal, { runCommand });
    const first = db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult;
    clearFfmpegProbeCache();
    await runExport(db, task, new AbortController().signal, { runCommand });
    const second = db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload.exportResult;

    expect(second).toEqual(first);
    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).all()).toHaveLength(1);
    expect(
      calls.filter(({ command, args }) => command === "ffmpeg" && !args.includes("-version")),
    ).toHaveLength(2);
  });

  it("uses a rewritten filename template supplied by the export task", async () => {
    const db = makeDb();
    insertCandidate(db, JSON.stringify({ gate: "pass" }));
    const task = createExportTask(db, {
      ...exportPayload,
      filenameTemplate: "{gameName}-{sequence}-{aspect}.mp4",
    });

    await runExport(db, task, new AbortController().signal, {
      runCommand: async (command) => ({ stdout: `${command} version 7.0` }),
    });

    expect(db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.payload).toMatchObject({
      exportResult: {
        fileName: "Crystal_Quest-007-16x9.mp4",
        outputPath: expectedOutputPath("Crystal_Quest-007-16x9.mp4"),
      },
    });
  });
});
