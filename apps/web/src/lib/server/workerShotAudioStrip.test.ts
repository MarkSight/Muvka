/**
 * 按镜头音轨策略（`ShotAudioPlan`，D-307）去模型音轨在 `runVideoGeneration` 里的接入守卫（worker 级）。
 *
 * 为何只 mock ffmpeg：去音轨走真实的 `stripVideoAudioInPlace`（临时文件 + rename），
 * 只把底层 `runFfmpeg` 换成假实现，才能同时验证「调用次数/对象」与「失败时原文件不丢」。
 * 规格：
 *   1. 三种镜头音轨模式（有台词 / 只有音效 / 都没有）单镜头都对结果文件去一次，且发生在候选标成 succeeded 之前。
 *   2. 多镜头：每镜头结果不去音轨（拼接需要音轨），只对拼接输出去一次。
 *   3. 去音轨失败：候选不得成功、轨道失败，且原文件字节保持不变。
 * fixture：库行固定 id；媒体字节为 `synthetic video bytes`；Data Root 为临时目录。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  storyboards,
  users,
  videoCandidates,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeModelRef } from "./llm";

/** 假 ffmpeg 调用记录与「调用瞬间」的候选状态快照；每条用例前清空。 */
const ffmpegState = vi.hoisted(() => ({
  calls: [] as string[][],
  /** 返回 true 时本次调用抛错，用于模拟去音轨失败。 */
  failOn: (_args: string[]): boolean => false,
  /** 每次调用时读当前库里候选状态，证明去音轨发生在标记成功之前。 */
  snapshot: (): string[] => [],
  snapshots: [] as string[][],
  onRun: (_args: string[], _options?: { signal?: AbortSignal }): void => {},
}));

vi.mock("./ffmpeg", async () => {
  const actual = await vi.importActual<typeof import("./ffmpeg")>("./ffmpeg");
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[], options?: { signal?: AbortSignal }) => {
      ffmpegState.calls.push(args);
      ffmpegState.snapshots.push(ffmpegState.snapshot());
      if (ffmpegState.failOn(args)) throw new Error("ffmpeg_strip_failed");
      const output = args[args.length - 1] ?? "";
      if (output.endsWith(".mp4") || output.endsWith(".mute")) {
        writeFileSync(output, "ffmpeg output bytes");
      }
      ffmpegState.onRun(args, options);
    }),
  };
});

vi.mock("./outboundPolicy", () => {
  const fake = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    if (method === "POST" && String(url).endsWith("/v1/videos/generations")) {
      return Response.json({ id: "video-job-1" });
    }
    if (method === "GET" && String(url).includes("/tasks/")) {
      return Response.json({ status: "succeeded", url: "https://result.test/video.mp4" });
    }
    return new Response("not found", { status: 404 });
  };
  return {
    providerPolicyFetch: (url: string, init?: RequestInit) => fake(String(url), init),
    fetchWithOutboundPolicy: (url: string, init?: RequestInit) => fake(String(url), init),
  };
});

/** 落盘换成写死字节（远端结果 URL 是假的）；仍走真实 `storeBytes`。 */
vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (db: Parameters<typeof actual.storeBytes>[0]) =>
      actual.storeBytes(db, Buffer.from("synthetic video bytes"), "videos", "video/mp4"),
    ),
  };
});

// 故意写在 mock 声明之后：worker 依赖上面替换掉的 ffmpeg、出站与存储入口。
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
const dataRoot = mkdtempSync(join(tmpdir(), "worker-video-mute-"));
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
  ffmpegState.calls = [];
  ffmpegState.snapshots = [];
  ffmpegState.failOn = () => false;
  ffmpegState.snapshot = () => [];
  ffmpegState.onRun = () => {};
});

const MODEL = encodeModelRef("generic-video", "seedance-2-0");
const SINGLE_PROMPT = "Hero searches the station";
const MULTI_PROMPT =
  "PER_SHOT_PROMPT_V1\n[SHOT 1 duration=5]\nfirst\n[/SHOT 1]\n[SHOT 2 duration=5]\nsecond\n[/SHOT 2]";

