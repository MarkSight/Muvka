/**
 * 交付合成 worker 的分层混音接线（D-309 / D-417 / D-418）：冻结的 `audio` 与 TTS 产物进成片，字幕外挂。
 *
 * 规格：
 *   1. 时间线带冻结的环境 / 配乐与 TTS 预混：先预混三条 stem，再把它们作为额外输入交给合成命令；
 *      各片段此时一律用静音源占位——模型自带音轨不入片，人声只来自 TTS stem。
 *   2. `.srt` 外挂在成片旁，时间取 TTS 实测时间轴；工作目录里的 stem 合成后删除。
 *   3. 没有任何音频层（素材库没装、没配音）：不预混 stem，合成命令与改动前一致。
 * 替身：ffmpeg 执行器（记录参数、给 stem 落占位文件）、rename、媒体探测（按路径给时长）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mediaCandidates,
  scriptEpisodes,
  storyboards,
  toDataRef,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  VOICE_CONTEXT,
  type VoiceTestDb,
  makeVoiceDb,
  seedAudioVersion,
} from "./__fixtures__/voiceWorkerKit";
import {
  createOrReuseDeliveryGateRun,
  recordDeliveryGateResult,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { registerSoundEntry } from "./dataObjects/soundLibraryCommands";
import { previewDeliveryTimeline, startDeliveryTimeline } from "./deliveryTimeline";
import { recordMediaCandidate } from "./mediaCandidates";
import { encodeTtsLineFingerprint } from "./shotDialogueTimeline";

const media = vi.hoisted(() => ({ ffmpegArgs: [] as string[][] }));

vi.mock("./ffmpeg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ffmpeg")>();
  return {
    ...actual,
    runFfmpeg: async (args: string[]) => {
      media.ffmpegArgs.push(args);
      const output = args[args.length - 1] ?? "";
      if (output.endsWith(".wav")) writeFileSync(output, "stem");
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: async () => undefined };
});

/** 视频片段按文件名给时长（1.mp4 = 5 s，2.mp4 = 7 s），预混 / 素材 wav 一律 3 s；视频都带着（模拟没去干净的）模型音轨。 */
vi.mock("./deliveryMediaProbe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./deliveryMediaProbe")>();
  return {
    ...actual,
    probeDeliveryMedia: async (input: { mediaPath: string }) => {
      const seconds = input.mediaPath.endsWith(".wav")
        ? 3
        : input.mediaPath.endsWith("2.mp4")
          ? 7
          : 5;
      return {
        status: "available",
        cached: false,
        facts: { durationSec: seconds, audio: { present: true } },
      };
    },
  };
});

import { composeDeliveryTimeline } from "./deliveryAssembly";

