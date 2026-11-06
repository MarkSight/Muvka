/**
 * 拉片 worker（D-803 / D-805 / D-811）：探测 → 分段扫描 → 物化镜头 → 台词决定 → 抽代表帧 → 视觉说明 → 收尾。
 *
 * 数据通道：任务中心 → `runReferenceBreakdown` → 拉片命令 owner（所有写都带 `expectedTaskId`）；
 * 媒体处理（探测、场景扫描、抽帧）、视觉分析器与识别任务创建都经 `ReferenceBreakdownDeps` 注入，
 * 本模块不起任务中心、不直接写拉片表。
 * 幂等：任何一步重复执行结果相同——已完成的扫描段跳过，镜头物化同切点跳过，已写代表帧的镜头不再抽，
 * 已有视觉结果的镜头不再分析，已决定过的台词不再重建识别任务。
 * serial key：`media:video:<projectId>:reference_breakdown:<breakdownId>`（调度层解析，本模块不关心）。
 * 重试：源缺失 / 无视频 / 超长 / 任务过期 / 本地媒体工具缺失带 `retry: false` 一次落失败；
 * 探测 unknown、扫描或抽帧失败等按普通异常由任务中心重试，同一任务行从 checkpoint 续。
 * checkpoint：段级在 `scan_checkpoint`，镜头级是镜头行的 `keyframe_ref` / `vision_state`，任务中心不改。
 * 取消：`signal` 中止后抛出，并立刻删 `work/` 半成品；扫描 checkpoint 与已写代表帧保留供「继续」，
 * 状态收口由终态副作用 `breakdown_cancel` 经命令 owner 完成，本模块不写 `cancelled`。
 * 重启恢复：任务带 `hostRecovery` 标记时与普通重试同一路径，对账即重读 checkpoint 与镜头行，从首个未完成单元续。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  mediaAssetVersions,
  referenceBreakdownShots,
  referenceBreakdowns,
  resolveDataPath,
} from "@muvka/db";
import {
  BREAKDOWN_MAX_SOURCE_MS,
  BREAKDOWN_MAX_VISION_SHOTS,
  BREAKDOWN_PREROLL_MS,
  BREAKDOWN_SEGMENT_MS,
  BreakdownParamsSchema,
  type TranscriptChunk,
} from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { asc, eq } from "drizzle-orm";
import type { DomainResult } from "./dataObjects/contracts";
import {
  type BreakdownShotDraft,
  completeBreakdownPicture,
  freezeBreakdownVisionModel,
  markBreakdownRunning,
  materializeBreakdownShots,
  recordBreakdownRhythm,
  recordBreakdownSegmentScan,
  recordBreakdownSourceFacts,
  recordShotKeyframe,
  recordShotVision,
  setBreakdownDialogue,
} from "./dataObjects/referenceBreakdownCommands";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { SCENE_PREFILTER, type SceneCandidate, extractFramesAt, scanSceneScores } from "./ffmpeg";
import {
  type BreakdownShotAnalyzer,
  type BreakdownVisionModelResolution,
  analyzeBreakdownShots,
  resolveBreakdownVisionModel,
} from "./referenceBreakdownVision";
import { detectShotBoundaries, rhythmStats } from "./shotBoundary";
import { planTranscriptionChunks } from "./speechTranscription";

/** 扫描配方版本：预筛阈值变了就必须整表重扫，旧 checkpoint 不可复用。 */
export const BREAKDOWN_SCAN_RECIPE_VERSION = `scene-scan-v1:prefilter=${SCENE_PREFILTER}`;

/** 代表帧与边帧的长边上限，px。 */
const FRAME_LONG_EDGE_PX = 640;

/** 每批抽帧的镜头数：批内并发抽取，批间落库，取消与续跑的粒度。 */
const FRAME_BATCH_SHOTS = 8;

/** worker 只依赖任务行的这三个字段与 id。 */
export type ReferenceBreakdownTask = Pick<
  TaskRow,
  "id" | "projectId" | "relatedObject" | "payload"
>;

/** 一个扫描段。 */
export interface BreakdownSegment {
  index: number;
  startMs: number;
  endMs: number;
}