/** 三种镜头音轨模式的分镜 `video_desc`：有台词 / 只有音效 / 都没有。 */
const DESC_TTS_DRIVEN = {
  dialogue: [
    { characterAssetId: null, speaker: "Hero", line: "Search the station", kind: "dialogue" },
  ],
};
const DESC_AMBIENT_ONLY = { soundEffects: [{ text: "distant train horn", category: "other" }] };
const DESC_SILENT = {};

/** 内存库 + 真实迁移 + 一条无主体引用的 6 秒轨道，provider 配置启用。 */
function makeDb(
  prompt: string,
  videoDesc: Record<string, unknown> = DESC_TTS_DRIVEN,
  options: { trackResolution?: string | null; imageQuality?: string } = {},
) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Mute",
      videoRatio: "16:9",
      imageQuality: options.imageQuality ?? "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_generic-video",
      providerId: "generic-video",
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "fixture-key", baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: SINGLE_PROMPT,
      videoDesc,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt,
      durationSec: 6,
      model: MODEL,
      resolution: options.trackResolution === undefined ? "720p" : options.trackResolution,
      aspectRatio: "16:9",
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
  // 调用瞬间读库里全部候选状态；多镜头时顺序即创建顺序。
  ffmpegState.snapshot = () =>
    db
      .select({ state: videoCandidates.state })
      .from(videoCandidates)
      .all()
      .map((row) => row.state);
  return db;
}

function task(): TaskRow {
  return {
    id: "task_video",
    projectId: "prj_1",
    type: "video_generation",
    state: "running",
    payload: {},
    relatedObject: { kind: "video_track", id: "track_1" },
    model: MODEL,
    description: "video",
    createdAt: 1,
  } as unknown as TaskRow;
}

/** 去音轨调用的特征是 `-an`（拼接与抽帧都不带）。 */
const isStrip = (args: string[]) => args.includes("-an");

describe("video worker per-shot audio strip", () => {
  it.each([
    ["有台词（tts_driven）", DESC_TTS_DRIVEN],
    ["只有音效（ambient_only）", DESC_AMBIENT_ONLY],
    ["都没有（silent）", DESC_SILENT],
  ])("%s 单镜头对结果文件去一次音轨，且发生在候选标成功之前", async (_label, desc) => {
    const db = makeDb(SINGLE_PROMPT, desc);

    await runVideoGeneration(db, task());

    const strips = ffmpegState.calls
      .map((args, index) => ({ args, index }))
      .filter(({ args }) => isStrip(args));
    expect(strips).toHaveLength(1);
    const stripIndex = strips[0]?.index ?? -1;
    // 去音轨的瞬间，候选还没成功；结束后才是 succeeded。
    expect(ffmpegState.snapshots[stripIndex]).not.toContain("succeeded");
    expect(db.select().from(videoCandidates).get()?.state).toBe("succeeded");
    // 输入是已落盘的结果文件（存储目录内），不是远端 URL。
    const input = strips[0]?.args[strips[0].args.indexOf("-i") + 1] ?? "";
    expect(input.startsWith(dataRoot)).toBe(true);
    expect(readFileSync(input, "utf8")).toBe("ffmpeg output bytes");
  });

  it("多镜头只对拼接输出去一次，每镜头结果不去音轨", async () => {
    const db = makeDb(MULTI_PROMPT);

    await runVideoGeneration(db, task());

    const strips = ffmpegState.calls.filter(isStrip);
    expect(strips).toHaveLength(1);
    const composite = ffmpegState.calls.find((args) => !isStrip(args) && args.includes("-i"));
    // 去音轨的输入就是拼接输出（拼接命令的最后一个参数）。
    expect(composite).toBeDefined();
    const compositeOutput = composite?.[composite.length - 1];
    expect(strips[0]?.[strips[0].indexOf("-i") + 1]).toBe(compositeOutput);
    // 拼接先于去音轨：拼接用的是仍带音轨的各镜头文件。
    expect(ffmpegState.calls.indexOf(composite as string[])).toBeLessThan(
      ffmpegState.calls.indexOf(strips[0] as string[]),
    );
    const states = db
      .select({ state: videoCandidates.state })
      .from(videoCandidates)
      .all()
      .map((row) => row.state);
    expect(states).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("去音轨失败：候选不成功、轨道失败、原文件字节不变", async () => {
    const db = makeDb(SINGLE_PROMPT);
    ffmpegState.failOn = isStrip;

    await expect(runVideoGeneration(db, task())).rejects.toThrow("ffmpeg_strip_failed");

    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate.state).not.toBe("succeeded");
    // D-215：失败的是本地后处理，不是远端阶段，候选落 failed 而不是 remote_pending，
    // 否则恢复路径会再入库一条未去音轨的视频。原因带码，且不被包成 AsyncJobPendingError。
    expect(candidate.state).toBe("failed");
    expect(candidate.errorReason).toContain("video_audio_strip_failed");
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()?.state).toBe(
      "failed",
    );
    // 原文件仍是 provider 结果的原始字节，同目录的临时 .mute 文件已清掉。
    const stripArgs = ffmpegState.calls.find(isStrip) ?? [];
    const original = stripArgs[stripArgs.indexOf("-i") + 1] ?? "";
    expect(readFileSync(original, "utf8")).toBe("synthetic video bytes");
    expect(existsSync(original.replace(/\.mp4$/, ".mute.mp4"))).toBe(false);
  });

  it("多镜头拼接后去音轨失败：拼接候选 failed 且带码，各镜头候选保持 succeeded", async () => {
    const db = makeDb(MULTI_PROMPT);
    ffmpegState.failOn = isStrip;

    await expect(runVideoGeneration(db, task())).rejects.toThrow("ffmpeg_strip_failed");

    const rows = db.select().from(videoCandidates).all();
    expect(rows.map((row) => row.state)).toEqual(["succeeded", "succeeded", "failed"]);
    expect(rows[2]?.errorReason).toContain("video_audio_strip_failed");
  });
});

