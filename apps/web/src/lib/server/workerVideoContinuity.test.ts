/**
 * 视频生成的连续性载体与生成后视觉门禁的回归守卫。
 *
 * 为何用假 provider 捕获载荷：连续性契约体现在「发给 provider 的载荷」上——哪些引用进入
 * `images`/`referenceImages`、首尾帧有没有被填、快照与指纹是否自洽。真实 provider 不可控，
 * 所以只 mock 出站与 provider 调用，把每次请求体收进 `capture` 逐字段断言。
 * 守护的契约（设计 `docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md`）：
 *   1. D-009 载体准入：引用模式与首尾帧模式互斥，两种载体不得混用；关键帧必须先过 storyboard
 *      质量门且快照 subjectIds 覆盖全部必需主体，才能占帧位；容量装不下必需引用时返回
 *      `reference_capacity_insufficient`，且不建候选、不扣费、不提交远端。
 *   2. D-012/D-013 冻结快照：提交前冻结 snapshot，候选的 `generationSnapshotRef` 必须与该轨
 *      一致，`inputFingerprint` 是 64 位十六进制。
 *   3. D-014 生成后视觉门禁：视频抽首/中/尾三帧比对；门禁 fail 时候选仍是 succeeded，但不自动
 *      选中，轨道保持未选。
 * fixture 说明：库行统一用固定 id 和时间戳 `1`，媒体字节用 `synthetic video bytes`；
 * 抽帧时间戳 `[0, 3000, 5950]` 对 6 秒素材取首/中/尾，末帧留 50 ms 余量避免越界；
 * Data Root 指向 `mkdtempSync` 的临时目录，`afterAll` 恢复原环境变量与清理。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assets,
  comfyApiFiles,
  createDb,
  deliveryGateRuns,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  providerConfigs,
  resolveDataPath,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import type { TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContinuityFrameObservation,
  ContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import { encodeModelRef } from "./llm";
import {
  CONTINUITY_SELECTION_POLICY_VERSION,
  mediaCandidateBodyHash,
  mediaCandidateEvidenceFingerprint,
  readMediaCandidateSnapshotHash,
} from "./mediaCandidates";

/**
 * 三个捕获数组在模块加载前就建好（`vi.hoisted`），让 `vi.mock` 的工厂函数能直接引用；
 * 每个用例前清空，避免上一条用例的请求体串进来。
 */
const capture = vi.hoisted(() => ({
  generic: [] as Array<Record<string, unknown>>,
  vendor: [] as Array<Record<string, unknown>>,
  comfy: [] as Array<Record<string, unknown>>,
}));

/** 按 URL 分流假响应：提交返回 job id，轮询返回成功与结果 URL；其余 404。 */
async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  if (method === "POST" && url.endsWith("/v1/videos/generations")) {
    capture.generic.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ id: `video-job-${capture.generic.length}` });
  }
  if (method === "GET" && url.includes("/tasks/")) {
    return Response.json({ status: "succeeded", url: "https://result.test/video.mp4" });
  }
  return new Response("not found", { status: 404 });
}

/** 出站策略整体替换成假响应，避免测试真的发网络请求。 */
/**
 * 入库时按镜头音轨策略去模型音轨（D-307）会调 ffmpeg；这里的视频字节是假的，所以只替身「去音轨」这一种调用
 *（把输入原样复制成输出），其余 ffmpeg 调用仍走真实实现，让拼接失败等既有断言保持原样。
 */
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

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => fakeFetch(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit & { purpose?: string }) =>
    fakeFetch(String(url), init),
}));

/**
 * 只换掉 `runVendorVideoJob`，保留包内其他真实实现（模型/能力表仍按真实数据解析）；
 * 第 4 个参数是载荷、第 5 个参数带 `onSubmitted` 回调，按真实签名取用。
 */
vi.mock("@muvka/providers", async () => {
  const actual = await vi.importActual<typeof import("@muvka/providers")>("@muvka/providers");
  return {
    ...actual,
    runVendorVideoJob: vi.fn(async (...args: unknown[]) => {
      capture.vendor.push(args[3] as Record<string, unknown>);
      const options = args[4] as { onSubmitted?: (id: string) => void } | undefined;
      options?.onSubmitted?.("vendor-job-1");
      return "https://result.test/vendor.mp4";
    }),
  };
});

/** Comfy 侧同样只换提交入口：第 3 个参数是载荷，第 5 个参数是 job id 回传回调。 */
vi.mock("./comfyClient", () => ({
  runComfyJob: vi.fn(async (...args: unknown[]) => {
    capture.comfy.push(args[2] as Record<string, unknown>);
    const submitted = args[4] as ((id: string) => void) | undefined;
    submitted?.("comfy-job-1");
    return "https://result.test/comfy.mp4";
  }),
  pollComfyJobResult: vi.fn(),
}));

/**
 * 落盘换成写死字节：远端结果 URL 是假的，真实的 `storeRemoteAsset` 会去下载。
 * 仍然走真实的 `storeBytes`，这样 Data Root 与媒体版本表的写入路径不受影响。
 */
vi.mock("./storage", async () => {
  const actual = await vi.importActual<typeof import("./storage")>("./storage");
  return {
    ...actual,
    storeRemoteAsset: vi.fn(async (db: Parameters<typeof actual.storeBytes>[0]) =>
      actual.storeBytes(db, Buffer.from("synthetic video bytes"), "videos", "video/mp4"),
    ),
  };
});

// 故意写在 mock 声明之后：worker 依赖上面替换掉的出站、provider 与存储入口。
import { AsyncJobPendingError } from "@muvka/providers";
import { pollComfyJobResult, runComfyJob } from "./comfyClient";
import { ComfySubmissionError } from "./comfySubmissionError";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount, balance, saveCommerceConfig } from "./commerce";
import {
  createVideoGenerationCandidate,
  markVideoRemoteSubmissionStarted,
} from "./videoRemoteRecovery";
import { runVideoGeneration } from "./workers";

