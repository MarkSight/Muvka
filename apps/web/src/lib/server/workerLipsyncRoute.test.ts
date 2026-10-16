/**
 * H3 对白镜头走口型图的路由守卫（D-305，worker 级）。
 *
 * 规格：
 *   1. 有画内说话人且已有本镜台词预混的镜头：模型从 studio i2v 切到 studio lipsync，意图带 `audio_follow` = 预混；
 *      镜头时长按台词实测对齐（取不小于台词需时的 H3 帧网格值再向上取整到整秒），而不是沿用分镜原时长。
 *   2. 无论走哪条路线，模型输出音轨都去掉（人声只用 TTS stem）。
 *   3. 无对白、只有画外音 / 内心独白、还没有预混：走原模型（i2v），不送音频。
 *   4. 台词需时超过帧网格上限：在任何候选 / 计费 / 提交之前以 `dialogue_overflow` 失败，不截断台词。
 *   5. 非 H3 studio 模型（例如 Seedance）不改路线，仍去模型音轨。
 * 替身：ComfyUI 提交入口与 ffmpeg 去音轨（视频字节是假的）；库、迁移、计费、候选写入都是真实的。
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  comfyApiFiles,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  storyboards,
  toDataRef,
  users,
  videoCandidates,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@markartland/providers";
import type { TaskRow } from "@markartland/tasks";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeModelRef } from "./llm";

const capture = vi.hoisted(() => ({
  comfy: [] as { workflow: string; intent: Record<string, unknown> }[],
  ffmpeg: [] as string[][],
}));

vi.mock("./ffmpeg", async () => {
  const actual = await vi.importActual<typeof import("./ffmpeg")>("./ffmpeg");
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[]) => {
      capture.ffmpeg.push(args);
      if (args.includes("-an")) {
        copyFileSync(args[args.indexOf("-i") + 1] as string, args[args.length - 1] as string);
      }
    }),
  };
});

vi.mock("./comfyClient", () => ({
  runComfyJob: vi.fn(async (...args: unknown[]) => {
    capture.comfy.push({ workflow: String(args[1]), intent: args[2] as Record<string, unknown> });
    (args[4] as ((id: string) => void) | undefined)?.("comfy-job-1");
    return "https://result.test/comfy.mp4";
  }),
  pollComfyJobResult: vi.fn(),
}));

vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (db: Parameters<typeof actual.storeBytes>[0]) =>
      actual.storeBytes(db, Buffer.from("synthetic video bytes"), "videos", "video/mp4"),
    ),
  };
});

import { recordMediaCandidate } from "./mediaCandidates";
import { encodeTtsLineFingerprint } from "./shotDialogueTimeline";
import { runVideoGeneration } from "./workers";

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
const dataRoot = mkdtempSync(join(tmpdir(), "worker-lipsync-route-"));
const previousDataRoot = process.env.MARKARTLAND_DATA_DIR;
beforeAll(() => {
  process.env.MARKARTLAND_DATA_DIR = dataRoot;
});
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});
beforeEach(() => {
  capture.comfy = [];
  capture.ffmpeg = [];
});

const I2V_REF = encodeModelRef("comfyui", "comfyui-minimax-h3-studio-i2v:cwf_studio_i2v");
const LIPSYNC_WORKFLOW_ID = COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoLipsync;
const PROMPT = "The woman looks up and speaks to the man across the table.";

const dialogueLine = (text: string, kind = "dialogue") => ({
  characterAssetId: "hero",
  speaker: "Hero",
  line: text,
  kind,
});

interface SeedOptions {
  dialogue?: unknown[];
  soundEffects?: { text: string; category: string }[];
  /** 台词实测时长（毫秒），每句一项；缺省不登记逐句时间轴。 */
  lineMs?: number[];
  withPremix?: boolean;
  model?: string;
}