const dataRoot = mkdtempSync(join(tmpdir(), "delivery-worker-audio-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

function seedTimeline(options: { library: boolean; premix: boolean }) {
  const db: VoiceTestDb = makeVoiceDb([]);
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "ep",
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const items: Array<{
    scriptEpisodeId: string;
    videoTrackId: string;
    selectedCompositeId: string;
    inMs: number;
    outMs: number;
    gateRunIds: string[];
  }> = [];
  for (const n of [1, 2]) {
    const premix = join(dataRoot, `premix_${n}.wav`);
    writeFileSync(premix, "premix");
    db.insert(storyboards)
      .values({
        id: `sb_${n}`,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        episode: 1,
        order: n,
        sceneNo: 1,
        durationSec: n === 1 ? 5 : 7,
        audioPath: options.premix && n === 1 ? toDataRef(premix) : null,
        videoDesc: {
          scene: "画室",
          soundEffects: [{ text: "风扇嗡鸣", category: "amb.fan_hum" }],
          emotion: "紧张",
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: `trk_${n}`,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        storyboardId: `sb_${n}`,
        order: n,
        aspectRatio: "16:9",
        selectedCandidateId: `cand_${n}`,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: `m_${n}`,
        projectId: "prj_1",
        videoTrackId: `trk_${n}`,
        storyboardId: `sb_${n}`,
        order: 0,
      })
      .run();
    db.insert(mediaCandidates)
      .values({
        id: `cand_${n}`,
        projectId: "prj_1",
        targetKind: "video_track",
        targetId: `trk_${n}`,
        mediaKind: "video_composite",
        filePath: `storage/final/${n}.mp4`,
        state: "succeeded",
        selected: true,
        selectedAt: 1,
        createdAt: 1,
      })
      .run();
    const gate = createOrReuseDeliveryGateRun(db, VOICE_CONTEXT, {
      candidateKind: "media_candidate",
      candidateId: `cand_${n}`,
      policyVersion: "delivery-v1",
      sourceFingerprint: `source-${n}`,
    });
    if (!gate.ok) throw new Error(gate.message);
    recordDeliveryGateResult(db, VOICE_CONTEXT, gate.value.id, {
      checkSource: "spec",
      checkId: "timeline-ready",
      status: "pass",
      ruleSource: "test",
    });
    setDeliveryGateRunStatus(db, VOICE_CONTEXT, gate.value.id, "pass");
    items.push({
      scriptEpisodeId: "ep_1",
      videoTrackId: `trk_${n}`,
      selectedCompositeId: `cand_${n}`,
      inMs: 0,
      outMs: n === 1 ? 5000 : 7000,
      gateRunIds: [gate.value.id],
    });
  }
  if (options.premix) {
    recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "audio",
      filePath: toDataRef(join(dataRoot, "premix_1.wav")),
      state: "succeeded",
      inputFingerprint: "tts-premix:t",
      select: true,
    });
    for (const line of [{ lineId: "l1", text: "你来了", startMs: 300, endMs: 1300 }]) {
      recordMediaCandidate(db, {
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_1",
        mediaKind: "audio",
        filePath: null,
        state: "succeeded",
        inputFingerprint: encodeTtsLineFingerprint({
          taskId: "t",
          speaker: "林晚",
          voiceProfileId: "vp",
          anchorSha256: "sha",
          anchorTranscript: "a",
          model: "m",
          ...line,
        }),
      });
    }
  }
  if (options.library) {
    const add = (layer: "ambient" | "music", category: string, label: string) => {
      const result = registerSoundEntry(db, VOICE_CONTEXT, {
        mediaVersionId: seedAudioVersion(db, dataRoot, label),
        layer,
        category,
        source: "user_recorded",
        license: { kind: "own", declaredByUserId: "usr_1", declaredAt: 1 },
        durationMs: 30_000,
        loopable: true,
      });
      if (!result.ok) throw new Error(result.message);
    };
    add("ambient", "amb.fan_hum", "worker_fan");
    add("music", "music.suspense", "worker_music");
  }
  return { db, items };
}

async function runTimeline(
  seed: ReturnType<typeof seedTimeline>,
  outputName: string,
  items = seed.items,
) {
  const preview = previewDeliveryTimeline(seed.db, VOICE_CONTEXT, {
    timelineKey: `k-${outputName}`,
    aspectRatio: "16:9",
    locale: "zh-CN",
    items,
  });
  if (!preview.ok) throw new Error(preview.message);
  const outputPath = join(dataRoot, outputName);
  startDeliveryTimeline(seed.db, VOICE_CONTEXT, preview.value.timeline.id, "task_compose");
  await composeDeliveryTimeline(
    seed.db,
    { id: "task_compose", projectId: "prj_1", type: "delivery_assembly", payload: {} } as TaskRow,
    new AbortController().signal,
    { timelineId: preview.value.timeline.id, outputPath, locale: "zh-CN" },
  );
  return outputPath;
}

describe("交付合成 worker 的分层混音接线", () => {
  it("冻结的环境 / 配乐与 TTS 预混进成片：静音源占位片段、stem 作额外输入、.srt 外挂、工作目录清理", async () => {
    media.ffmpegArgs.length = 0;
    const seed = seedTimeline({ library: true, premix: true });

    const outputPath = await runTimeline(seed, "with-audio.mp4");

    const stemCalls = media.ffmpegArgs.filter((args) => (args.at(-1) ?? "").endsWith(".wav"));
    expect(stemCalls).toHaveLength(3);
    const composite =
      media.ffmpegArgs.find((args) => (args.at(-1) ?? "").endsWith(".tmp.mp4")) ?? [];
    const stemPaths = stemCalls.map((args) => args.at(-1) as string);
    for (const path of stemPaths) expect(composite).toContain(path);
    // 两个片段都用静音源占位：模型自带音轨不入片。
    expect(composite.filter((arg) => arg.startsWith("anullsrc="))).toHaveLength(2);
    expect(readFileSync(outputPath.replace(/\.mp4$/, ".srt"), "utf8")).toBe(
      "1\n00:00:00,300 --> 00:00:01,300\n你来了\n",
    );
    for (const path of stemPaths) expect(existsSync(path)).toBe(false);
  });

  it("没有任何音频层：不预混 stem，也不写字幕", async () => {
    media.ffmpegArgs.length = 0;
    const seed = seedTimeline({ library: false, premix: false });

    const outputPath = await runTimeline(seed, "no-audio.mp4");

    expect(media.ffmpegArgs).toHaveLength(1);
    // 没有 stem 也不放模型音轨：片段仍用静音源占位，只有两路视频输入加两路静音源。
    expect(media.ffmpegArgs[0]?.filter((arg) => arg === "-i")).toHaveLength(4);
    expect(existsSync(outputPath.replace(/\.mp4$/, ".srt"))).toBe(false);
    // 整段静音：不 loudnorm，输出候选快照带 episode_mix_silent 警示。
    expect(media.ffmpegArgs[0]?.join(" ")).not.toContain("loudnorm");
    const snapshots = seed.db
      .select({ ref: mediaCandidates.generationSnapshotRef })
      .from(mediaCandidates)
      .where(eq(mediaCandidates.targetKind, "delivery_timeline"))
      .all();
    expect(snapshots.map((row) => row.ref).join()).toContain("episode_mix_silent");
  });

  it("B-508-trim：条目 [1000, 4000) 按入出点裁剪，静音占位与 stem 零点用裁后时长 3 s", async () => {
    media.ffmpegArgs.length = 0;
    const seed = seedTimeline({ library: false, premix: false });
    const [first, second] = seed.items;
    if (!first || !second) throw new Error("fixture must provide two items");

    await runTimeline(seed, "trim.mp4", [{ ...first, inMs: 1000, outMs: 4000 }, second]);

    const composite = media.ffmpegArgs[0] ?? [];
    const filter = composite[composite.indexOf("-filter_complex") + 1] ?? "";
    expect(filter).toContain("trim=start=1.000:end=4.000");
    expect(composite).toContain("3.000");
  });

  it("裁剪出点超过轨成片时长：timeline_trim_out_of_range，合成前失败", async () => {
    media.ffmpegArgs.length = 0;
    const seed = seedTimeline({ library: false, premix: false });
    const [first, second] = seed.items;
    if (!first || !second) throw new Error("fixture must provide two items");

    await expect(
      runTimeline(seed, "range.mp4", [{ ...first, inMs: 0, outMs: 9000 }, second]),
    ).rejects.toThrow("timeline_trim_out_of_range");
    expect(media.ffmpegArgs).toHaveLength(0);
  });
});