// 用仓库自己的 drizzle 迁移目录建内存库，保证测试读的是真实表结构。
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
/** 临时 Data Root；原值先存下来，`afterAll` 里恢复，避免影响同进程的其他测试。 */
const dataRoot = mkdtempSync(join(tmpdir(), "worker-video-continuity-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;

beforeAll(() => {
  process.env.MUVKA_DATA_DIR = dataRoot;
});

/** 环境变量恢复成原样（原本没有就删掉）并删掉临时目录。 */
afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

/** 每条用例前清空捕获，避免上一条用例的请求体被重复断言。 */
beforeEach(() => {
  capture.generic = [];
  capture.vendor = [];
  capture.comfy = [];
});

/**
 * 内存库 + 真实迁移 + 一个启用状态的 provider 配置。
 * `providerId` 必须与 `encodeModelRef` 的第一个参数一致，模型解析才命中这条配置。
 */
function makeDb(providerId: string) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Continuity",
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: `pcf_${providerId}`,
      providerId,
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "fixture-key", baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  return db;
}

/**
 * 铺一条 6 秒轨道并挂上引用闭包。
 *
 * 资产固定按 scene、character、prop、prop、prop 的顺序定义，`assetCount` 取前 N 个
 * （默认 3，即 scene + identity + prop 各一）；每个资产都配一条同 URL 的媒体版本行，
 * 快照里的 contentHash 就是它的 sha256。分镜与轨道通过 join 行关联。
 * 分辨率按模型名分档：MiniMax 系用 768P，其余 720p——provider 能力表按档位校验。
 */
function addContinuityTrack(
  db: ReturnType<typeof makeDb>,
  input: { model: string; prompt?: string; assetCount?: number },
) {
  const definitions = [
    ["scene", "station"],
    ["character", "hero"],
    ["prop", "key"],
    ["prop", "map"],
    ["prop", "lamp"],
  ] as const;
  const chosen = definitions.slice(0, input.assetCount ?? 3);
  if (chosen.length > 0) {
    db.insert(assets)
      .values(
        chosen.map(([type, id]) => ({
          id,
          projectId: "prj_1",
          type,
          name: id,
          generatedImagePath: `https://assets.test/${id}.png`,
          sheetConfirmedImagePath: `https://assets.test/${id}.png`,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    db.insert(mediaAssetVersions)
      .values(
        chosen.map(([, id]) => ({
          id: `media_${id}`,
          ownerUserId: "usr_1",
          dataRef: `https://assets.test/${id}.png`,
          sha256: `sha256_${id}`,
          byteLength: 100,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })),
      )
      .run();
  }
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: "Hero searches the station",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (chosen.length > 0) {
    db.insert(storyboardAssets)
      .values(
        chosen.map(([, assetId], order) => ({
          id: `join_${assetId}`,
          projectId: "prj_1",
          storyboardId: "shot_1",
          assetId,
          assetKind: "asset",
          order,
        })),
      )
      .run();
  }
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: input.prompt ?? "Hero searches the station for the key",
      durationSec: 6,
      model: input.model,
      resolution:
        input.model.includes("MiniMax-") || input.model.includes("minimax-h3") ? "768P" : "720p",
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
}

/**
 * 把一个分镜做成「合格关键帧」载体。
 *
 * `first_frame` 是完整证据链：分镜图 + 媒体版本行 + 已选中的图片候选 + `pass` 的
 * delivery gate run，三者缺一就过不了 D-009 的准入；`last_frame` 表示沿用上一镜的成片，
 * 只建引用行，不带候选与门禁记录。
 */
function addQualifiedFrame(
  db: ReturnType<typeof makeDb>,
  input: {
    storyboardId: string;
    role: "first_frame" | "last_frame";
    order: number;
    /** 关键帧的门禁证据形态；缺省 `pass`。`stale_manual` 是指纹对不上当前字节的人工批准。 */
    gate?: "pass" | "manual_approve" | "manual_reject" | "stale_manual";
  },
) {
  const path = `https://assets.test/${input.storyboardId}.png`;
  if (input.storyboardId === "shot_1") {
    db.update(storyboards).set({ imagePath: path }).where(eq(storyboards.id, "shot_1")).run();
  } else {
    db.insert(storyboards)
      .values({
        id: input.storyboardId,
        projectId: "prj_1",
        order: input.order,
        imagePath: path,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  db.insert(mediaAssetVersions)
    .values({
      id: `media_${input.storyboardId}`,
      ownerUserId: "usr_1",
      dataRef: path,
      sha256: `sha256_${input.storyboardId}`,
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(videoTrackReferences)
    .values({
      id: `ref_${input.role}`,
      projectId: "prj_1",
      videoTrackId: "track_1",
      sourceKind: "storyboard_image",
      sourceId: input.storyboardId,
      role: input.role,
      order: input.order,
    })
    .run();
  if (input.role === "first_frame") {
    // 候选是受连续性门管理的真实文件候选：门证据绑定字节哈希 + 冻结快照，
    // 否则选中 owner 只会把它当作无法验证的旧候选。
    const filePath = `storage/images/${input.storyboardId}.png`;
    const fullPath = resolveDataPath(filePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, `keyframe bytes ${input.storyboardId}`);
    const generationSnapshotRef = JSON.stringify({
      snapshotId: `snap_${input.storyboardId}`,
      canonicalHash: `canonical_${input.storyboardId}`,
    });
    const inputFingerprint = `fingerprint_${input.storyboardId}`;
    db.insert(mediaCandidates)
      .values({
        id: "media_candidate_first",
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: input.storyboardId,
        mediaKind: "image",
        filePath,
        state: "succeeded",
        selected: true,
        generationSnapshotRef,
        inputFingerprint,
        createdAt: 1,
        selectedAt: 1,
      })
      .run();
    const bodyHash = mediaCandidateBodyHash({ filePath });
    const snapshotHash = readMediaCandidateSnapshotHash({
      generationSnapshotRef,
      inputFingerprint,
    }).snapshotHash;
    if (!bodyHash || !snapshotHash) throw new Error("fixture candidate identity missing");
    const gate = input.gate ?? "pass";
    const manualDecision =
      gate === "pass"
        ? null
        : {
            decision: gate === "manual_reject" ? "reject" : "approve",
            reviewerId: "usr_1",
            reason: "reviewed by eye",
            decidedAt: 1,
          };
    db.insert(deliveryGateRuns)
      .values({
        id: "gate_first",
        projectId: "prj_1",
        candidateKind: "media_candidate",
        candidateId: "media_candidate_first",
        policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
        sourceFingerprint:
          gate === "stale_manual"
            ? "fingerprint-of-replaced-bytes"
            : mediaCandidateEvidenceFingerprint({ bodyHash, snapshotHash }),
        status: gate === "pass" ? "pass" : gate === "manual_reject" ? "fail" : "manual",
        manualDecision,
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
      })
      .run();
  }
}

/** 一条 running 的 `video_generation` 任务，指向 `track_1`；provider 靠 `model` 里的引用解析。 */
function task(model: string): TaskRow {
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

/** 从 Comfy 载荷的 `material` 数组里取 `value` 字符串，按顺序比较引用 URL。 */
function materialValues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const body = item as Record<string, unknown>;
    return typeof body.value === "string" ? [body.value] : [];
  });
}

describe("video worker continuity manifest", () => {
  // 回归：docs/fixlog/2026-10-20-video-approved-keyframe.md。
  it.each([
    ["comfyui", "comfyui-minimax-h3-studio-t2v:wf_1"],
    ["generic-video", "seedance-2-0"],
  ])(
    "regression: %s 不支持首帧时提示换图生模型而非缺批准（2026-10-20）",
    async (providerId, modelName) => {
      const model = encodeModelRef(providerId, modelName);
      const db = makeDb(providerId);
      if (providerId === "comfyui") {
        db.insert(comfyApiFiles)
          .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
          .run();
      }
      addContinuityTrack(db, { model });
      addQualifiedFrame(db, {
        storyboardId: "shot_1",
        role: "first_frame",
        order: 0,
        gate: "manual_approve",
      });
      await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
        "video_first_frame_unsupported",
      );
      expect(capture.comfy).toHaveLength(0);
      expect(capture.generic).toHaveLength(0);
      expect(db.select().from(videoCandidates).all()).toHaveLength(0);
      expect(db.select().from(deliveryGateRuns).get()?.status).toBe("manual");
      expect(db.select().from(mediaCandidates).get()?.selected).toBe(true);
    },
  );

  it("regression: 文生档未批准时也优先提示模型不支持首帧（2026-10-20）", async () => {
    const model = encodeModelRef("comfyui", "comfyui-minimax-h3-studio-t2v:wf_1");
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, {
      storyboardId: "shot_1",
      role: "first_frame",
      order: 0,
      gate: "manual_reject",
    });
    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
      "video_first_frame_unsupported",
    );
    expect(capture.comfy).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
  });

  it("regression: 同一人工批准关键帧切到图生档仍能派发（2026-10-20）", async () => {
    const model = encodeModelRef("comfyui", "comfyui-minimax-h3-studio-i2v:wf_1");
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, {
      storyboardId: "shot_1",
      role: "first_frame",
      order: 0,
      gate: "manual_approve",
    });
    await runVideoGeneration(db, task(model));
    expect(capture.comfy).toHaveLength(1);
    expect(capture.comfy[0]?.material).toEqual([
      { role: "first_frame", value: "https://assets.test/shot_1.png" },
    ]);
  });

  it("freezes and dispatches the same ordered refs without selecting the unassessed result", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, { model });

    await runVideoGeneration(db, task(model));

    expect(capture.generic).toHaveLength(1);
    // 分镜必需视觉参考限 2 个（场景 + 主角色），道具只作文字提及。
    expect(capture.generic[0]?.images).toEqual([
      "https://assets.test/station.png",
      "https://assets.test/hero.png",
    ]);
    const candidate = db.select().from(videoCandidates).get()!;
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()!;
    expect(candidate.generationSnapshotRef).toBe(track.generationSnapshotRef);
    expect(candidate.inputFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(candidate.generationSnapshotRef ?? "{}")).toMatchObject({
      mode: "reference",
      references: [
        { semanticRole: "scene", contentHash: "sha256_station" },
        { semanticRole: "identity", contentHash: "sha256_hero" },
      ],
    });
    expect(track.selectedCandidateId).toBeNull();
  });

  it("keeps the scene/identity required closure on every multi-shot request", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, {
      model,
      prompt:
        "PER_SHOT_PROMPT_V1\n[SHOT 1 duration=5]\nfirst\n[/SHOT 1]\n[SHOT 2 duration=5]\nsecond\n[/SHOT 2]",
    });

    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(/ffmpeg|Invalid data/i);

    expect(capture.generic).toHaveLength(2);
    expect(capture.generic.map((body) => body.images)).toEqual([
      ["https://assets.test/station.png", "https://assets.test/hero.png"],
      ["https://assets.test/station.png", "https://assets.test/hero.png"],
    ]);
  });

  it("uses the compiled mapper for vendor and the same selected set for ComfyUI", async () => {
    const vendorModel = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const vendorDb = makeDb("hailuo-minimax");
    addContinuityTrack(vendorDb, { model: vendorModel });
    await runVideoGeneration(vendorDb, task(vendorModel));
    expect(capture.vendor[0]).toMatchObject({
      mode: "reference",
      referenceImages: [
        { url: "https://assets.test/station.png", role: "scene" },
        { url: "https://assets.test/hero.png", role: "identity" },
      ],
    });
    // 引用计划绝不占帧位：H3 上这两种载体互斥（D-009/D-018）。
    expect(capture.vendor[0]?.firstFrame).toBeUndefined();
    expect(capture.vendor[0]?.lastFrame).toBeUndefined();

    const comfyModel = encodeModelRef("comfyui", "comfyui-minimax-h3-configa-ref2va:wf_1");
    const comfyDb = makeDb("comfyui");
    comfyDb
      .insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(comfyDb, { model: comfyModel });
    await runVideoGeneration(comfyDb, task(comfyModel));
    expect(materialValues(capture.comfy[0]?.material)).toEqual([
      "https://assets.test/station.png",
      "https://assets.test/hero.png",
    ]);
  });

  it("uses only a gate-passed keyframe carrier and preserves an explicit previous last frame", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-Hailuo-02");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model, assetCount: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_previous", role: "last_frame", order: 1 });

    await runVideoGeneration(db, task(model));

    expect(capture.vendor[0]).toMatchObject({
      mode: "first_last",
      firstFrame: "https://assets.test/shot_1.png",
      lastFrame: "https://assets.test/shot_previous.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
  });

  it("caps required references at two so five attached assets stay within capacity", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addContinuityTrack(db, { model, assetCount: 5 });

    await runVideoGeneration(db, task(model));

    // 其余 3 个挂接只作文字提及，不再触发 reference_capacity_insufficient。
    expect(capture.generic).toHaveLength(1);
    expect(capture.generic[0]?.images).toEqual([
      "https://assets.test/station.png",
      "https://assets.test/hero.png",
    ]);
  });

  it("rejects required capacity before candidate creation, billing or submission", async () => {
    // 纯帧位 profile 没有引用槽（容量 0）：必需的场景 + 角色引用封顶为 2 个后仍装不下，
    // 又没有合格关键帧承接，准入必须在建候选、扣费、提交远端前 fail-closed。
    const model = encodeModelRef("vidu", "viduq3-turbo");
    const db = makeDb("vidu");
    addContinuityTrack(db, { model, assetCount: 5 });

    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
      "reference_capacity_insufficient",
    );

    expect(capture.vendor).toHaveLength(0);
    expect(capture.generic).toHaveLength(0);
    expect(db.select().from(videoCandidates).all()).toHaveLength(0);
    expect(db.select().from(videoTracks).get()?.state).toBe("idle");
  });
});

