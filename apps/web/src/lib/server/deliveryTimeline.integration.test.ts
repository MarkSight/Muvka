import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  deliveryTimelineItems,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboards,
  toDataRef,
  users,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { composeDeliveryTimeline } from "./deliveryAssembly";
import {
  cancelDeliveryTimeline,
  completeDeliveryTimeline,
  failDeliveryTimeline,
  getDeliveryTimeline,
  markDeliveryTimelineRunning,
  previewDeliveryTimeline,
  retryDeliveryTimeline,
  startDeliveryTimeline,
} from "./deliveryTimeline";

const media = vi.hoisted(() => ({
  ffmpegArgs: [] as string[][],
  renames: [] as Array<[string, string]>,
  db: null as MarkArtLandDb | null,
}));

vi.mock("./ffmpeg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ffmpeg")>();
  return {
    ...actual,
    runFfmpeg: async (args: string[]) => {
      media.ffmpegArgs.push(args);
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      media.renames.push([from, to]);
    },
  };
});

vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => ({ id: "p" })) }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: media.db }),
}));

import { GET as getTracks } from "../../app/api/projects/[projectId]/tracks/route";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-timeline-integration-"));
process.env.MARKARTLAND_DATA_DIR = dataRoot;

/** 探测替身：每个片段 1 s，对应条目 `[0, 1000)`；没有真实文件。 */
const fakeProbe = (async () => ({
  status: "available",
  cached: false,
  facts: { durationSec: 1, audio: { present: false } },
})) as unknown as typeof import("./deliveryMediaProbe").probeDeliveryMedia;

function fakeTask(id: string) {
  return { id, projectId: "p", type: "delivery_assembly", payload: {} } as unknown as TaskRow;
}

const migrationFolder = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = {
  projectId: "p",
  actor: "system" as const,
  source: "task" as const,
  operationId: "delivery-timeline-integration",
};

type Seed = {
  db: MarkArtLandDb;
  inputs: Array<{
    scriptEpisodeId: string;
    videoTrackId: string;
    selectedCompositeId: string;
    inMs: number;
    outMs: number;
    transition: Record<string, unknown>;
    audio: Record<string, unknown>;
    subtitle: Record<string, unknown>;
    overlay: Record<string, unknown>;
    gateRunIds: string[];
  }>;
};

function fixture(): Seed {
  const db = createDb(":memory:");
  runMigrations(db, migrationFolder);
  db.insert(users)
    .values({ id: "u", name: "Timeline user", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "Timeline project", createdAt: 1, updatedAt: 1 })
    .run();

  const inputs: Seed["inputs"] = [];
  for (const source of [
    { suffix: "late", episode: 2, trackOrder: 3 },
    { suffix: "early", episode: 1, trackOrder: 2 },
  ]) {
    const episodeId = `ep_${source.suffix}`;
    const storyboardId = `sb_${source.suffix}`;
    const trackId = `track_${source.suffix}`;
    const candidateId = `candidate_${source.suffix}`;
    db.insert(scriptEpisodes)
      .values({
        id: episodeId,
        projectId: "p",
        episode: source.episode,
        name: episodeId,
        content: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: storyboardId,
        projectId: "p",
        scriptEpisodeId: episodeId,
        episode: source.episode,
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: trackId,
        projectId: "p",
        scriptEpisodeId: episodeId,
        storyboardId,
        order: source.trackOrder,
        aspectRatio: "16:9",
        selectedCandidateId: candidateId,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: candidateId,
        projectId: "p",
        targetKind: "video_track",
        targetId: trackId,
        mediaKind: "video_composite",
        filePath: `storage/final/${source.suffix}.mp4`,
        state: "succeeded",
        selected: true,
        selectedAt: 1,
        createdAt: 1,
      })
      .run();
    const gate = createOrReuseDeliveryGateRun(db, context, {
      candidateKind: "media_candidate",
      candidateId,
      policyVersion: "delivery-v1",
      sourceFingerprint: `source-${source.suffix}`,
    });
    if (!gate.ok) throw new Error(gate.message);
    const evidence = recordDeliveryGateResult(db, context, gate.value.id, {
      checkSource: "spec",
      checkId: "timeline-ready",
      status: "pass",
      ruleSource: "integration",
    });
    if (!evidence.ok) throw new Error(evidence.message);
    const passed = setDeliveryGateRunStatus(db, context, gate.value.id, "pass");
    if (!passed.ok) throw new Error(passed.message);
    inputs.push({
      scriptEpisodeId: episodeId,
      videoTrackId: trackId,
      selectedCompositeId: candidateId,
      inMs: 0,
      outMs: 1000,
      transition: { kind: "hard_cut" },
      audio: { mix: "source" },
      subtitle: { locale: "zh" },
      overlay: { title: source.suffix },
      gateRunIds: [gate.value.id],
    });
  }
  return { db, inputs };
}

