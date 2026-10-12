/**
 * 成片装配 worker（D-505～D-512）：`delivery_assembly` 任务的两个变体。
 *
 * - `episode`：对一集每条轨 {@link deriveTrackMaster} 衍生交付画框的轨成片 → `previewDeliveryTimeline`（三层音频计划冻结）
 *   → `startDeliveryTimeline` → {@link composeDeliveryTimeline} 合片（裁剪、三层混音、软字幕内封 + 外挂 srt + 署名）
 *   → 出厂门禁（`evaluateAndRecordDeliveryGate`，响度 / 真峰值 / 24 fps / 字幕 cue）→ 完成。
 * - `series`：成员是各集已出厂成片，`buildSeriesCompilationFfmpegArgs` 一次 concat（集间过渡）、必要时补一次静态增益、
 *   合并字幕与署名、写合集产物，再对合集做出厂门禁。
 *
 * 语义：装配成功 ≠ 可交付。任务在产物落盘并记下门禁结论后即 `succeeded`；出厂门禁 `fail` / `unchecked` 只体现在门禁 run 上，
 * 合集与导出据此拒绝该成片。草稿装配（U-2）的时间线键带 `draft`，永不进合集与导出。
 * 取消与失败：`signal` 一路透传到 ffmpeg；取消时删除半成品与外挂文件，时间线 / 合集落 `cancelled`；已完成的轨成片保留。
 * 失败码全部 `retry: false`（业务重试 = 再次调用装配入口）：`assembly_blocked:<原因>`、`assembly_source_changed`、
 * `track_master_failed:<码>`、`track_master_gate_failed:<轨>`、`timeline_*`、`series_*`。
 * 不触碰账本：本文件不调用 `billedMediaDispatch` / `withCreditCharge`。
 */
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type MarkArtLandDb,
  deliveryGateRuns,
  materializeForProvider,
  mediaCandidates,
  resolveDataPath,
  scriptEpisodes,
  toDataRef,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { OperationContext } from "./dataObjects/contracts";
import { assemblyAllowed, episodeTimelineKey } from "./deliveryAssemblyEntry";
import { type AssemblyReadinessDeps, deliveryAssemblyReadiness } from "./deliveryAssemblyReadiness";
import { buildDeliveryMix } from "./deliveryAudioMix";
import {
  cancelDeliveryCompilation,
  completeDeliveryCompilation,
  failDeliveryCompilation,
  markDeliveryCompilationRunning,
  readDeliveryCompilationForWorker,
} from "./deliveryCompilation";
import { DeliveryGateAssertionError, assertProjectDeliveryGate } from "./deliveryGateAssertion";
import { evaluateAndRecordDeliveryGate } from "./deliveryGateEvaluator";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { DELIVERY_ASPECT_RATIOS, deliveryProfileForAspect } from "./deliveryProfiles";
import { parseSrt, shiftCues } from "./deliverySubtitleCues";
import {
  type SubtitleCue,
  buildSrt,
  cancelDeliveryTimeline,
  completeDeliveryTimeline,
  failDeliveryTimeline,
  getDeliveryTimeline,
  markDeliveryTimelineRunning,
  previewDeliveryTimeline,
  readDeliveryTimelineForWorker,
  retryDeliveryTimeline,
  startDeliveryTimeline,
} from "./deliveryTimeline";
import { type TrackMasterDeps, deriveTrackMaster } from "./deliveryTrackMaster";
import {
  FfmpegAbortedError,
  SERIES_TARGET_LUFS,
  buildCompositeFfmpegArgs,
  buildSeriesCompilationFfmpegArgs,
  computeSeriesGainDb,
  runFfmpeg,
  seriesEpisodeOffsetsMs,
} from "./ffmpeg";
import { mediaCandidateBodyHash } from "./mediaCandidates";

export const DeliveryAssemblyPayloadSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("episode"),
    episodeId: z.string().trim().min(1),
    aspect: z.enum(DELIVERY_ASPECT_RATIOS),
    locale: z.string().trim().min(1),
    draft: z.boolean().default(false),
    sourceHash: z.string().trim().min(1),
  }),
  z.object({
    scope: z.literal("series"),
    compilationId: z.string().trim().min(1),
    aspect: z.enum(DELIVERY_ASPECT_RATIOS),
    locale: z.string().trim().min(1),
    sourceFingerprint: z.string().trim().min(1),
  }),
]);
export type DeliveryAssemblyPayload = z.infer<typeof DeliveryAssemblyPayloadSchema>;