// ── worker 路径上的载体准入（D-009） ──────────────────────────────────────────

/**
 * worker 按自己的 capability profile 规划载体。MiniMax-H3 的 profile 必须声明生产契约
 * （`packages/providers/src/productionProfiles.ts`）：FL2VA 的首/尾帧与 Ref2VA 的引用
 * 两种模式都要有，且互斥。`promptFormat: "minimax_h3_reference"` 只说明引用提示词的形状，
 * 把它读成「只支持引用模式」会让 D-009 的帧模式在这条路径上永远走不到。
 */
describe("video worker carrier admission", () => {
  /** 读候选上冻结的快照；快照缺失直接断言失败，后面的比较都以它为基准。 */
  function frozenSnapshot(db: ReturnType<typeof makeDb>): {
    mode: string;
    references: { semanticRole: string; providerRole: string }[];
  } {
    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate.generationSnapshotRef).toBeTruthy();
    return JSON.parse(candidate.generationSnapshotRef ?? "{}") as {
      mode: string;
      references: { semanticRole: string; providerRole: string }[];
    };
  }

  it("plans a gate-passed keyframe as the H3 first-frame carrier and discharges the closure", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

    await runVideoGeneration(db, task(model));

    // 这个关键帧覆盖了全部必需主体，于是 scene/identity/prop 闭包改由帧位承载，
    // 不再发常规引用——两种载体不混用。
    expect(capture.vendor).toHaveLength(1);
    expect(capture.vendor[0]).toMatchObject({
      mode: "first",
      firstFrame: "https://assets.test/shot_1.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(capture.vendor[0]?.lastFrame).toBeUndefined();

    const snapshot = frozenSnapshot(db);
    expect(snapshot.mode).toBe("first");
    expect(snapshot.references.map((reference) => reference.providerRole)).toEqual(["first_frame"]);
  });

  it("plans the H3 keyframe plus an explicit previous last frame as first_last", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model, assetCount: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });
    addQualifiedFrame(db, { storyboardId: "shot_previous", role: "last_frame", order: 1 });

    await runVideoGeneration(db, task(model));

    expect(capture.vendor[0]).toMatchObject({
      mode: "first_last",
      firstFrame: "https://assets.test/shot_1.png",
      lastFrame: "https://assets.test/shot_previous.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(frozenSnapshot(db).mode).toBe("first_last");
  });

  it("treats an unexpired manual approval as a qualified keyframe", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, {
      storyboardId: "shot_1",
      role: "first_frame",
      order: 0,
      gate: "manual_approve",
    });

    await runVideoGeneration(db, task(model));

    expect(capture.vendor[0]).toMatchObject({
      mode: "first",
      firstFrame: "https://assets.test/shot_1.png",
    });
    expect(frozenSnapshot(db).mode).toBe("first");
  });

  describe("首帧版式 / 复制证据（D-314）", () => {
    /** 上下两块亮度差很大的分屏图：版式检查必然命中。 */
    const splitScreen = async () => ({
      width: 128,
      height: 128,
      data: Uint8Array.from({ length: 128 * 128 }, (_v, i) => (i < 128 * 64 ? 20 : 230)),
    });
    /** 缓慢渐变的单画面：版式与复制检查都不命中。 */
    const cleanFrame = async () => ({
      width: 128,
      height: 128,
      data: Uint8Array.from({ length: 128 * 128 }, (_v, i) => 100 + ((i % 128) >> 3)),
    });

    it("自动通过但版式存疑的首帧需要人工确认：派发前以 keyframe_confirmation_required 拦下，带证据", async () => {
      const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
      const db = makeDb("hailuo-minimax");
      addContinuityTrack(db, { model });
      addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

      await expect(
        runVideoGeneration(db, task(model), undefined, undefined, undefined, {
          decodeKeyframe: splitScreen,
        }),
      ).rejects.toThrow(/keyframe_confirmation_required.*layout_suspected/);

      expect(capture.vendor).toHaveLength(0);
      expect(db.select().from(videoCandidates).all()).toHaveLength(0);
      expect(db.select().from(videoTracks).get()?.state).not.toBe("failed");
    });

    it("人工批准过的存疑首帧可以派发", async () => {
      const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
      const db = makeDb("hailuo-minimax");
      addContinuityTrack(db, { model });
      addQualifiedFrame(db, {
        storyboardId: "shot_1",
        role: "first_frame",
        order: 0,
        gate: "manual_approve",
      });

      await runVideoGeneration(db, task(model), undefined, undefined, undefined, {
        decodeKeyframe: splitScreen,
      });

      expect(capture.vendor).toHaveLength(1);
    });

    it("版式正常的首帧不受影响；解码不了（返回 null）时不拦截", async () => {
      const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
      for (const decodeKeyframe of [cleanFrame, async () => null]) {
        capture.vendor = [];
        const db = makeDb("hailuo-minimax");
        addContinuityTrack(db, { model });
        addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

        await runVideoGeneration(db, task(model), undefined, undefined, undefined, {
          decodeKeyframe,
        });

        expect(capture.vendor).toHaveLength(1);
      }
    });
  });

  it("does not qualify a manually rejected keyframe", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, {
      storyboardId: "shot_1",
      role: "first_frame",
      order: 0,
      gate: "manual_reject",
    });

    // 没有合格关键帧时必需引用闭包装不进帧位，准入在提交前就拒绝。
    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
      "video_keyframe_approval_required",
    );
    expect(capture.vendor).toHaveLength(0);
  });

  it("does not qualify a manual approval whose fingerprint is stale", async () => {
    const model = encodeModelRef("hailuo-minimax", "MiniMax-H3");
    const db = makeDb("hailuo-minimax");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, {
      storyboardId: "shot_1",
      role: "first_frame",
      order: 0,
      gate: "stale_manual",
    });

    // 没有合格关键帧时必需引用闭包装不进帧位，准入在提交前就拒绝。
    await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
      "video_keyframe_approval_required",
    );
    expect(capture.vendor).toHaveLength(0);
  });

  it("plans the same qualified keyframe on a frame-only profile", async () => {
    const model = encodeModelRef("vidu", "viduq3-turbo");
    const db = makeDb("vidu");
    addContinuityTrack(db, { model });
    addQualifiedFrame(db, { storyboardId: "shot_1", role: "first_frame", order: 0 });

    await runVideoGeneration(db, task(model));

    // profile 声明了帧能力但没有引用模式，仍然走帧位，不会凭空造出引用槽。
    expect(capture.vendor[0]).toMatchObject({
      mode: "first",
      firstFrame: "https://assets.test/shot_1.png",
    });
    expect(capture.vendor[0]?.referenceImages).toBeUndefined();
    expect(frozenSnapshot(db).mode).toBe("first");
  });
});