/** 按 `BREAKDOWN_SEGMENT_MS` 把片长切成连续段，末段补齐到片长；非法时长返回空。 */
export function planBreakdownSegments(durationMs: number): BreakdownSegment[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const out: BreakdownSegment[] = [];
  for (let start = 0, index = 0; start < durationMs; start += BREAKDOWN_SEGMENT_MS, index += 1) {
    out.push({ index, startMs: start, endMs: Math.min(start + BREAKDOWN_SEGMENT_MS, durationMs) });
  }
  return out;
}

/** 识别能力：模型 ref 与响应形状决定分块方案。 */
export interface BreakdownTranscriptionDeps {
  /** 解析项目当前可用的识别模型；没有返回 null。 */
  resolve(
    db: MuvkaDb,
    projectId: string,
  ): {
    modelRef: string;
    responseShape: "segments" | "text";
  } | null;
  /** 以 `worker_internal` 入口创建（或复用）识别任务。 */
  createTask(input: { projectId: string; breakdownId: string; modelRef: string }): { id: string };
}

/** 视觉能力：资格判定与分析器工厂。缺省视为不可用。 */
export interface BreakdownVisionDeps {
  resolveModel?: (db: MuvkaDb, projectId: string) => BreakdownVisionModelResolution;
  createAnalyzer(input: {
    modelName: string;
    providerId: string;
    signal: AbortSignal;
  }): BreakdownShotAnalyzer;
}

/** worker 的可注入依赖；媒体工具缺省走真实实现，识别与视觉缺省视为未配置。 */
export interface ReferenceBreakdownDeps {
  probe?: typeof probeDeliveryMedia;
  scan?: typeof scanSceneScores;
  extractFrames?: typeof extractFramesAt;
  transcription?: BreakdownTranscriptionDeps;
  vision?: BreakdownVisionDeps;
}

/** 带稳定 `code` 的类型化失败；`retry: false` 让任务中心一次落失败。 */
class BreakdownWorkerError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "BreakdownWorkerError";
  }
}

/** 可重试的类型化失败（不带 `retry` 字段，任务中心按普通异常重试）。 */
class BreakdownRetryableError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BreakdownRetryableError";
  }
}

function breakdownDir(breakdownId: string, sub: string): string {
  return resolveDataPath(`storage/intermediate/breakdowns/${breakdownId}/${sub}`);
}

function breakdownRef(breakdownId: string, sub: string): string {
  return `storage/intermediate/breakdowns/${breakdownId}/${sub}`;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("aborted", "AbortError");
}

/** 命令失败结果转成异常：任务过期不重试，其余当作可重试。 */
function unwrap<T>(result: DomainResult<T>): T {
  if (result.ok) return result.value;
  const code =
    (result as { details?: { code?: string } }).details?.code ?? "breakdown_write_failed";
  if (code === "task_superseded" || code === "breakdown_not_found") {
    throw new BreakdownWorkerError(
      code === "task_superseded" ? "breakdown_task_superseded" : "breakdown_not_found",
    );
  }
  throw new BreakdownRetryableError(code);
}

/**
 * 运行一次拉片画面任务。任何退出路径（完成 / 失败 / 取消）都不留 `work/` 以外的半成品；
 * 取消与不可重试失败会立刻清 `work/`，可重试失败保留以便同一任务续跑复用。
 */
export async function runReferenceBreakdown(
  db: MuvkaDb,
  task: ReferenceBreakdownTask,
  signal: AbortSignal,
  deps: ReferenceBreakdownDeps = {},
): Promise<void> {
  const target = task.relatedObject;
  if (target?.kind !== "reference_breakdown") throw new BreakdownWorkerError("breakdown_not_found");
  const breakdownId = target.id;
  const ids = { projectId: task.projectId, breakdownId, expectedTaskId: task.id };
  try {
    await pipeline(db, task, signal, deps, ids);
  } catch (error) {
    if (signal.aborted || error instanceof BreakdownWorkerError) {
      rmSync(breakdownDir(breakdownId, "work"), { recursive: true, force: true });
    }
    throw error;
  }
}

type Ids = { projectId: string; breakdownId: string; expectedTaskId: string };