/** 装配 worker 的类型化失败：`retry` 固定 false——每次重试都会重跑 ffmpeg 与门禁，业务重试走入口。 */
export class DeliveryAssemblyError extends Error {
  readonly retry = { retry: false as const };

  constructor(readonly code: string) {
    super(code);
    this.name = "DeliveryAssemblyError";
  }
}

/** 测试注入点：生产全部走默认实现。 */
export interface DeliveryAssemblyDeps {
  /** 合片 / 合集 / stem 预混的 ffmpeg 执行器；默认 {@link runFfmpeg}，取消经 `signal`。 */
  runFfmpeg?: (args: string[], options: { signal?: AbortSignal }) => Promise<unknown>;
  probe?: typeof probeDeliveryMedia;
  readiness?: AssemblyReadinessDeps;
  trackMaster?: Partial<TrackMasterDeps>;
  /** 对白预混时长探测（`buildDeliveryMix` 的注入点）。 */
  probeAudioDurationMs?: (absolutePath: string) => Promise<number>;
  /** 出厂门禁的探测注入点（含响度实测命令）。 */
  gateProbe?: Parameters<typeof evaluateAndRecordDeliveryGate>[2]["probe"];
  /** 出厂门禁评估器；默认 {@link evaluateAndRecordDeliveryGate}，测试可整个替换以避开真实探测。 */
  evaluateGate?: typeof evaluateAndRecordDeliveryGate;
}

function requireProfile(aspect: string) {
  const profile = deliveryProfileForAspect(aspect);
  if (!profile) throw new DeliveryAssemblyError("assembly_aspect_not_deliverable");
  return profile;
}

function contextForTask(task: TaskRow): OperationContext {
  return { projectId: task.projectId, actor: "worker", source: "task", operationId: task.id };
}

/** locale（如 `zh-CN`）→ ISO 639-2 三字母码，供 mp4 字幕流语言标记；认不出的不标。 */
function subtitleLanguage(locale: string): string | undefined {
  const map: Record<string, string> = { zh: "zho", en: "eng", ja: "jpn" };
  return map[locale.toLowerCase().split(/[-_]/)[0] ?? ""];
}

/** 把宿主路径去掉扩展名，作为外挂 srt / 署名清单的同名前缀。 */
function stripExtension(path: string): string {
  return path.replace(/\.[^./\\]+$/, "");
}

/** `final/` 下的输出绝对路径；库里存的是它的 data ref（相对、正斜杠）。 */
function finalOutputPath(relative: string): string {
  return resolveDataPath(`storage/final/${relative}`);
}

function asAborted(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error instanceof FfmpegAbortedError;
}

export async function runDeliveryAssembly(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  deps: DeliveryAssemblyDeps = {},
): Promise<void> {
  if (signal.aborted) throw new DeliveryAssemblyError("assembly_cancelled");
  const payload = DeliveryAssemblyPayloadSchema.safeParse(task.payload);
  if (!payload.success) throw new DeliveryAssemblyError("assembly_payload_invalid");
  if (payload.data.scope === "episode") {
    await assembleEpisode(db, task, signal, payload.data, deps);
  } else {
    await assembleSeries(db, task, signal, payload.data, deps);
  }
}

// ── 集成片（episode） ───────────────────────────────────────────────────────────