// ── 生成后视觉门禁的候选选中（D-014） ────────────────────────────────────────

/** 角色视觉规格 fixture：不可变特征只留一项（银耳扣），比对结果由 analyzer 的 facet 直接决定。 */
const CHARACTER_VISUAL_SPEC = {
  version: 1,
  kind: "character",
  canonicalName: "Hero",
  aliases: [],
  sourceRefs: [],
  face: "oval face",
  immutableTraits: ["silver ear cuff"],
};

/** 单镜头轨道，唯一主体带 canonical visualSpec，供生成后视觉门禁比对。 */
function addGatedTrack(db: ReturnType<typeof makeDb>, model: string) {
  db.insert(assets)
    .values({
      id: "hero",
      projectId: "prj_1",
      type: "character",
      name: "hero",
      generatedImagePath: "https://assets.test/hero.png",
      sheetConfirmedImagePath: "https://assets.test/hero.png",
      structured: { visualSpec: CHARACTER_VISUAL_SPEC },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(mediaAssetVersions)
    .values({
      id: "media_hero",
      ownerUserId: "usr_1",
      dataRef: "https://assets.test/hero.png",
      sha256: "sha256_hero",
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "shot_1",
      projectId: "prj_1",
      order: 0,
      visualPrompt: "Hero searches the station",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboardAssets)
    .values({
      id: "join_hero",
      projectId: "prj_1",
      storyboardId: "shot_1",
      assetId: "hero",
      assetKind: "asset",
      order: 0,
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "track_1",
      projectId: "prj_1",
      order: 0,
      prompt: "Hero searches the station",
      durationSec: 6,
      model,
      resolution: "720p",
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
}

/** 假视觉分析器：所有主体的两类 facet 返回同一个值，整体判定就由这个值决定。 */
function analyzerWith(facet: "match" | "mismatch"): ContinuityVisionAnalyzer {
  return async (frame) =>
    frame.subjects.map(
      (subject): ContinuityFrameObservation => ({
        subjectId: subject.subjectId,
        visible: true,
        facets: { immutableTraits: facet, signatureMarks: facet },
        state: {},
        confidence: "high",
      }),
    );
}

/** 假抽帧器：固定给出 6 秒素材的首（0）、中（3000）、尾（5950）三帧。 */
function frameExtractor() {
  return async () =>
    [0, 3000, 5950].map((timestampMs, index) => ({
      imagePath: `frame-${index}.png`,
      timestampMs,
    }));
}

describe("video worker visual gate selection", () => {
  it("selects the single-shot result only after the visual gate passes", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addGatedTrack(db, model);

    await runVideoGeneration(db, task(model), undefined, undefined, {
      analyzeFrame: analyzerWith("match"),
      extractVideoFrames: frameExtractor(),
      visionModelId: "continuity-vision-test",
    });

    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate.state).toBe("succeeded");
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()?.selectedCandidateId,
    ).toBe(candidate.id);
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "pass", candidateKind: "video_candidate" });
  });

  it("keeps generation success unselected when the gate fails and leaves the track without a film choice", async () => {
    const model = encodeModelRef("generic-video", "seedance-2-0");
    const db = makeDb("generic-video");
    addGatedTrack(db, model);

    await runVideoGeneration(db, task(model), undefined, undefined, {
      analyzeFrame: analyzerWith("mismatch"),
      extractVideoFrames: frameExtractor(),
      visionModelId: "continuity-vision-test",
    });

    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate).toMatchObject({ state: "succeeded", inputFingerprint: expect.any(String) });
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "track_1")).get()!;
    expect(track.state).toBe("succeeded");
    expect(track.selectedCandidateId).toBeNull();
    expect(
      db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.candidateId, candidate.id))
        .get(),
    ).toMatchObject({ status: "fail" });
  });
});