function loadRow(db: MuvkaDb, breakdownId: string) {
  return db.select().from(referenceBreakdowns).where(eq(referenceBreakdowns.id, breakdownId)).get();
}

function loadShots(db: MuvkaDb, breakdownId: string) {
  return db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, breakdownId))
    .orderBy(asc(referenceBreakdownShots.ord))
    .all();
}

async function pipeline(
  db: MuvkaDb,
  task: ReferenceBreakdownTask,
  signal: AbortSignal,
  deps: ReferenceBreakdownDeps,
  ids: Ids,
): Promise<void> {
  const { breakdownId } = ids;
  // `hostRecovery` 续跑与普通重试同源：下面每一步都先重读 checkpoint，天然从首个未完成单元续。
  // 1. 开工：任务已被取代则不写任何状态。
  const started = unwrap(markBreakdownRunning(db, ids));
  const params = BreakdownParamsSchema.parse(started.breakdown.params);

  // 2. 探测。
  const sourcePath = resolveSourcePath(db, started.breakdown.sourceMediaVersionId);
  const probe = deps.probe ?? probeDeliveryMedia;
  const probed = await probe({ mediaPath: sourcePath, signal });
  throwIfAborted(signal);
  if (probed.status !== "available") {
    if (probed.status === "unknown") {
      throw new BreakdownRetryableError("breakdown_source_unreadable");
    }
    throw new BreakdownWorkerError(
      probed.error.code === "media_unavailable" ? "breakdown_source_missing" : "ffmpeg_not_found",
    );
  }
  const media = probed.facts;
  if (!media.video.present) throw new BreakdownWorkerError("breakdown_source_no_video");
  const durationMs = Math.round((media.durationSec ?? 0) * 1000);
  if (durationMs <= 0) throw new BreakdownRetryableError("breakdown_source_unreadable");
  if (durationMs > BREAKDOWN_MAX_SOURCE_MS)
    throw new BreakdownWorkerError("breakdown_source_too_long");
  const hasAudio = media.audio.present;
  unwrap(
    recordBreakdownSourceFacts(db, {
      ...ids,
      facts: {
        durationMs,
        width: media.video.resolution?.width ?? 0,
        height: media.video.resolution?.height ?? 0,
        fps: media.video.framesPerSecond ?? 0,
        hasAudio,
      },
    }),
  );

  // 3. 分段扫描：配方一致且已完成的段跳过。
  const planned = planBreakdownSegments(durationMs);
  const scan = deps.scan ?? scanSceneScores;
  const workDir = breakdownDir(breakdownId, "work");
  for (const segment of planned) {
    throwIfAborted(signal);
    if (segmentDone(db, breakdownId, segment.index)) continue;
    const candidates = await scan({
      sourcePath,
      startMs: segment.startMs,
      endMs: segment.endMs,
      prerollMs: BREAKDOWN_PREROLL_MS,
      prefilter: SCENE_PREFILTER,
      workDir,
      signal,
    });
    unwrap(
      recordBreakdownSegmentScan(db, {
        ...ids,
        recipeVersion: BREAKDOWN_SCAN_RECIPE_VERSION,
        planned,
        segmentIndex: segment.index,
        candidates,
      }),
    );
  }

  // 4. 切分并物化镜头（同切点跳过）。
  const checkpoint = loadRow(db, breakdownId)?.scanCheckpoint as {
    segments?: { candidates: SceneCandidate[] }[];
  } | null;
  const candidates = (checkpoint?.segments ?? []).flatMap((segment) => segment.candidates);
  const detected = detectShotBoundaries({
    candidates,
    durationMs,
    threshold: params.sceneThreshold,
    minShotMs: params.minShotMs,
  });
  const drafts: BreakdownShotDraft[] = detected.map((shot) => ({
    startMs: shot.startMs,
    endMs: shot.endMs,
    cutScore: shot.cutScore,
  }));
  unwrap(materializeBreakdownShots(db, { ...ids, shots: drafts }));

  // 5. 台词决定。
  decideDialogue(db, deps, ids, { hasAudio, durationMs, detected });

  // 6. 代表帧。
  throwIfAborted(signal);
  await extractKeyframes(db, deps, signal, ids, sourcePath);

  // 7. 视觉。
  const visionState = await runVision(db, deps, signal, ids, sourcePath, params.vision);

  // 8. 节奏小结与收尾。
  const finalShots = loadShots(db, breakdownId);
  const stats = rhythmStats(
    finalShots.map((shot) => {
      const vision = shot.vision as { shotSize?: string; cameraMovement?: string } | null;
      return {
        startMs: shot.startMs,
        endMs: shot.endMs,
        visionState: shot.visionState,
        ...(vision?.shotSize ? { shotSize: vision.shotSize } : {}),
        ...(vision?.cameraMovement ? { cameraMovement: vision.cameraMovement } : {}),
      };
    }),
  );
  unwrap(recordBreakdownRhythm(db, { ...ids, rhythm: { ...stats }, visionState }));
  unwrap(completeBreakdownPicture(db, ids));
}