async function assembleEpisode(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  payload: Extract<DeliveryAssemblyPayload, { scope: "episode" }>,
  deps: DeliveryAssemblyDeps,
): Promise<void> {
  const context = contextForTask(task);
  const projectId = task.projectId;
  const readiness = await deliveryAssemblyReadiness(
    db,
    {
      projectId,
      scriptEpisodeId: payload.episodeId,
      aspect: payload.aspect,
      locale: payload.locale,
      draft: payload.draft,
    },
    deps.readiness,
  );
  if (!assemblyAllowed(readiness, payload.draft)) {
    const first =
      readiness.episodeBlockers[0] ?? readiness.tracks.flatMap((track) => track.blockers)[0];
    const firstDraft = readiness.tracks.flatMap((track) => track.draftOnly)[0];
    throw new DeliveryAssemblyError(`assembly_blocked:${first ?? firstDraft ?? "unknown"}`);
  }
  if (readiness.sourceHash !== payload.sourceHash) {
    throw new DeliveryAssemblyError("assembly_source_changed");
  }

  // 轨成片：逐条衍生（同源复用）并取门禁证据；取消时已完成的轨成片保留。
  const items: Parameters<typeof previewDeliveryTimeline>[2]["items"] = [];
  const probe = deps.probe ?? probeDeliveryMedia;
  for (const track of readiness.tracks) {
    if (signal.aborted) throw new DeliveryAssemblyError("assembly_cancelled");
    let master: Awaited<ReturnType<typeof deriveTrackMaster>>;
    try {
      master = await deriveTrackMaster(
        db,
        { projectId, trackId: track.trackId, aspect: payload.aspect, signal },
        deps.trackMaster,
      );
    } catch (error) {
      if (asAborted(error, signal)) throw new DeliveryAssemblyError("assembly_cancelled");
      throw error;
    }
    if (!master.ok) throw new DeliveryAssemblyError(`track_master_failed:${master.code}`);
    if (!master.selected || master.gateStatus !== "pass") {
      throw new DeliveryAssemblyError(`track_master_gate_failed:${track.trackId}`);
    }
    const measured = await probe({
      mediaPath: materializeForProvider(master.filePath),
      signal,
    });
    const durationSec = measured.status === "available" ? measured.facts.durationSec : null;
    if (!durationSec) throw new DeliveryAssemblyError("track_master_failed:unprobeable");
    items.push({
      scriptEpisodeId: payload.episodeId,
      videoTrackId: track.trackId,
      selectedCompositeId: master.candidateId,
      inMs: 0,
      outMs: Math.round(durationSec * 1000),
      transition: {},
      gateRunIds: [master.gateRunId],
    });
  }
  if (signal.aborted) throw new DeliveryAssemblyError("assembly_cancelled");

  const previewed = previewDeliveryTimeline(db, context, {
    timelineKey: episodeTimelineKey({
      episodeId: payload.episodeId,
      aspect: payload.aspect,
      locale: payload.locale,
      draft: payload.draft,
      sourceHash: readiness.sourceHash,
    }),
    aspectRatio: payload.aspect,
    locale: payload.locale,
    items,
  });
  if (!previewed.ok) throw new DeliveryAssemblyError(`timeline_preview_failed:${previewed.code}`);
  const timelineId = previewed.value.timeline.id;
  const status = previewed.value.effectiveStatus;
  if (status === "succeeded" && previewed.value.timeline.outputCandidateId) return;
  if (status === "stale") throw new DeliveryAssemblyError("timeline_stale");
  const started =
    status === "failed" || status === "cancelled"
      ? retryDeliveryTimeline(db, context, timelineId, task.id)
      : startDeliveryTimeline(db, context, timelineId, task.id);
  if (!started.ok) throw new DeliveryAssemblyError("timeline_not_runnable");

  const episode = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, payload.episodeId)))
    .get();
  const outputPath = finalOutputPath(
    `${projectId}/episodes/${episode?.episode ?? 0}-${payload.episodeId}/${timelineId}.mp4`,
  );
  const composed = await composeDeliveryTimeline(
    db,
    task,
    signal,
    { timelineId, outputPath, locale: payload.locale, draft: payload.draft },
    deps,
  );
  await recordOutputGate(db, task, signal, {
    candidateId: composed.outputCandidateId,
    outputPath,
    aspect: payload.aspect,
    cues: composed.cues,
    memberGateRunIds: items.flatMap((item) => item.gateRunIds),
    sourceFingerprint: previewed.value.timeline.sourceFingerprint,
    deps,
  });
}