describe("H3 基础档轨提示词的派发防线（2026-10-07）", () => {
  const studioModel = () =>
    encodeModelRef("comfyui", "comfyui-minimax-h3-studio-i2v:cwf_studio_i2v");

  function seedStudio(prompt: string) {
    const model = studioModel();
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "cwf_studio_i2v", name: "H3 i2v", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model, prompt });
    return { db, model };
  }

  it("轨提示词含中文、衔接标记或内部 id 时在任何副作用之前失败，要求重新生成提示词", async () => {
    for (const prompt of [
      "林晚 (承接上镜:低头持手机)手机急震→林晚抬眼 in 出租车后座. The camera holds a static shot with zero amplitude at zero speed.",
      "The woman looks up. The camera holds a static shot.\n\nReference bindings:\nPicture 1: mat_53d2e24c6fa19d53974a579433f513fa5ebbf9ee (first_frame;image;first_frame)",
    ]) {
      const { db, model } = seedStudio(prompt);
      await expect(runVideoGeneration(db, task(model))).rejects.toThrow(
        "video_prompt_needs_regeneration",
      );
      // 没有提交远端、没有候选、轨状态没动。
      expect(capture.comfy).toHaveLength(0);
      expect(db.select().from(videoCandidates).all()).toHaveLength(0);
      expect(db.select().from(videoTracks).get()?.state).not.toBe("failed");
    }
  });
});