function resolveSourcePath(db: MuvkaDb, versionId: string): string {
  const version = db
    .select({ dataRef: mediaAssetVersions.dataRef })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, versionId))
    .get();
  if (!version) throw new BreakdownWorkerError("breakdown_source_missing");
  let path: string;
  try {
    path = resolveDataPath(version.dataRef);
  } catch {
    throw new BreakdownWorkerError("breakdown_source_missing");
  }
  if (!existsSync(path)) throw new BreakdownWorkerError("breakdown_source_missing");
  return path;
}

function segmentDone(db: MuvkaDb, breakdownId: string, index: number): boolean {
  const stored = loadRow(db, breakdownId)?.scanCheckpoint as {
    recipeVersion?: string;
    segments?: { index: number; done: boolean }[];
  } | null;
  if (stored?.recipeVersion !== BREAKDOWN_SCAN_RECIPE_VERSION) return false;
  return stored.segments?.find((segment) => segment.index === index)?.done === true;
}

/** D-811：只在尚未决定过台词（`not_started`）时决定；已 pending / recognized 等状态不动，保证重试幂等。 */
function decideDialogue(
  db: MuvkaDb,
  deps: ReferenceBreakdownDeps,
  ids: Ids,
  input: { hasAudio: boolean; durationMs: number; detected: { startMs: number }[] },
): void {
  const current = loadRow(db, ids.breakdownId)?.dialogue as { state: string; reason?: string };
  if (current.state !== "unrecognized" || current.reason !== "not_started") return;
  const set = (dialogue: Parameters<typeof setBreakdownDialogue>[1]["dialogue"]) =>
    unwrap(
      setBreakdownDialogue(db, {
        projectId: ids.projectId,
        breakdownId: ids.breakdownId,
        dialogue,
      }),
    );
  if (!input.hasAudio) {
    set({ state: "no_audio" });
    return;
  }
  const transcription = deps.transcription?.resolve(db, ids.projectId) ?? null;
  if (!deps.transcription || !transcription) {
    set({ state: "unrecognized", reason: "transcription_provider_missing" });
    return;
  }
  const chunks: TranscriptChunk[] = planTranscriptionChunks({
    durationMs: input.durationMs,
    responseShape: transcription.responseShape,
    shotBoundariesMs: input.detected.map((shot) => shot.startMs).filter((ms) => ms > 0),
  }).map((chunk) => ({ ...chunk, done: false, lines: [] }));
  const created = deps.transcription.createTask({
    projectId: ids.projectId,
    breakdownId: ids.breakdownId,
    modelRef: transcription.modelRef,
  });
  // 先写 pending 再让出控制权：识别任务启动时必须已能读到全部规划块。
  set({ state: "pending", taskId: created.id, chunks });
}