/**
 * 合成一条交付时间线（D-508）：先确认可运行并置 running，再校验每个片段的所选合成结果与门禁证据，
 * 之后才跑 ffmpeg，最后在一个事务里写入合成 candidate（文件路径存 data ref）并把时间线推到 completed。
 *
 * 裁剪：按条目 `[inMs, outMs)` 取段（超出轨成片时长 → `timeline_trim_out_of_range`），stem 与字幕的时间零点按
 * `outMs - inMs` 累加。输出：成片 `.mp4`（软字幕内封）+ 外挂 `.srt` + 署名清单并列。
 * 幂等：已存在 succeeded 的输出候选时直接用它完成时间线，不重复拼片。
 * 取消 / 失败：时间线落 cancelled / failed 再抛；删除临时输出与本次写下的外挂文件。
 */
export async function composeDeliveryTimeline(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  input: { timelineId: string; outputPath: string; locale: string; draft?: boolean },
  deps: DeliveryAssemblyDeps = {},
): Promise<{ outputCandidateId: string; cues: SubtitleCue[] }> {
  const context = contextForTask(task);
  const run = deps.runFfmpeg ?? ((args, options) => runFfmpeg(args, options));
  const probe = deps.probe ?? probeDeliveryMedia;
  const workerRead = readDeliveryTimelineForWorker(db, task.projectId, input.timelineId, task.id);
  if (!workerRead.ok) throw new DeliveryAssemblyError("timeline_not_runnable");
  const running = markDeliveryTimelineRunning(db, context, input.timelineId, task.id);
  if (!running.ok) throw new DeliveryAssemblyError("timeline_not_runnable");

  const outputBase = stripExtension(input.outputPath);
  const srtPath = `${outputBase}.srt`;
  const creditsPath = `${outputBase}.sound-credits.txt`;
  const temporaryOutputPath = `${outputBase}.${task.id}.tmp.mp4`;
  const written: string[] = [];
  let mixCleanup: (() => void) | null = null;
  try {
    if (signal.aborted) throw new DeliveryAssemblyError("timeline_cancelled");

    const completed = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, task.projectId),
          eq(mediaCandidates.targetKind, "delivery_timeline"),
          eq(mediaCandidates.targetId, input.timelineId),
          eq(mediaCandidates.mediaKind, "video_composite"),
          eq(mediaCandidates.state, "succeeded"),
        ),
      )
      .orderBy(desc(mediaCandidates.createdAt), desc(mediaCandidates.id))
      .get();
    if (completed?.filePath) {
      const result = completeDeliveryTimeline(db, context, input.timelineId, task.id, completed.id);
      if (!result.ok) throw new DeliveryAssemblyError("timeline_complete_failed");
      return { outputCandidateId: completed.id, cues: readCuesBesideOutput(completed.filePath) };
    }

    const candidates = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, task.projectId),
          inArray(
            mediaCandidates.id,
            workerRead.value.items.map((item) => item.selectedCompositeId),
          ),
        ),
      )
      .all();
    const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    const segments: Parameters<typeof buildCompositeFfmpegArgs>[0]["segments"] = [];
    for (const item of workerRead.value.items) {
      const candidate = candidatesById.get(item.selectedCompositeId);
      if (!candidate?.filePath || candidate.state !== "succeeded") {
        throw new DeliveryAssemblyError("timeline_segment_unavailable");
      }
      const path = materializeForProvider(candidate.filePath);
      const measured = await probe({ mediaPath: path, signal });
      const sourceMs =
        measured.status === "available" && measured.facts.durationSec
          ? measured.facts.durationSec * 1000
          : null;
      // 允许一帧（约 42 ms）的探测取整误差。
      if (sourceMs !== null && item.outMs > sourceMs + 50) {
        throw new DeliveryAssemblyError("timeline_trim_out_of_range");
      }
      // 轨成片已去模型音轨：片段用等长静音占位，成片的声音只来自三层 stem。
      segments.push({
        path,
        kind: "cg",
        hasAudio: false,
        durationSec: (item.outMs - item.inMs) / 1000,
        trimInMs: item.inMs,
        trimOutMs: item.outMs,
      });
    }

    for (const item of workerRead.value.items) {
      if (item.gateRunIds.length === 0) {
        throw new DeliveryAssemblyError("timeline_gate_evidence_missing");
      }
      const gates = db
        .select()
        .from(deliveryGateRuns)
        .where(
          and(
            eq(deliveryGateRuns.projectId, task.projectId),
            inArray(deliveryGateRuns.id, item.gateRunIds),
          ),
        )
        .all();
      if (gates.length !== item.gateRunIds.length) {
        throw new DeliveryAssemblyError("timeline_gate_evidence_missing");
      }
      for (const gate of gates) {
        try {
          const assertion = assertProjectDeliveryGate(db, context, {
            target: "delivery_asset",
            candidateKind: gate.candidateKind,
            candidateId: gate.candidateId,
            policyVersion: gate.policyVersion,
            sourceFingerprint: gate.sourceFingerprint,
            workflowTargetObjectIds: [item.videoTrackId],
          });
          if (!assertion.allowed) {
            throw new DeliveryAssemblyError(`timeline_gate_${assertion.reasons.join("_")}`);
          }
        } catch (error) {
          if (error instanceof DeliveryGateAssertionError) {
            throw new DeliveryAssemblyError(
              `timeline_gate_${error.evaluation.reasons.join("_") || "rejected"}`,
            );
          }
          throw error;
        }
      }
    }

    // 分层音频（D-309 / D-417 / D-418）：stem 按冻结的 audio 与 TTS 产物预混，时间零点以 `outMs - inMs` 累加。
    let cursorMs = 0;
    const mix = await buildDeliveryMix(
      db,
      task.projectId,
      workerRead.value.items.map((item) => {
        const durationMs = item.outMs - item.inMs;
        const placed = { videoTrackId: item.videoTrackId, startMs: cursorMs, durationMs };
        cursorMs += durationMs;
        return { ...placed, audio: item.audio };
      }),
      cursorMs,
      () => mkdtempSync(join(tmpdir(), "markartland-mix-")),
      {
        runFfmpeg: (args) => run(args, { signal }),
        ...(deps.probeAudioDurationMs ? { probeDurationMs: deps.probeAudioDurationMs } : {}),
      },
    );
    mixCleanup = mix.cleanup;

    mkdirSync(dirname(input.outputPath), { recursive: true });
    if (mix.srt) {
      await writeFile(srtPath, mix.srt, "utf8");
      written.push(srtPath);
    }
    if (mix.attribution) {
      await writeFile(creditsPath, mix.attribution, "utf8");
      written.push(creditsPath);
    }
    const layered = Object.keys(mix.stems).length > 0;
    await run(
      buildCompositeFfmpegArgs({
        segments,
        outputPath: temporaryOutputPath,
        ...(layered ? { stems: mix.stems } : {}),
        ...(mix.srt
          ? { subtitle: { path: srtPath, language: subtitleLanguage(input.locale) } }
          : {}),
      }),
      { signal },
    );
    if (signal.aborted) throw new DeliveryAssemblyError("timeline_cancelled");
    await rename(temporaryOutputPath, input.outputPath);
    if (signal.aborted) throw new DeliveryAssemblyError("timeline_cancelled");

    const candidate = {
      id: newId("dtc"),
      projectId: task.projectId,
      targetKind: "delivery_timeline",
      targetId: input.timelineId,
      mediaKind: "video_composite",
      filePath: toDataRef(input.outputPath),
      state: "succeeded",
      errorReason: null,
      prompt: null,
      model: null,
      generationSnapshotRef: JSON.stringify({
        kind: "delivery_assembly",
        draft: input.draft === true,
        locale: input.locale,
        timelineId: input.timelineId,
        // 没有任何 stem（无台词 / 环境 / 配乐）：成片声轨整段静音，只警示，不阻断（QA 展示用）。
        ...(layered ? {} : { warnings: ["episode_mix_silent"] }),
      }),
      inputFingerprint: workerRead.value.timeline.sourceFingerprint,
      selected: false,
      selectedAt: null,
      createdAt: now(),
    };
    // 产物与时间线完成写在同一事务里，避免留下「有产物、时间线未完成」的行。
    db.transaction((tx) => {
      tx.insert(mediaCandidates).values(candidate).run();
      const result = completeDeliveryTimeline(
        tx as unknown as MarkArtLandDb,
        context,
        input.timelineId,
        task.id,
        candidate.id,
      );
      if (!result.ok) throw new DeliveryAssemblyError("timeline_complete_failed");
    });
    return { outputCandidateId: candidate.id, cues: mix.cues };
  } catch (error) {
    await rm(temporaryOutputPath, { force: true });
    if (asAborted(error, signal) || timelineFailureCode(error) === "timeline_cancelled") {
      for (const file of written) await rm(file, { force: true });
      const cancelled = cancelDeliveryTimeline(db, context, input.timelineId);
      if (!cancelled.ok) throw new DeliveryAssemblyError("timeline_cancel_failed");
      throw new DeliveryAssemblyError("timeline_cancelled");
    }
    for (const file of written) await rm(file, { force: true });
    const failed = failDeliveryTimeline(
      db,
      context,
      input.timelineId,
      task.id,
      timelineFailureCode(error),
    );
    if (!failed.ok) throw new DeliveryAssemblyError("timeline_fail_transition_failed");
    throw error;
  } finally {
    mixCleanup?.();
  }
}