describe("ComfyUI 提交失败分类落库（D-210 / D-211）", () => {
  const comfyModel = encodeModelRef("comfyui", "comfyui-minimax-h3-configa-ref2va:wf_1");

  function seedComfy() {
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model: comfyModel });
    return db;
  }

  /** 让 mock 的 runComfyJob 先走完上传阶段（调用 onBeforeQueue 模拟 `/prompt` 即将发出）再抛错。 */
  function failAfterQueueing(error: Error, options: { reachQueue: boolean }) {
    vi.mocked(runComfyJob).mockImplementationOnce(async (...args: unknown[]) => {
      const comfyOptions = args[5] as { clientId?: string; onBeforeQueue?: () => void } | undefined;
      capture.comfy.push({ clientId: comfyOptions?.clientId });
      if (options.reachQueue) comfyOptions?.onBeforeQueue?.();
      throw error;
    });
  }

  it("client_id 就是候选 id，且检查点由 onBeforeQueue 才写入", async () => {
    const db = seedComfy();
    let stateAtQueue: string | undefined;
    vi.mocked(runComfyJob).mockImplementationOnce(async (...args: unknown[]) => {
      const comfyOptions = args[5] as { clientId?: string; onBeforeQueue?: () => void };
      // 进入传输层、尚未到 /prompt：候选还不是「提交结果未知」。
      stateAtQueue = db.select().from(videoCandidates).get()?.state;
      expect(comfyOptions.clientId).toBe(db.select().from(videoCandidates).get()?.id);
      comfyOptions.onBeforeQueue?.();
      expect(db.select().from(videoCandidates).get()?.state).toBe("submission_unknown");
      (args[4] as (id: string) => void)("comfy-job-1");
      return "https://result.test/comfy.mp4";
    });
    await runVideoGeneration(db, task(comfyModel));
    expect(stateAtQueue).toBe("generating");
    expect(db.select().from(videoCandidates).get()?.state).toBe("succeeded");
  });

  it("not_accepted（上传阶段失败，检查点未写）→ 候选 failed，错误带诊断码，不进受理未知", async () => {
    const db = seedComfy();
    failAfterQueueing(
      new ComfySubmissionError(
        "not_accepted",
        "upload",
        new Error("ComfyUI image upload failed (500)"),
      ),
      { reachQueue: false },
    );
    const error = await runVideoGeneration(db, task(comfyModel)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ComfySubmissionError);
    expect((error as Error).message).toMatch(/^\[comfy_submission_not_delivered\]/);
    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate).toMatchObject({ state: "failed", remoteState: "failed" });
    expect(candidate.errorReason).toContain("[comfy_submission_not_delivered]");
    expect(db.select().from(videoTracks).get()?.state).toBe("failed");
  });

  it("not_accepted 在检查点之后（/prompt 连接未建立）也直接 failed，不 blocked", async () => {
    const db = seedComfy();
    failAfterQueueing(
      new ComfySubmissionError("not_accepted", "connect", new Error("connection refused")),
      { reachQueue: true },
    );
    await expect(runVideoGeneration(db, task(comfyModel))).rejects.toBeInstanceOf(
      ComfySubmissionError,
    );
    expect(db.select().from(videoCandidates).get()).toMatchObject({ state: "failed" });
  });

  it("rejected（网关明确拒绝）→ failed，不进受理未知", async () => {
    const db = seedComfy();
    failAfterQueueing(
      new ComfySubmissionError("rejected", "prompt_sent", new Error("ComfyUI rejected (400)")),
      { reachQueue: true },
    );
    await expect(runVideoGeneration(db, task(comfyModel))).rejects.toBeInstanceOf(
      ComfySubmissionError,
    );
    expect(db.select().from(videoCandidates).get()).toMatchObject({ state: "failed" });
  });

  it("maybe_accepted → 候选保持 submission_unknown 等对账，错误带诊断码并交给任务中心等待", async () => {
    const db = seedComfy();
    failAfterQueueing(
      new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error("socket hang up")),
      { reachQueue: true },
    );
    const error = await runVideoGeneration(db, task(comfyModel)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AsyncJobPendingError);
    const candidate = db.select().from(videoCandidates).get()!;
    expect(candidate).toMatchObject({
      state: "submission_unknown",
      remoteState: "unknown",
      remoteJobId: null,
    });
    expect(candidate.errorReason).toContain("[comfy_submission_unconfirmed]");
  });
});