function preview(seed: Seed, key: string, inputs = [...seed.inputs].reverse()) {
  return previewDeliveryTimeline(seed.db, context, {
    timelineKey: key,
    aspectRatio: "16:9",
    locale: "zh-CN",
    items: inputs,
  });
}

function requireTimeline(result: ReturnType<typeof previewDeliveryTimeline>) {
  if (!result.ok) throw new Error(result.message);
  return result.value.timeline;
}

function outputCandidate(db: MarkArtLandDb, timelineId: string, id: string) {
  db.insert(mediaCandidates)
    .values({
      id,
      projectId: "p",
      targetKind: "delivery_timeline",
      targetId: timelineId,
      mediaKind: "video_composite",
      filePath: `storage/final/${id}.mp4`,
      state: "succeeded",
      selected: false,
      createdAt: 2,
    })
    .run();
}

describe("交付 timeline 集成：D-088、D-089、D-090、D-091、D-098", () => {
  it("冻结规范输入并按 episode/track 排序；相同 timelineKey 幂等复用，不同快照和非法输入被拒绝", () => {
    const seed = fixture();
    const [late, early] = seed.inputs;
    if (!late || !early) throw new Error("timeline fixture must provide two inputs");
    const first = preview(seed, "delivery-key");
    const timeline = requireTimeline(first);
    expect(first.ok && first.value.items.map((item) => item.videoTrackId)).toEqual([
      "track_early",
      "track_late",
    ]);
    expect(first.ok && first.value.items[0]).toMatchObject({
      order: 0,
      transition: { kind: "hard_cut" },
      audio: { mix: "source" },
      subtitle: { locale: "zh" },
      overlay: { title: "early" },
    });
    const reused = preview(seed, "delivery-key", seed.inputs);
    expect(reused.ok && reused.value.timeline.id).toBe(timeline.id);
    expect(reused.ok && reused.reused).toBe(true);

    const changed = preview(seed, "delivery-key", [{ ...late, outMs: 999 }, early]);
    expect(changed.ok).toBe(false);
    if (!changed.ok)
      expect(changed).toMatchObject({
        code: "already_exists",
        details: { reason: "timeline_stale" },
      });

    const duplicate = preview(seed, "duplicate", [late, late]);
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe("invalid_input");
  });

  it("在 queued/running/succeeded/failed/cancelled/retry 生命周期中保持 task 归属和完成输出语义", () => {
    const seed = fixture();
    const timeline = requireTimeline(preview(seed, "lifecycle"));
    expect(startDeliveryTimeline(seed.db, context, timeline.id, "task-a").ok).toBe(true);
    const repeatedStart = startDeliveryTimeline(seed.db, context, timeline.id, "task-a");
    if (!repeatedStart.ok) throw new Error(repeatedStart.message);
    expect(repeatedStart.reused).toBe(true);
    expect(markDeliveryTimelineRunning(seed.db, context, timeline.id, "task-a").ok).toBe(true);
    outputCandidate(seed.db, timeline.id, "timeline-output");
    const completed = completeDeliveryTimeline(
      seed.db,
      context,
      timeline.id,
      "task-a",
      "timeline-output",
    );
    expect(completed.ok && completed.value.timeline).toMatchObject({
      status: "succeeded",
      outputCandidateId: "timeline-output",
    });

    const failedTimeline = requireTimeline(preview(seed, "failed"));
    startDeliveryTimeline(seed.db, context, failedTimeline.id, "task-b");
    markDeliveryTimelineRunning(seed.db, context, failedTimeline.id, "task-b");
    expect(
      failDeliveryTimeline(seed.db, context, failedTimeline.id, "task-b", "ffmpeg_failed").ok,
    ).toBe(true);
    const retried = retryDeliveryTimeline(seed.db, context, failedTimeline.id, "task-c");
    expect(retried.ok && retried.value.timeline).toMatchObject({
      status: "queued",
      taskId: "task-c",
      outputCandidateId: null,
      errorCode: null,
    });
    expect(cancelDeliveryTimeline(seed.db, context, failedTimeline.id).ok).toBe(true);
    const cancelled = getDeliveryTimeline(seed.db, context, failedTimeline.id);
    expect(cancelled.ok && cancelled.value.timeline).toMatchObject({
      status: "cancelled",
      outputCandidateId: null,
      errorCode: "cancelled",
    });
  });

  it("合成 worker 仅接受当前 pass；空 gate 或 source drift 均在合成前 fail closed，完成输出复用且新输出先写临时路径再原子替换、库里存 data ref", async () => {
    const seed = fixture();
    media.ffmpegArgs.length = 0;
    media.renames.length = 0;
    const compose = (id: string, timelineId: string, outputName: string) =>
      composeDeliveryTimeline(
        seed.db,
        fakeTask(id),
        new AbortController().signal,
        { timelineId, outputPath: join(dataRoot, outputName), locale: "zh-CN" },
        { probe: fakeProbe },
      );

    const generatedTimeline = requireTimeline(preview(seed, "worker-generated"));
    expect(startDeliveryTimeline(seed.db, context, generatedTimeline.id, "task-gen").ok).toBe(true);
    const generated = await compose("task-gen", generatedTimeline.id, "final.mp4");
    expect(media.ffmpegArgs).toHaveLength(1);
    expect(media.ffmpegArgs[0]).toContain(join(dataRoot, "final.task-gen.tmp.mp4"));
    expect(media.renames).toEqual([
      [join(dataRoot, "final.task-gen.tmp.mp4"), join(dataRoot, "final.mp4")],
    ]);
    const done = getDeliveryTimeline(seed.db, context, generatedTimeline.id);
    expect(done.ok && done.value.timeline.outputCandidateId).toBe(generated.outputCandidateId);
    const output = seed.db
      .select()
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, generated.outputCandidateId))
      .get();
    // B-508-dataref：库里存相对的 data ref，不是宿主绝对路径，且能还原回输出文件。
    expect(output?.filePath).toBe(toDataRef(join(dataRoot, "final.mp4")));
    expect(output?.filePath?.startsWith("/") || output?.filePath?.includes(":")).toBe(false);

    const reusedTimeline = requireTimeline(preview(seed, "worker-reused"));
    outputCandidate(seed.db, reusedTimeline.id, "existing-output");
    startDeliveryTimeline(seed.db, context, reusedTimeline.id, "task-reuse");
    const reused = await compose("task-reuse", reusedTimeline.id, "unused.mp4");
    expect(reused.outputCandidateId).toBe("existing-output");
    expect(media.ffmpegArgs).toHaveLength(1);

    const emptyTimeline = requireTimeline(preview(seed, "worker-empty-gate"));
    seed.db
      .update(deliveryTimelineItems)
      .set({ gateRunIds: [] })
      .where(eq(deliveryTimelineItems.timelineId, emptyTimeline.id))
      .run();
    startDeliveryTimeline(seed.db, context, emptyTimeline.id, "task-empty");
    await expect(compose("task-empty", emptyTimeline.id, "empty.mp4")).rejects.toThrow(
      "timeline_not_runnable",
    );
    expect(media.ffmpegArgs).toHaveLength(1);

    const driftTimeline = requireTimeline(preview(seed, "worker-source-drift"));
    seed.db
      .update(videoTracks)
      .set({ updatedAt: 2 })
      .where(eq(videoTracks.id, "track_early"))
      .run();
    const drift = getDeliveryTimeline(seed.db, context, driftTimeline.id);
    expect(drift.ok && drift.value).toMatchObject({ effectiveStatus: "stale", stale: true });
    startDeliveryTimeline(seed.db, context, driftTimeline.id, "task-drift");
    await expect(compose("task-drift", driftTimeline.id, "drift.mp4")).rejects.toThrow(
      "timeline_not_runnable",
    );
    expect(media.ffmpegArgs).toHaveLength(1);
  });

  it("tracks API 返回页面 read model 所需的 timeline effectiveStatus、staleReason 和安全 item 形状", async () => {
    const seed = fixture();
    const timeline = requireTimeline(preview(seed, "api-read"));
    seed.db
      .update(videoTracks)
      .set({ updatedAt: 2 })
      .where(eq(videoTracks.id, "track_early"))
      .run();
    media.db = seed.db;
    const response = await getTracks(new Request("http://localhost/api/projects/p/tracks"), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { deliveryQuality: { timelines: unknown[] } };
    expect(body.deliveryQuality.timelines).toEqual([
      expect.objectContaining({
        id: timeline.id,
        effectiveStatus: "stale",
        staleReason: expect.any(String),
        items: [
          expect.objectContaining({
            order: 0,
            scriptEpisodeId: "ep_early",
            videoTrackId: "track_early",
          }),
          expect.objectContaining({
            order: 1,
            scriptEpisodeId: "ep_late",
            videoTrackId: "track_late",
          }),
        ],
      }),
    ]);
  });
});