function timelineFailureCode(error: unknown): string {
  if (error instanceof DeliveryAssemblyError) return error.code;
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "timeline_compose_failed";
}

function readCues(srtPath: string): SubtitleCue[] {
  try {
    return parseSrt(readFileSync(srtPath, "utf8"));
  } catch {
    return [];
  }
}

/** 读成片同名外挂 srt（成片以 data ref 存库）；读不到当作没有字幕。 */
function readCuesBesideOutput(outputRef: string): SubtitleCue[] {
  try {
    return readCues(`${stripExtension(materializeForProvider(outputRef))}.srt`);
  } catch {
    return [];
  }
}

/**
 * 集成片出厂门禁（D-512，不新建门）：HD 规格（分辨率 / 24 fps / aac 双声道 / 实测响度与真峰值 / 字幕 cue）+ 成员轨成片门禁继承。
 * 结论只写进门禁 run，不影响任务成败；合集与导出读这个 run。
 */
async function recordOutputGate(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  input: {
    candidateId: string;
    outputPath: string;
    aspect: (typeof DELIVERY_ASPECT_RATIOS)[number];
    cues: readonly SubtitleCue[];
    memberGateRunIds: readonly string[];
    sourceFingerprint: string;
    deps: DeliveryAssemblyDeps;
  },
): Promise<void> {
  const runs = input.memberGateRunIds.length
    ? db
        .select({ id: deliveryGateRuns.id, status: deliveryGateRuns.status })
        .from(deliveryGateRuns)
        .where(
          and(
            eq(deliveryGateRuns.projectId, task.projectId),
            inArray(deliveryGateRuns.id, [...input.memberGateRunIds]),
          ),
        )
        .all()
    : [];
  const allPass =
    runs.length === input.memberGateRunIds.length && runs.every((r) => r.status === "pass");
  const bodyHash = mediaCandidateBodyHash({ filePath: toDataRef(input.outputPath) });
  const result = await (input.deps.evaluateGate ?? evaluateAndRecordDeliveryGate)(
    db,
    contextForTask(task),
    {
      candidateKind: "media_candidate",
      candidateId: input.candidateId,
      sourceFingerprint: `${input.sourceFingerprint}:${bodyHash ?? "unhashed"}`,
      mediaPath: input.outputPath,
      profile: requireProfile(input.aspect).spec,
      subtitleCues: input.cues.map((cue) => ({
        startSec: cue.startMs / 1000,
        endSec: cue.endMs / 1000,
      })),
      visualPolicy: "inherited_from_source",
      sourceSelection: {
        status: allPass ? "pass" : "fail",
        ruleSource: "deliveryAssembly.member_track_masters",
        expected: { memberGateRuns: input.memberGateRunIds.length, status: "pass" },
        actual: {
          memberGateRunIds: input.memberGateRunIds,
          passed: runs.filter((r) => r.status === "pass").length,
        },
      },
      probe: { signal, ...input.deps.gateProbe },
    },
  );
  if (!result.ok) throw new DeliveryAssemblyError("output_gate_record_failed");
}