describe("video worker composite cancellation", () => {
  // 回归记录：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
  it("regression: 多镜头合成取消传递信号清理半成品且保留成功镜头（2026-10-16）", async () => {
    const db = makeDb(MULTI_PROMPT);
    const controller = new AbortController();
    let compositePath = "";
    let forwardedSignal: AbortSignal | undefined;
    ffmpegState.onRun = (args, options) => {
      if (isStrip(args)) return;
      compositePath = args.at(-1) as string;
      forwardedSignal = options?.signal;
      controller.abort();
      throw new Error("cancelled");
    };

    await expect(runVideoGeneration(db, task(), controller.signal)).rejects.toThrow("cancelled");

    expect(forwardedSignal).toBe(controller.signal);
    expect(compositePath).not.toBe("");
    expect(existsSync(compositePath)).toBe(false);
    expect(
      db
        .select()
        .from(videoCandidates)
        .all()
        .filter((row) => row.state === "succeeded"),
    ).toHaveLength(2);
  });
});

describe("video worker default resolution (D-317)", () => {
  const submittedResolution = (db: ReturnType<typeof makeDb>) => {
    const ref = db.select().from(videoCandidates).get()?.generationSnapshotRef ?? "{}";
    return (JSON.parse(ref) as { parameters?: { resolution?: string } }).parameters?.resolution;
  };

  it("轨未显式选档时按项目画质映射，而不是取 profile 首档", async () => {
    const db = makeDb(SINGLE_PROMPT, DESC_TTS_DRIVEN, {
      trackResolution: null,
      imageQuality: "1080p",
    });

    await runVideoGeneration(db, task());

    expect(submittedResolution(db)).toBe("1080p");
  });

  it("轨显式选档时保持显式值", async () => {
    const db = makeDb(SINGLE_PROMPT, DESC_TTS_DRIVEN, {
      trackResolution: "720p",
      imageQuality: "1080p",
    });

    await runVideoGeneration(db, task());

    expect(submittedResolution(db)).toBe("720p");
  });
});
