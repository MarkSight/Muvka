/**
 * 视频派发对冻结模型参数的透传（D-1205 / D-1208）。
 *
 * 制作页在 `tracks/generate` 把已校验的 `AppliedModelParameter[]` 写进任务 payload；worker 编译时
 * 把它冻结进快照（进入 canonicalHash）并原样放进 `VideoJobParams.modelParameters`，不重新解析规格。
 * 编译出无原生音轨而参数要求原生音轨时，任务在任何候选 / 计费 / 提交之前以
 * `model_parameter_condition_unmet` 失败且不重试。provider 传输被替身，不访问真实供应商。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
} from "@muvka/db";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import type { TaskRow } from "@muvka/tasks";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeModelRef } from "./llm";

const state = vi.hoisted(() => ({ vendorParams: [] as Array<Record<string, unknown>> }));

vi.mock("@muvka/providers", async () => {
  const actual = await vi.importActual<typeof import("@muvka/providers")>("@muvka/providers");
  return {
    ...actual,
    runVendorVideoJob: vi.fn(async (...args: unknown[]) => {
      state.vendorParams.push(args[3] as Record<string, unknown>);
      const options = args[4] as { onSubmitted?: (id: string) => void } | undefined;
      options?.onSubmitted?.(`vendor-job-${state.vendorParams.length}`);
      return "https://result.test/vendor.mp4";
    }),
  };
});

vi.mock("./outboundPolicy", () => {
  const fake = async (): Promise<Response> => new Response("not found", { status: 404 });
  return { providerPolicyFetch: fake, fetchWithOutboundPolicy: fake };
});

vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (db: Parameters<typeof actual.storeBytes>[0]) =>
      actual.storeBytes(db, Buffer.from("synthetic video bytes"), "videos", "video/mp4"),
    ),
  };
});

vi.mock("./ffmpeg", async () => {
  const actual = await vi.importActual<typeof import("./ffmpeg")>("./ffmpeg");
  const { copyFileSync } = await import("node:fs");
  return {
    ...actual,
    runFfmpeg: vi.fn(async (args: string[], options: Parameters<typeof actual.runFfmpeg>[1]) => {
      if (args.includes("-an")) {
        copyFileSync(args[args.indexOf("-i") + 1] as string, args[args.length - 1] as string);
        return undefined;
      }
      return actual.runFfmpeg(args, options);
    }),
  };
});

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
const tempRoot = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\tmp";
mkdirSync(tempRoot, { recursive: true });
const dataRoot = mkdtempSync(join(tempRoot, "worker-video-params-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;

beforeAll(() => {
  process.env.MUVKA_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) process.env.MUVKA_DATA_DIR = undefined;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  state.vendorParams = [];
});

const MODEL = encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02");
const PARAMETER = { key: "motionLevel", wireKey: "motion_level", value: "high" } as const;

function makeDb(resolution = "768P") {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Params",
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_hailuo",
      providerId: "hailuo-minimax",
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
      visualPrompt: "Hero searches the station",
      videoDesc: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: "Hero searches the station",
      durationSec: 6,
      model: MODEL,
      resolution,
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
  return db;
}

function task(payload: Record<string, unknown>): TaskRow {
  return {
    id: "task_video",
    projectId: "prj_1",
    type: "video_generation",
    state: "running",
    payload,
    relatedObject: { kind: "video_track", id: "track_1" },
    model: MODEL,
    description: "video",
    createdAt: 1,
  } as unknown as TaskRow;
}

function frozenSnapshot(db: ReturnType<typeof makeDb>) {
  const row = db.select().from(videoCandidates).all()[0];
  return JSON.parse(String(row?.generationSnapshotRef)) as {
    canonicalHash: string;
    parameters: { modelParameters?: unknown };
  };
}

describe("视频派发透传冻结的模型参数", () => {
  it("payload 里的冻结参数进入快照与 VideoJobParams，并改变 canonicalHash", async () => {
    const withParameters = makeDb();
    await runVideoGeneration(withParameters, task({ modelParameters: [PARAMETER] }));
    expect(state.vendorParams[0]?.modelParameters).toEqual([PARAMETER]);
    const frozen = frozenSnapshot(withParameters);
    expect(frozen.parameters.modelParameters).toEqual([PARAMETER]);

    const without = makeDb();
    await runVideoGeneration(without, task({}));
    expect(state.vendorParams[1]?.modelParameters).toBeUndefined();
    const plain = frozenSnapshot(without);
    expect("modelParameters" in plain.parameters).toBe(false);
    expect(plain.canonicalHash).not.toBe(frozen.canonicalHash);
  });

  it("payload 形状非法时在任何候选之前永久失败", async () => {
    const db = makeDb();
    await expect(
      runVideoGeneration(db, task({ modelParameters: [{ key: "x" }] })),
    ).rejects.toMatchObject({ retry: { retry: false } });
    expect(state.vendorParams).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
  });

  it("编译出无原生音轨而参数要求原生音轨时失败 model_parameter_condition_unmet 且不重试", async () => {
    const vidu = BUILTIN_PROVIDERS.find((def) => def.id === "vidu");
    const model = vidu?.models.find((item) => item.modelName === "viduq3-pro");
    if (!vidu || !model || model.kind !== "video") throw new Error("missing vidu builtin");
    const viduModel = encodeModelRef("vidu", "viduq3-pro");
    const db = makeDb("720p");
    db.insert(providerConfigs)
      .values({
        id: "pcf_vidu",
        providerId: "vidu",
        userId: "usr_1",
        enabled: true,
        inputValues: { apiKey: "fixture-key", baseUrl: "http://fake.provider.test" },
        enabledModels: [],
      })
      .run();
    const original = model.supportsAudio;
    (model as { supportsAudio: boolean }).supportsAudio = false;
    try {
      await expect(
        runVideoGeneration(db, {
          ...task({
            modelParameters: [{ key: "audioKind", wireKey: "audio_type", value: "sfx" }],
          }),
          model: viduModel,
        }),
      ).rejects.toMatchObject({
        message: expect.stringContaining("model_parameter_condition_unmet"),
        retry: { retry: false },
      });
    } finally {
      (model as { supportsAudio: boolean }).supportsAudio = original;
    }
    expect(state.vendorParams).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
  });
});
