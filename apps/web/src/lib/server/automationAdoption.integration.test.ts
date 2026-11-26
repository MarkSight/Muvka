/**
 * 自动采用（自动生产模式）的集成测试：图片 / 视频生成后由策略自动批准门并采用候选。
 *
 * 守护的契约（D-014 之后的自动生产扩展）：
 *   1. 图片：`warn` 视觉门在 auto 模式下由 worker 自动批准（reviewerId = 自动执行者）并选中，
 *      目标行投影到新图；fail 门永不自动采用，保持原选中；
 *   2. 视频：`warn` 门在 auto 模式下由 `autoAdoptVideoCandidateGate` 自动批准，之后走与门通过
 *      相同的 `updateTrack({ source: "task" })` 路径写入 `selectedCandidateId`；
 *   3. review 模式（测试默认、也是显式写入的策略）与改动前完全一致：不自动批准、不选中，
 *      选中仍返回 `visual_gate_confirmation_required`。
 *
 * fixture 说明：图片走真实 `runImageGeneration`（provider 传输层由 `fakeFetch` 替身，只返回固定
 * 图片字节，不发真实请求）；视频只覆写「批准 + updateTrack」这一段——完整视频 worker 路径由
 * `workerVideoContinuity.test.ts` 在 review 模式下守护。Data Root 指向 `mkdtempSync` 临时目录，
 * `afterAll` 恢复环境变量并清理。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assets,
  createDb,
  deliveryGateRuns,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  providerConfigs,
  resolveDataPath,
  runMigrations,
  settings,
  storyboardAssets,
  storyboards,
  users,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import { AUTOMATION_ACTOR_ID, automationReason } from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTINUITY_QUALITY_EVIDENCE_VERSION,
  type ContinuityFrameObservation,
  type ContinuityQualityCheck,
  type ContinuityQualityEvaluation,
  type ContinuityQualityStatus,
  type ContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import { recordContinuityQualityEvaluation } from "./dataObjects/deliveryGateCommands";
import { updateTrack } from "./dataObjects/trackCommands";
import { encodeModelRef } from "./llm";
import {
  CONTINUITY_SELECTION_POLICY_VERSION,
  autoAdoptVideoCandidateGate,
  mediaCandidateBodyHash,
  readMediaCandidateSnapshotHash,
  resolveMediaCandidateGateEvidence,
  selectMediaCandidate,
} from "./mediaCandidates";
import { runImageGeneration } from "./workers";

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

/** 假 provider：POST 受理、GET 轮询成功、GET 结果链接返回固定图片字节。 */
const fakeProvider = {
  requests: [] as Array<{ url: string; method: string }>,
};

async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  fakeProvider.requests.push({ url, method });
  if (method === "POST" && url.endsWith("/v1/images/generations")) {
    return Response.json({ id: "image-job" });
  }
  if (method === "GET" && url.includes("/tasks/")) {
    return Response.json({
      status: "succeeded",
      url: "http://fake.provider.test/files/result.png",
    });
  }
  if (url.endsWith("/files/result.png")) {
    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "image/png" },
    });
  }
  return new Response("not found", { status: 404 });
}

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => fakeFetch(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit & { purpose?: string }) =>
    fakeFetch(String(url), init),
}));