describe("ComfyUI 未受理的自动重提：重试标注与重提前预检（D-212）", () => {
  const comfyModel = encodeModelRef("comfyui", "comfyui-minimax-h3-configa-ref2va:wf_1");

  function seedComfy() {
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model: comfyModel });
    return db;
  }

  function failWith(error: Error) {
    vi.mocked(runComfyJob).mockImplementationOnce(async (...args: unknown[]) => {
      (args[5] as { onBeforeQueue?: () => void } | undefined)?.onBeforeQueue?.();
      throw error;
    });
  }

  it.each([
    ["not_accepted", "connect", true],
    ["not_accepted", "upload", true],
    ["rejected", "prompt_sent", false],
  ] as const)("%s（%s）交给任务中心的 retry 标注为 %s", async (classification, stage, retry) => {
    const db = seedComfy();
    failWith(new ComfySubmissionError(classification, stage, new Error("x")));
    const error = (await runVideoGeneration(db, task(comfyModel)).catch((e: unknown) => e)) as {
      retry?: { retry?: boolean };
    };
    expect(error).toBeInstanceOf(ComfySubmissionError);
    expect(error.retry?.retry).toBe(retry);
  });

  it("maybe_accepted 绝不自动重提：交出的错误 retry:false", async () => {
    const db = seedComfy();
    failWith(new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error("hang up")));
    const error = (await runVideoGeneration(db, task(comfyModel)).catch(
      (e: unknown) => e,
    )) as AsyncJobPendingError;
    expect(error).toBeInstanceOf(AsyncJobPendingError);
    expect(error.retry.retry).toBe(false);
  });

  it("首次执行（retryCount=0）不做预检", async () => {
    const db = seedComfy();
    const probe = vi.fn(async () => ({ reachable: true, attempts: 1, waitedMs: 0 }));
    await runVideoGeneration(db, task(comfyModel), undefined, undefined, undefined, {
      waitForReachable: probe,
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it("重试执行（retryCount>0）先预检，可达后才提交；预检用网关地址且早于 runComfyJob", async () => {
    const db = seedComfy();
    const order: string[] = [];
    const probe = vi.fn(async (baseUrl: string) => {
      order.push(`probe:${baseUrl}`);
      return { reachable: true, attempts: 3, waitedMs: 45_000 };
    });
    vi.mocked(runComfyJob).mockImplementationOnce(async (...args: unknown[]) => {
      order.push(`submit:${String(args[0])}`);
      (args[4] as (id: string) => void)("comfy-job-1");
      return "https://result.test/comfy.mp4";
    });
    await runVideoGeneration(
      db,
      { ...task(comfyModel), retryCount: 1 } as TaskRow,
      undefined,
      undefined,
      undefined,
      { waitForReachable: probe },
    );
    // 预检与真实提交用同一个网关地址，且预检在前。
    expect(order).toHaveLength(2);
    expect(order[0]?.replace("probe:", "")).toBe(order[1]?.replace("submit:", ""));
    expect(order[0]).toMatch(/^probe:/);
  });

  it("预检用尽仍不可达：不提交、不建候选，本次算一次未受理失败（retry:true 消耗预算）", async () => {
    const db = seedComfy();
    const calls = vi.mocked(runComfyJob).mock.calls.length;
    const error = (await runVideoGeneration(
      db,
      { ...task(comfyModel), retryCount: 1 } as TaskRow,
      undefined,
      undefined,
      undefined,
      { waitForReachable: async () => ({ reachable: false, attempts: 4, waitedMs: 105_000 }) },
    ).catch((e: unknown) => e)) as ComfySubmissionError & { retry?: { retry?: boolean } };
    expect(error).toBeInstanceOf(ComfySubmissionError);
    expect(error.classification).toBe("not_accepted");
    expect(error.retry?.retry).toBe(true);
    expect(error.message).toMatch(/^\[comfy_submission_not_delivered\]/);
    expect(vi.mocked(runComfyJob).mock.calls.length).toBe(calls);
    expect(db.select().from(videoCandidates).all()).toEqual([]);
    expect(db.select().from(videoTracks).get()?.state).toBe("failed");
  });

  it("预检期间取消：抛 cancelled，不留候选，轨道取消", async () => {
    const db = seedComfy();
    const controller = new AbortController();
    const error = await runVideoGeneration(
      db,
      { ...task(comfyModel), retryCount: 1 } as TaskRow,
      controller.signal,
      undefined,
      undefined,
      {
        waitForReachable: async () => {
          controller.abort();
          throw new Error("cancelled");
        },
      },
    ).catch((e: unknown) => e);
    expect((error as Error).message).toBe("cancelled");
    expect(db.select().from(videoCandidates).all()).toEqual([]);
    expect(db.select().from(videoTracks).get()?.state).not.toBe("failed");
  });
});

describe("回收续跑：先对账再决定接管 / 重提 / 转人工（D-211 / D-214）", () => {
  const comfyModel = encodeModelRef("comfyui", "comfyui-minimax-h3-configa-ref2va:wf_1");
  const BILLING_REF = "video:task_video:shot:0";
  const resumed = (reason: "restart" | "lease_expired" | "reconciled_absent" = "restart") =>
    ({
      ...task(comfyModel),
      payload: { hostRecovery: { count: 1, reason, at: 1 } },
    }) as TaskRow;

  function seedComfy() {
    const db = makeDb("comfyui");
    db.insert(comfyApiFiles)
      .values({ id: "wf_1", name: "H3", kind: "video", json: "{}", createdAt: 1 })
      .run();
    addContinuityTrack(db, { model: comfyModel });
    return db;
  }

  /** 官方计费连接：配置无 userId、成员账户有 100 积分、视频 1 积分 / 秒（6 秒轨预占 6）。 */
  function makeBilled(db: ReturnType<typeof makeDb>) {
    vi.stubEnv("NEXT_PUBLIC_MUVKA_DEPLOYMENT", "official");
    db.update(providerConfigs).set({ userId: null }).run();
    db.insert(users)
      .values({
        id: "adm_1",
        name: "Admin",
        passwordHash: "h",
        role: "admin",
        locale: "en",
        createdAt: 1,
      })
      .run();
    adjustAccount(db, "adm_1", {
      userId: "usr_1",
      tier: "plus",
      targetBalance: 100,
      expiresAt: null,
      requestId: "grant-fixture",
      reason: "fixture",
    });
    saveCommerceConfig(db, {
      ...DEFAULT_COMMERCE_CONFIG,
      version: 2,
      tariffs: [
        {
          providerId: "comfyui",
          model: "comfyui-minimax-h3-configa-ref2va",
          kind: "video",
          unit: "second",
          creditsPerUnit: 1,
        },
      ],
    });
  }

  const ledger = (db: ReturnType<typeof makeDb>) =>
    (
      db.$client
        .prepare(
          "SELECT kind, reference FROM credit_ledger WHERE reference LIKE 'video:%' ORDER BY rowid",
        )
        .all() as Array<{ kind: string; reference: string }>
    ).map((row) => `${row.kind}:${row.reference}`);

  /** 上一个进程留下的候选：已写检查点（submission_unknown）、无作业号、提交于很久以前。 */
  function previousUnknown(db: ReturnType<typeof makeDb>, errorReason?: string) {
    createVideoGenerationCandidate(db, {
      id: "cnd_prev",
      trackId: "track_1",
      projectId: "prj_1",
      taskId: "task_video",
      durationSec: 6,
      billingReference: BILLING_REF,
      generationSnapshotRef: "{}",
      inputFingerprint: "fp",
    });
    markVideoRemoteSubmissionStarted(db, {
      candidateId: "cnd_prev",
      providerId: "comfyui",
      model: "comfyui-minimax-h3-configa-ref2va:wf_1",
    });
    db.update(videoCandidates)
      .set({ remoteSubmittedAt: 1, lastPolledAt: 1, ...(errorReason ? { errorReason } : {}) })
      .where(eq(videoCandidates.id, "cnd_prev"))
      .run();
  }

  const prev = (db: ReturnType<typeof makeDb>) =>
    db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd_prev")).get()!;
  const submitted = () => vi.mocked(runComfyJob).mock.calls.length;

  it("有作业号：接管轮询并按原预占结算，不重新提交、不第二次预占（账本只有一组 reserve + settle）", async () => {
    const db = seedComfy();
    makeBilled(db);
    // 上一个进程已预占 6 积分并拿到作业号，随后进程死亡。
    const { reserveCredits } = await import("./commerce");
    reserveCredits(db, {
      projectId: "prj_1",
      providerId: "comfyui",
      model: "comfyui-minimax-h3-configa-ref2va",
      kind: "video",
      personal: false,
      requestId: BILLING_REF,
      maxUnits: 6,
      taskId: "task_video",
      configFingerprint: "pcf_comfyui",
    });
    previousUnknown(db);
    db.update(videoCandidates)
      .set({ state: "remote_pending", remoteJobId: "job-prev", remoteState: "running" })
      .where(eq(videoCandidates.id, "cnd_prev"))
      .run();
    vi.mocked(pollComfyJobResult).mockResolvedValueOnce({
      state: "succeeded",
      resultUrl: "https://result.test/comfy.mp4",
    });
    const before = submitted();
    await runVideoGeneration(db, resumed());
    expect(submitted()).toBe(before);
    expect(vi.mocked(pollComfyJobResult).mock.calls.at(-1)?.[2]).toBe("job-prev");
    expect(prev(db).state).toBe("succeeded");
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
    expect(ledger(db)).toEqual([`reserve:${BILLING_REF}:reserve`, `settle:${BILLING_REF}:settle`]);
    expect(balance(db, "usr_1")).toBe(94);
    vi.unstubAllEnvs();
  });

  it("有作业号但远端仍在跑：继续等待（pending 错误），不提交、不建新候选", async () => {
    const db = seedComfy();
    previousUnknown(db);
    db.update(videoCandidates)
      .set({ state: "remote_pending", remoteJobId: "job-prev", remoteState: "running" })
      .where(eq(videoCandidates.id, "cnd_prev"))
      .run();
    vi.mocked(pollComfyJobResult).mockResolvedValueOnce({ state: "running" });
    const before = submitted();
    await expect(runVideoGeneration(db, resumed())).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(submitted()).toBe(before);
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
  });

  it("无作业号 + 候选已判未受理（not_accepted）：允许重提，且只多一个新候选、旧候选保持 failed", async () => {
    const db = seedComfy();
    previousUnknown(db);
    db.update(videoCandidates)
      .set({
        state: "failed",
        remoteState: "not_accepted",
        errorReason: "[comfy_submission_not_delivered] x",
      })
      .where(eq(videoCandidates.id, "cnd_prev"))
      .run();
    const reconcile = vi.fn();
    const before = submitted();
    await runVideoGeneration(db, resumed("reconciled_absent"), undefined, undefined, undefined, {
      reconcile,
    });
    expect(submitted()).toBe(before + 1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(prev(db)).toMatchObject({ state: "failed", remoteState: "not_accepted" });
    expect(db.select().from(videoCandidates).all()).toHaveLength(2);
  });

  it("无作业号 + 候选已判未受理，且预占已因明确未送达释放：重提走 :retry 重新预占，整条链只扣一次", async () => {
    const db = seedComfy();
    makeBilled(db);
    // 第一次执行：上传阶段被拒 → 预占全额释放。
    vi.mocked(runComfyJob).mockImplementationOnce(async () => {
      throw new ComfySubmissionError("not_accepted", "upload", new Error("refused"));
    });
    await expect(runVideoGeneration(db, task(comfyModel))).rejects.toBeInstanceOf(
      ComfySubmissionError,
    );
    expect(balance(db, "usr_1")).toBe(100);
    // 续跑重提成功。
    await runVideoGeneration(db, resumed("restart"));
    expect(ledger(db)).toEqual([
      `reserve:${BILLING_REF}:reserve`,
      `release:${BILLING_REF}:settle`,
      `reserve:${BILLING_REF}:retry:reserve`,
      `settle:${BILLING_REF}:retry:settle`,
    ]);
    expect(balance(db, "usr_1")).toBe(94);
    vi.unstubAllEnvs();
  });

  it("无作业号可能已送达 + 对账 found：写回作业号后接管轮询，绝不重提", async () => {
    const db = seedComfy();
    previousUnknown(db);
    vi.mocked(pollComfyJobResult).mockResolvedValueOnce({ state: "running" });
    const reconcile = vi.fn(async () => ({ state: "found" as const, promptId: "pid-found" }));
    const before = submitted();
    await expect(
      runVideoGeneration(db, resumed(), undefined, undefined, undefined, { reconcile }),
    ).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(reconcile).toHaveBeenCalledWith(expect.any(String), "cnd_prev", { sinceMs: 1 });
    expect(prev(db)).toMatchObject({ state: "remote_pending", remoteJobId: "pid-found" });
    expect(vi.mocked(pollComfyJobResult).mock.calls.at(-1)?.[2]).toBe("pid-found");
    expect(submitted()).toBe(before);
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
  });

  it("无作业号可能已送达 + 对账 absent 第一次：保持待确认交恢复循环，不重提", async () => {
    const db = seedComfy();
    previousUnknown(db);
    const reconcile = vi.fn(async () => ({ state: "absent" as const }));
    const before = submitted();
    await expect(
      runVideoGeneration(db, resumed(), undefined, undefined, undefined, { reconcile }),
    ).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(prev(db)).toMatchObject({ state: "submission_unknown", remoteJobId: null });
    expect(prev(db).errorReason).toContain("absent=1");
    expect(submitted()).toBe(before);
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
  });

  it("无作业号可能已送达 + 对账连续第二次 absent：判未受理，同一次续跑直接重提（无预占时）", async () => {
    const db = seedComfy();
    previousUnknown(db, "[comfy_submission_reconciling] absent=1");
    const reconcile = vi.fn(async () => ({ state: "absent" as const }));
    const before = submitted();
    await runVideoGeneration(db, resumed(), undefined, undefined, undefined, { reconcile });
    expect(prev(db)).toMatchObject({ state: "failed", remoteState: "not_accepted" });
    expect(submitted()).toBe(before + 1);
    expect(db.select().from(videoCandidates).all()).toHaveLength(2);
  });

  it("预占不双扣：对账判未受理但预占仍是 uncertain（可能已送达）时，续跑不新开预占、不提交，以 billing_request_pending 停止且不再重试", async () => {
    const db = seedComfy();
    makeBilled(db);
    // 第一次执行：/prompt 已发出后连接被重置 → 预占保留并记 uncertain。
    vi.mocked(runComfyJob).mockImplementationOnce(async (...args: unknown[]) => {
      (args[5] as { onBeforeQueue?: () => void }).onBeforeQueue?.();
      throw new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error("hang up"));
    });
    await expect(runVideoGeneration(db, task(comfyModel))).rejects.toBeInstanceOf(
      AsyncJobPendingError,
    );
    db.update(videoCandidates)
      .set({
        remoteSubmittedAt: 1,
        lastPolledAt: 1,
        errorReason: "[comfy_submission_reconciling] absent=1",
      })
      .run();
    const candidateId = db.select().from(videoCandidates).get()!.id;
    const ledgerBefore = ledger(db);
    expect(ledgerBefore).toEqual([
      `reserve:${BILLING_REF}:reserve`,
      `uncertain:${BILLING_REF}:uncertain`,
    ]);
    const reconcile = vi.fn(async () => ({ state: "absent" as const }));
    const before = submitted();
    const error = (await runVideoGeneration(
      db,
      resumed("reconciled_absent"),
      undefined,
      undefined,
      undefined,
      { reconcile },
    ).catch((e: unknown) => e)) as Error & { retry?: { retry?: boolean } };
    expect(error.message).toBe("billing_request_pending");
    expect(error.retry?.retry).toBe(false);
    expect(submitted()).toBe(before);
    expect(ledger(db)).toEqual(ledgerBefore);
    expect(balance(db, "usr_1")).toBe(94);
    expect(
      db.select().from(videoCandidates).where(eq(videoCandidates.id, candidateId)).get(),
    ).toMatchObject({ remoteState: "not_accepted" });
    vi.unstubAllEnvs();
  });

  it("无作业号可能已送达 + 对账 unknown：标记 blocked 转人工，绝不重提", async () => {
    const db = seedComfy();
    previousUnknown(db);
    const reconcile = vi.fn(async () => ({ state: "unknown" as const, reason: "queue_http_500" }));
    const before = submitted();
    await expect(
      runVideoGeneration(db, resumed(), undefined, undefined, undefined, { reconcile }),
    ).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(prev(db)).toMatchObject({ state: "blocked", remoteJobId: null });
    expect(submitted()).toBe(before);
    expect(db.select().from(videoCandidates).all()).toHaveLength(1);
  });

  it("对账不可用（抛错）同样转 blocked，不重提", async () => {
    const db = seedComfy();
    previousUnknown(db);
    const reconcile = vi.fn(async () => {
      throw new Error("gateway down");
    });
    const before = submitted();
    await expect(
      runVideoGeneration(db, resumed("lease_expired"), undefined, undefined, undefined, {
        reconcile,
      }),
    ).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(prev(db).state).toBe("blocked");
    expect(submitted()).toBe(before);
  });

  it("没有回收标记的普通重试不触发对账：仍按旧规则停在待确认", async () => {
    const db = seedComfy();
    previousUnknown(db);
    const reconcile = vi.fn();
    await expect(
      runVideoGeneration(db, task(comfyModel), undefined, undefined, undefined, { reconcile }),
    ).rejects.toBeInstanceOf(AsyncJobPendingError);
    expect(reconcile).not.toHaveBeenCalled();
    expect(prev(db).state).toBe("submission_unknown");
  });
});