async function extractKeyframes(
  db: MuvkaDb,
  deps: ReferenceBreakdownDeps,
  signal: AbortSignal,
  ids: Ids,
  sourcePath: string,
): Promise<void> {
  const extract = deps.extractFrames ?? extractFramesAt;
  const todo = loadShots(db, ids.breakdownId).filter((shot) => !shot.keyframeRef);
  for (let i = 0; i < todo.length; i += FRAME_BATCH_SHOTS) {
    throwIfAborted(signal);
    const batch = todo.slice(i, i + FRAME_BATCH_SHOTS);
    const frames = batch.map((shot) => ({
      atMs: Math.floor((shot.startMs + shot.endMs) / 2),
      outputPath: resolveDataPath(breakdownRef(ids.breakdownId, `frames/${shot.ord}.jpg`)),
    }));
    await extract({ sourcePath, frames, maxLongEdgePx: FRAME_LONG_EDGE_PX, signal });
    for (const shot of batch) {
      unwrap(
        recordShotKeyframe(db, {
          ...ids,
          shotId: shot.id,
          keyframeRef: breakdownRef(ids.breakdownId, `frames/${shot.ord}.jpg`),
        }),
      );
    }
  }
}

/** 返回拉片整体视觉状态；只有开启视觉且模型可用时才逐镜分析。 */
async function runVision(
  db: MuvkaDb,
  deps: ReferenceBreakdownDeps,
  signal: AbortSignal,
  ids: Ids,
  sourcePath: string,
  requested: boolean,
): Promise<"not_requested" | "unavailable" | "done" | "partial"> {
  if (!requested) return "not_requested";
  const resolution = deps.vision
    ? (deps.vision.resolveModel ?? resolveBreakdownVisionModel)(db, ids.projectId)
    : ({ state: "unavailable", reason: "no_text_model" } as const);
  const pending = loadShots(db, ids.breakdownId).filter((shot) => shot.visionState === "pending");
  if (resolution.state === "unavailable" || !deps.vision) {
    for (const shot of pending) {
      unwrap(recordShotVision(db, { ...ids, shotId: shot.id, visionState: "unavailable" }));
    }
    return "unavailable";
  }
  unwrap(
    freezeBreakdownVisionModel(db, {
      ...ids,
      modelRef: `${resolution.providerId}::${resolution.modelName}`,
    }),
  );
  const analyzer = deps.vision.createAnalyzer({
    modelName: resolution.modelName,
    providerId: resolution.providerId,
    signal,
  });
  const extract = deps.extractFrames ?? extractFramesAt;
  const workSub = (shot: { ord: number }, tag: string) =>
    resolveDataPath(breakdownRef(ids.breakdownId, `work/edge-${shot.ord}-${tag}.jpg`));

  // 超出视觉上限的镜头直接跳过，其余补抽 15% / 85% 边帧后逐镜分析。
  const analyzable = pending.filter((shot) => shot.ord < BREAKDOWN_MAX_VISION_SHOTS);
  for (const shot of pending.filter((s) => s.ord >= BREAKDOWN_MAX_VISION_SHOTS)) {
    unwrap(recordShotVision(db, { ...ids, shotId: shot.id, visionState: "skipped_limit" }));
  }
  mkdirSync(breakdownDir(ids.breakdownId, "work"), { recursive: true });
  const edgeFrames = analyzable.flatMap((shot) => {
    const length = shot.endMs - shot.startMs;
    return [
      { atMs: shot.startMs + Math.floor(length * 0.15), outputPath: workSub(shot, "a") },
      { atMs: shot.startMs + Math.floor(length * 0.85), outputPath: workSub(shot, "b") },
    ];
  });
  throwIfAborted(signal);
  await extract({ sourcePath, frames: edgeFrames, maxLongEdgePx: FRAME_LONG_EDGE_PX, signal });

  const results = await analyzeBreakdownShots({
    shots: analyzable.map((shot) => ({
      shotId: shot.id,
      durationMs: shot.endMs - shot.startMs,
      framePaths: [
        workSub(shot, "a"),
        resolveDataPath(shot.keyframeRef as string),
        workSub(shot, "b"),
      ],
    })),
    analyze: analyzer,
    abortSignal: signal,
  });
  for (const result of results.shots) {
    unwrap(
      recordShotVision(db, {
        ...ids,
        shotId: result.shotId,
        visionState:
          result.state === "done"
            ? "done"
            : result.state === "skipped_limit"
              ? "skipped_limit"
              : "failed",
        vision: result.vision,
      }),
    );
  }
  const all = loadShots(db, ids.breakdownId);
  return all.every((shot) => shot.visionState === "done") ? "done" : "partial";
}