/** 内存库 + 一条单分镜轨；预混文件与逐句时间轴按需登记。 */
function seed(options: SeedOptions = {}) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "P",
      videoRatio: "9:16",
      imageQuality: "720p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_comfyui",
      providerId: "comfyui",
      userId: "usr_1",
      enabled: true,
      inputValues: { baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  db.insert(comfyApiFiles)
    .values([
      { id: "cwf_studio_i2v", name: "i2v", kind: "video", json: '{"wf":"i2v"}', createdAt: 1 },
      {
        id: LIPSYNC_WORKFLOW_ID,
        name: "lipsync",
        kind: "video",
        json: '{"wf":"lipsync"}',
        createdAt: 1,
      },
    ])
    .run();
  let audioPath: string | null = null;
  if (options.withPremix) {
    mkdirSync(join(dataRoot, "audio"), { recursive: true });
    const absolute = join(dataRoot, "audio", "premix.wav");
    writeFileSync(absolute, "premix");
    audioPath = toDataRef(absolute);
  }
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: PROMPT,
      videoDesc: { dialogue: options.dialogue ?? [], soundEffects: options.soundEffects ?? [] },
      audioPath,
      audioState: audioPath ? "succeeded" : "idle",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (options.lineMs) {
    let cursor = 300;
    for (const [index, ms] of options.lineMs.entries()) {
      recordMediaCandidate(db, {
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "shot_1",
        mediaKind: "audio",
        filePath: audioPath,
        state: "succeeded",
        inputFingerprint: encodeTtsLineFingerprint({
          taskId: "task_tts",
          lineId: `l${index + 1}`,
          speaker: "Hero",
          text: "line",
          voiceProfileId: "vp",
          anchorSha256: "sha",
          anchorTranscript: "anchor",
          model: "m",
          startMs: cursor,
          endMs: cursor + ms,
        }),
      });
      cursor += ms + 250;
    }
  }
  if (audioPath)
    recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "shot_1",
      mediaKind: "audio",
      filePath: audioPath,
      state: "succeeded",
      inputFingerprint: "tts-premix:task_tts",
      select: true,
    });
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: PROMPT,
      durationSec: 6,
      model: options.model ?? I2V_REF,
      resolution: "768P",
      aspectRatio: "9:16",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: "membership_1",
      projectId: "prj_1",
      videoTrackId: "track_1",
      storyboardId: "shot_1",
      order: 0,
    })
    .run();
  return db;
}

function task(model = I2V_REF): TaskRow {
  return {
    id: "task_video",
    projectId: "prj_1",
    type: "video_generation",
    state: "running",
    payload: {},
    relatedObject: { kind: "video_track", id: "track_1" },
    model,
    description: "video",
    createdAt: 1,
  } as unknown as TaskRow;
}

const materialRoles = () =>
  ((capture.comfy[0]?.intent.material as { role: string }[] | undefined) ?? []).map((m) => m.role);

describe("H3 对白镜头走口型图（D-305）", () => {
  it("有画内说话人且已有预混：切到 lipsync 工作流并送入预混音轨，时长按台词对齐", async () => {
    const db = seed({
      dialogue: [dialogueLine("第一句"), dialogueLine("第二句")],
      lineMs: [3000, 3000],
      withPremix: true,
    });

    await runVideoGeneration(db, task());

    expect(capture.comfy).toHaveLength(1);
    expect(capture.comfy[0]?.workflow).toBe('{"wf":"lipsync"}');
    expect(materialRoles()).toContain("audio_follow");
    // 需时 300 + 3000 + 400 + 3000 + 400 = 7.1 s → 175 帧 ≈ 7.29 s → 整秒 8 s；分镜原时长是 6 s。
    expect(capture.comfy[0]?.intent.durationSec).toBe(8);
    const candidate = db.select().from(videoCandidates).get();
    expect(candidate?.remoteModel).toContain("comfyui-minimax-h3-studio-lipsync");
    expect(candidate?.durationSec).toBe(8);
    // 模型输出音轨一律去掉。
    expect(capture.ffmpeg.filter((args) => args.includes("-an"))).toHaveLength(1);
  });

  it.each([
    ["无对白", { dialogue: [] as unknown[], withPremix: false }],
    [
      "只有画外音",
      {
        dialogue: [dialogueLine("独白", "inner_monologue")],
        lineMs: [2000],
        withPremix: true,
      },
    ],
    ["有对白但还没有预混", { dialogue: [dialogueLine("你好")], withPremix: false }],
  ])("%s：仍走原 i2v 工作流，不送音频，仍去模型音轨", async (_label, options) => {
    const db = seed(options);

    await runVideoGeneration(db, task());

    expect(capture.comfy[0]?.workflow).toBe('{"wf":"i2v"}');
    expect(materialRoles()).not.toContain("audio_follow");
    expect(capture.comfy[0]?.intent.durationSec).toBe(6);
    expect(capture.ffmpeg.filter((args) => args.includes("-an"))).toHaveLength(1);
  });

  it("台词需时超过帧网格上限：提交之前以 dialogue_overflow 失败，不留候选", async () => {
    const db = seed({
      dialogue: [dialogueLine("很长很长")],
      lineMs: [16000],
      withPremix: true,
    });

    await expect(runVideoGeneration(db, task())).rejects.toThrow("dialogue_overflow");

    expect(capture.comfy).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
  });
});