// ── 全片合集（series） ──────────────────────────────────────────────────────────

async function assembleSeries(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  payload: Extract<DeliveryAssemblyPayload, { scope: "series" }>,
  deps: DeliveryAssemblyDeps,
): Promise<void> {
  const context = contextForTask(task);
  const run = deps.runFfmpeg ?? ((args, options) => runFfmpeg(args, options));
  const probe = deps.probe ?? probeDeliveryMedia;
  const read = readDeliveryCompilationForWorker(db, task.projectId, payload.compilationId, task.id);
  if (!read.ok) throw new DeliveryAssemblyError("compilation_not_runnable");
  const running = markDeliveryCompilationRunning(db, context, payload.compilationId, task.id);
  if (!running.ok) throw new DeliveryAssemblyError("compilation_not_runnable");

  const outputPath = finalOutputPath(`${task.projectId}/series/${payload.compilationId}.mp4`);
  const outputBase = stripExtension(outputPath);
  const srtPath = `${outputBase}.srt`;
  const creditsPath = `${outputBase}.sound-credits.txt`;
  const firstPass = `${outputBase}.${task.id}.pass1.tmp.mp4`;
  const secondPass = `${outputBase}.${task.id}.tmp.mp4`;
  const written: string[] = [];
  try {
    if (signal.aborted) throw new DeliveryAssemblyError("compilation_cancelled");
    const members = read.value.members;
    const episodes: Array<{ path: string; durationSec: number; srt: string; credits: string }> = [];
    for (const member of members) {
      const candidate = db
        .select()
        .from(mediaCandidates)
        .where(
          and(
            eq(mediaCandidates.projectId, task.projectId),
            eq(mediaCandidates.id, member.outputCandidateId),
          ),
        )
        .get();
      if (!candidate?.filePath || candidate.state !== "succeeded") {
        throw new DeliveryAssemblyError("series_member_unavailable");
      }
      const gate = db
        .select()
        .from(deliveryGateRuns)
        .where(eq(deliveryGateRuns.id, member.outputGateRunId))
        .get();
      if (!gate) throw new DeliveryAssemblyError("series_member_gate_missing");
      try {
        const assertion = assertProjectDeliveryGate(db, context, {
          target: "delivery_asset",
          candidateKind: gate.candidateKind,
          candidateId: gate.candidateId,
          policyVersion: gate.policyVersion,
          sourceFingerprint: gate.sourceFingerprint,
          workflowTargetObjectIds: [member.scriptEpisodeId],
        });
        if (!assertion.allowed) {
          throw new DeliveryAssemblyError(`series_gate_${assertion.reasons.join("_")}`);
        }
      } catch (error) {
        if (error instanceof DeliveryGateAssertionError) {
          throw new DeliveryAssemblyError(
            `series_gate_${error.evaluation.reasons.join("_") || "rejected"}`,
          );
        }
        throw error;
      }
      const timeline = getDeliveryTimeline(db, context, member.timelineId);
      if (timeline.ok && timeline.value.timeline.timelineKey.includes(":draft:")) {
        throw new DeliveryAssemblyError("series_member_draft");
      }
      const path = materializeForProvider(candidate.filePath);
      const measured = await probe({ mediaPath: path, signal });
      const durationSec = measured.status === "available" ? measured.facts.durationSec : null;
      if (!durationSec) throw new DeliveryAssemblyError("series_member_unprobeable");
      const base = stripExtension(path);
      episodes.push({
        path,
        durationSec,
        srt: `${base}.srt`,
        credits: `${base}.sound-credits.txt`,
      });
    }

    // 字幕：各集 srt 按各集在合集时间线上的起点平移后合并。
    const offsets = seriesEpisodeOffsetsMs(
      episodes.map((episode) => Math.round(episode.durationSec * 1000)),
    );
    const cues = episodes.flatMap((episode, index) =>
      shiftCues(readCues(episode.srt), offsets[index] ?? 0),
    );
    const mergedSrt = buildSrt(cues);
    mkdirSync(dirname(outputPath), { recursive: true });
    if (mergedSrt) {
      await writeFile(srtPath, mergedSrt, "utf8");
      written.push(srtPath);
    }
    const credits = mergeCredits(episodes.map((episode) => safeRead(episode.credits)));
    if (credits) {
      await writeFile(creditsPath, credits, "utf8");
      written.push(creditsPath);
    }

    const frame = requireProfile(payload.aspect).resolution;
    const language = subtitleLanguage(payload.locale);
    const build = (gainDb: number | undefined, out: string) =>
      buildSeriesCompilationFfmpegArgs({
        episodes: episodes.map((episode) => ({
          path: episode.path,
          durationSec: episode.durationSec,
        })),
        frame,
        outputPath: out,
        ...(gainDb !== undefined ? { gainDb } : {}),
        ...(mergedSrt ? { subtitle: { path: srtPath, language } } : {}),
      });

    // 一次 concat；整体响度偏离目标超过 1 LU 才补一次静态增益（不做第二次 loudnorm，D-511）。
    await run(build(undefined, firstPass), { signal });
    const first = await probe({ mediaPath: firstPass, measureLoudness: true, signal });
    const measuredLufs =
      first.status === "available" ? first.facts.audio.loudness.integratedLufs : null;
    let finalPass = firstPass;
    let truePeak = first.status === "available" ? first.facts.audio.loudness.truePeak : null;
    const gainDb = (() => {
      try {
        return computeSeriesGainDb(measuredLufs, SERIES_TARGET_LUFS);
      } catch {
        throw new DeliveryAssemblyError("series_loudness_unmeasured");
      }
    })();
    if (gainDb !== 0) {
      await run(build(gainDb, secondPass), { signal });
      const second = await probe({ mediaPath: secondPass, measureLoudness: true, signal });
      truePeak = second.status === "available" ? second.facts.audio.loudness.truePeak : null;
      finalPass = secondPass;
      await rm(firstPass, { force: true });
    }
    if (truePeak !== null && truePeak > -1) {
      throw new DeliveryAssemblyError("series_true_peak_exceeded");
    }
    if (signal.aborted) throw new DeliveryAssemblyError("compilation_cancelled");
    await rename(finalPass, outputPath);

    const completed = completeDeliveryCompilation(
      db,
      context,
      payload.compilationId,
      task.id,
      toDataRef(outputPath),
    );
    if (!completed.ok) throw new DeliveryAssemblyError("compilation_complete_failed");
    const outputCandidateId = completed.value.compilation.outputCandidateId;
    if (outputCandidateId) {
      const bodyHash = mediaCandidateBodyHash({ filePath: toDataRef(outputPath) });
      const gate = await (deps.evaluateGate ?? evaluateAndRecordDeliveryGate)(db, context, {
        candidateKind: "media_candidate",
        candidateId: outputCandidateId,
        sourceFingerprint: `${completed.value.compilation.sourceFingerprint}:${bodyHash ?? "unhashed"}`,
        mediaPath: outputPath,
        profile: requireProfile(payload.aspect).spec,
        subtitleCues: cues.map((cue) => ({
          startSec: cue.startMs / 1000,
          endSec: cue.endMs / 1000,
        })),
        visualPolicy: "inherited_from_source",
        sourceSelection: {
          status: "pass",
          ruleSource: "deliveryAssembly.member_episode_gates",
          expected: { memberGateRuns: members.length, status: "pass" },
          actual: { memberGateRunIds: members.map((member) => member.outputGateRunId) },
        },
        probe: { signal, ...deps.gateProbe },
      });
      if (!gate.ok) throw new DeliveryAssemblyError("output_gate_record_failed");
    }
  } catch (error) {
    await rm(firstPass, { force: true });
    await rm(secondPass, { force: true });
    for (const file of written) await rm(file, { force: true });
    if (
      asAborted(error, signal) ||
      (error instanceof DeliveryAssemblyError && error.code === "compilation_cancelled")
    ) {
      const cancelled = cancelDeliveryCompilation(db, context, payload.compilationId);
      if (!cancelled.ok) throw new DeliveryAssemblyError("compilation_cancel_failed");
      throw new DeliveryAssemblyError("compilation_cancelled");
    }
    const code = timelineFailureCode(error);
    const failed = failDeliveryCompilation(db, context, payload.compilationId, task.id, code);
    if (!failed.ok) throw new DeliveryAssemblyError("compilation_fail_transition_failed");
    throw error;
  }
}

function safeRead(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** 合并各集署名清单：去掉各集重复的 `Sound credits` 标题与条目，保持首次出现顺序。 */
function mergeCredits(parts: readonly string[]): string {
  const lines: string[] = [];
  for (const part of parts) {
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith("- ") && !lines.includes(line)) lines.push(line);
    }
  }
  return lines.length > 0 ? `Sound credits\n\n${lines.join("\n")}\n` : "";
}