const dataRoot = mkdtempSync(join(tmpdir(), "automation-adoption-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;

beforeAll(() => {
  process.env.MUVKA_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fakeProvider.requests = [];
});

type Db = ReturnType<typeof makeDb>;

/** 内存库 + 真实迁移 + 一个启用状态的图片 provider 配置。 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Automation",
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_image",
      providerId: "generic-image",
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "personal-key", baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  return db;
}

/**
 * 写入自动生产策略行。
 *
 * 测试进程的 `MUVKA_AUTOMATION_MODE=review` 只影响「行缺失」的默认值；这里显式落行让两个模式
 * 都确定，不依赖环境。
 */
function setAutomationMode(db: Db, mode: "auto" | "review") {
  db.insert(settings)
    .values({ key: "automation_policy", value: JSON.stringify({ mode }) })
    .run();
}

function writeCandidateBody(filePath: string, body = "candidate fixture bytes") {
  const fullPath = resolveDataPath(filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, body);
}

function task(
  targetId: string,
  payload: Record<string, unknown> = {},
  model = encodeModelRef("generic-image", "default"),
): TaskRow {
  return {
    id: `task_${targetId}`,
    projectId: "prj_1",
    type: "storyboard_image_generation",
    state: "running",
    payload,
    relatedObject: { kind: "storyboard", id: targetId },
    model,
    description: "image",
    createdAt: 1,
  } as unknown as TaskRow;
}

function addMedia(db: Db, id: string, dataRef: string) {
  db.insert(mediaAssetVersions)
    .values({
      id: `media_${id}`,
      ownerUserId: "usr_1",
      dataRef,
      sha256: `sha256_${id}`,
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
}

const CHARACTER_VISUAL_SPEC = {
  version: 1,
  kind: "character",
  canonicalName: "Hero",
  aliases: [],
  sourceRefs: [],
  face: "oval face",
  immutableTraits: ["silver ear cuff"],
};

const PREVIOUS_IMAGE = "https://assets.test/previous.png";

/** 分镜 + 角色参考资产（视觉门需要的主体来源）。 */
function seedGatedStoryboard(db: Db, previousImagePath: string | null) {
  db.insert(assets)
    .values({
      id: "hero",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      generatedImagePath: "https://assets.test/hero.png",
      sheetConfirmedImagePath: "https://assets.test/hero.png",
      structured: { visualSpec: CHARACTER_VISUAL_SPEC },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  addMedia(db, "hero", "https://assets.test/hero.png");
  db.insert(storyboards)
    .values({
      id: "shot_gate",
      projectId: "prj_1",
      order: 0,
      imagePath: previousImagePath,
      visualPrompt: "Hero walks in",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (previousImagePath) addMedia(db, "previous", previousImagePath);
  db.insert(storyboardAssets)
    .values({
      id: "join_hero_gate",
      projectId: "prj_1",
      storyboardId: "shot_gate",
      assetId: "hero",
      assetKind: "asset",
      order: 0,
    })
    .run();
}

/** 旧版已选候选（无冻结快照），代表「上一次采用的结果」。 */
function previousSelectedCandidate(db: Db) {
  db.insert(mediaCandidates)
    .values({
      id: "mcd_previous",
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "shot_gate",
      mediaKind: "image",
      filePath: PREVIOUS_IMAGE,
      state: "succeeded",
      selected: true,
      selectedAt: 5,
      createdAt: 5,
    })
    .run();
}

function generatedCandidate(db: Db) {
  return db
    .select()
    .from(mediaCandidates)
    .all()
    .find((row) => row.id !== "mcd_previous");
}

/**
 * 视觉分析器：`match` → pass、`mismatch` → fail、`unavailable` → warn
 *（facet 结论是 `unavailable` 时评估器按「有证据但没查完」的 warn 处理）。
 */
function analyzerWith(facet: "match" | "mismatch" | "unavailable"): ContinuityVisionAnalyzer {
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

function imageGate(db: Db, candidateId: string) {
  const row = db.select().from(mediaCandidates).where(eq(mediaCandidates.id, candidateId)).get();
  if (!row) throw new Error("candidate missing");
  return resolveMediaCandidateGateEvidence(db, {
    projectId: "prj_1",
    candidateKind: "media_candidate",
    candidateId,
    filePath: row.filePath,
    generationSnapshotRef: row.generationSnapshotRef,
    inputFingerprint: row.inputFingerprint,
    legacyErrorReason: row.errorReason,
  });
}

function imageGateRun(db: Db, candidateId: string) {
  return db
    .select()
    .from(deliveryGateRuns)
    .where(eq(deliveryGateRuns.candidateId, candidateId))
    .get();
}

function storyboardImagePath(db: Db) {
  return db.select().from(storyboards).where(eq(storyboards.id, "shot_gate")).get()?.imagePath;
}

describe("图片生成后的自动采用（worker 路径）", () => {
  it("auto 模式：warn 视觉门候选被自动批准并选中", async () => {
    const db = makeDb();
    setAutomationMode(db, "auto");
    seedGatedStoryboard(db, PREVIOUS_IMAGE);
    previousSelectedCandidate(db);

    await runImageGeneration(db, task("shot_gate"), "storyboard", undefined, undefined, {
      analyzeFrame: analyzerWith("unavailable"),
      visionModelId: "continuity-vision-test",
    });

    const generated = generatedCandidate(db);
    if (!generated) throw new Error("generated candidate missing");
    expect(generated.selected).toBe(true);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .find((row) => row.id === "mcd_previous"),
    ).toMatchObject({ selected: false });
    expect(storyboardImagePath(db)).toBe(generated.filePath);
    expect(fakeProvider.requests.some((request) => request.method === "POST")).toBe(true);

    // 自动批准落成「人工决定」证据，但执行者是固定自动身份，不是真人。
    const run = imageGateRun(db, generated.id);
    expect(run).toMatchObject({ status: "manual" });
    expect(run?.manualDecision).toMatchObject({
      decision: "approve",
      reviewerId: AUTOMATION_ACTOR_ID,
      reason: automationReason("candidate_adoption"),
    });
    expect(imageGate(db, generated.id)).toMatchObject({
      status: "manual",
      stale: false,
      manual: { decision: "approve", reviewerId: AUTOMATION_ACTOR_ID },
    });
  });

  it("auto 模式：fail 视觉门候选不被自动采用，保留原选中", async () => {
    const db = makeDb();
    setAutomationMode(db, "auto");
    seedGatedStoryboard(db, PREVIOUS_IMAGE);
    previousSelectedCandidate(db);

    await runImageGeneration(db, task("shot_gate"), "storyboard", undefined, undefined, {
      analyzeFrame: analyzerWith("mismatch"),
      visionModelId: "continuity-vision-test",
    });

    const generated = generatedCandidate(db);
    if (!generated) throw new Error("generated candidate missing");
    expect(generated.selected).toBe(false);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .find((row) => row.id === "mcd_previous"),
    ).toMatchObject({ selected: true });
    expect(storyboardImagePath(db)).toBe(PREVIOUS_IMAGE);
    const run = imageGateRun(db, generated.id);
    expect(run).toMatchObject({ status: "fail" });
    expect(run?.manualDecision).toBeNull();
  });

  it("review 模式：warn 门保持未选中，选中仍要求人工确认", async () => {
    const db = makeDb();
    setAutomationMode(db, "review");
    seedGatedStoryboard(db, null);

    await runImageGeneration(db, task("shot_gate"), "storyboard", undefined, undefined, {
      analyzeFrame: analyzerWith("unavailable"),
      visionModelId: "continuity-vision-test",
    });

    const generated = generatedCandidate(db);
    if (!generated) throw new Error("generated candidate missing");
    expect(generated.selected).toBe(false);
    // 首图等待确认期间对象仍可用，但候选本身没有被采用。
    expect(storyboardImagePath(db)).toBe(generated.filePath);
    const run = imageGateRun(db, generated.id);
    expect(run).toMatchObject({ status: "unchecked" });
    expect(run?.manualDecision).toBeNull();
    expect(imageGate(db, generated.id).status).toBe("warn");
    expect(
      selectMediaCandidate(db, { projectId: "prj_1", candidateId: generated.id }),
    ).toMatchObject({
      error: "visual_gate_confirmation_required",
      gate: { status: "warn" },
    });
  });
});

// ── 视频候选的自动批准（worker 的 updateTrack 选中路径） ──────────────────────

const SNAPSHOT_A = JSON.stringify({ snapshotId: "snap_1", canonicalHash: "snapshot-canonical-a" });
const VIDEO_FILE = "storage/videos/track-warn.mp4";

/** 一条已成功、带冻结快照的视频候选及其所属轨。 */
function seedVideo(db: Db) {
  writeCandidateBody(VIDEO_FILE, "synthetic video bytes");
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      order: 0,
      prompt: "shot",
      durationSec: 6,
      state: "succeeded",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoCandidates)
    .values({
      id: "vcn_1",
      trackId: "trk_1",
      projectId: "prj_1",
      filePath: VIDEO_FILE,
      state: "succeeded",
      durationSec: 6,
      generationSnapshotRef: SNAPSHOT_A,
      inputFingerprint: "snapshot-canonical-a",
      createdAt: 1,
    })
    .run();
}

function gateCheck(status: "pass" | "warn" | "fail"): ContinuityQualityCheck {
  return {
    checkId: "hero:immutableTraits:image",
    subjectId: "hero",
    subjectKind: "character",
    facet: "immutableTraits",
    status,
    frameTimestampMs: null,
    detailCode:
      status === "pass"
        ? "visual_fact_match"
        : status === "fail"
          ? "visual_fact_mismatch"
          : "visual_fact_unavailable",
  };
}

function evaluation(
  candidateId: string,
  candidateHash: string,
  status: ContinuityQualityStatus,
  checks: ContinuityQualityCheck[],
): ContinuityQualityEvaluation {
  return {
    status,
    candidateId,
    candidateHash,
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: "vision-model",
    visionPromptVersion: "continuity-vision-v1",
    frameTimestampsMs: [],
    checks,
    calls: { ffmpeg: 0, vision: 1 },
  };
}

/** 按 worker 的评估路径落一条 warn 视频门证据。 */
function persistWarnVideoGate(db: Db) {
  const row = db.select().from(videoCandidates).where(eq(videoCandidates.id, "vcn_1")).get();
  if (!row) throw new Error("video candidate missing");
  const bodyHash = mediaCandidateBodyHash({ filePath: row.filePath });
  if (!bodyHash) throw new Error("video body hash missing");
  const snapshotHash = readMediaCandidateSnapshotHash(row).snapshotHash;
  if (!snapshotHash) throw new Error("video snapshot hash missing");
  return recordContinuityQualityEvaluation(
    db,
    { projectId: "prj_1", actor: "worker", source: "task", operationId: "op-video-gate" },
    {
      candidateKind: "video_candidate",
      candidateBodyHash: bodyHash,
      snapshotCanonicalHash: snapshotHash,
      policyVersion: CONTINUITY_SELECTION_POLICY_VERSION,
      evaluation: evaluation("vcn_1", bodyHash, "warn", [gateCheck("warn")]),
    },
  );
}

function videoGate(db: Db) {
  const row = db.select().from(videoCandidates).where(eq(videoCandidates.id, "vcn_1")).get();
  if (!row) throw new Error("video candidate missing");
  return resolveMediaCandidateGateEvidence(db, {
    projectId: "prj_1",
    candidateKind: "video_candidate",
    candidateId: "vcn_1",
    filePath: row.filePath,
    generationSnapshotRef: row.generationSnapshotRef,
    inputFingerprint: row.inputFingerprint,
    legacyErrorReason: row.errorReason,
  });
}

function videoGateRun(db: Db) {
  return db.select().from(deliveryGateRuns).where(eq(deliveryGateRuns.candidateId, "vcn_1")).get();
}

function trackSelectedCandidateId(db: Db) {
  return db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()
    ?.selectedCandidateId;
}

describe("视频生成后的自动批准", () => {
  it("auto 模式：warn 视频门被自动批准，再由 updateTrack 选中", () => {
    const db = makeDb();
    setAutomationMode(db, "auto");
    seedVideo(db);
    expect(persistWarnVideoGate(db).ok).toBe(true);
    expect(videoGate(db)).toMatchObject({ status: "warn", stale: false });

    const adopted = autoAdoptVideoCandidateGate(db, {
      projectId: "prj_1",
      candidateId: "vcn_1",
      gate: videoGate(db),
    });
    expect(adopted.adopted).toBe(true);
    expect(adopted.gate).toMatchObject({
      status: "manual",
      manual: { decision: "approve", reviewerId: AUTOMATION_ACTOR_ID },
    });
    const run = videoGateRun(db);
    expect(run).toMatchObject({ candidateKind: "video_candidate", status: "manual" });
    expect(run?.manualDecision).toMatchObject({
      decision: "approve",
      reviewerId: AUTOMATION_ACTOR_ID,
      reason: automationReason("candidate_adoption"),
    });

    // 与 worker 门通过分支完全相同的选中路径。
    const updated = updateTrack(
      db,
      { projectId: "prj_1", actor: "worker", source: "task", operationId: "op-track" },
      "trk_1",
      { selectedCandidateId: "vcn_1" },
    );
    expect(updated.ok).toBe(true);
    expect(trackSelectedCandidateId(db)).toBe("vcn_1");
  });

  it("review 模式：视频门不自动批准，轨保持未选中", () => {
    const db = makeDb();
    setAutomationMode(db, "review");
    seedVideo(db);
    expect(persistWarnVideoGate(db).ok).toBe(true);

    const adopted = autoAdoptVideoCandidateGate(db, {
      projectId: "prj_1",
      candidateId: "vcn_1",
      gate: videoGate(db),
    });
    expect(adopted).toMatchObject({ adopted: false, reason: "policy_not_automated" });
    const run = videoGateRun(db);
    expect(run).toMatchObject({ status: "unchecked" });
    expect(run?.manualDecision).toBeNull();
    expect(trackSelectedCandidateId(db)).toBeNull();
  });
});
