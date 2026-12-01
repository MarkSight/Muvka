/**
 * 配音剪辑（D-1214～D-1220）：分镜对白音频的逐句 / 整段剪辑，校验与执行共用一份事实判定。
 *
 * 数据通道：路由 → {@link planAudioEdit}（同步事实校验）→ 任务中心 `audio_candidate_edit` →
 * {@link runAudioCandidateEdit}（再校验、本地渲染、一个外层事务登记候选）。
 * 边界：只写 `media_candidates` 的音频候选行与 `audio/edit-<taskId>/` 下的文件；从不自动选中，
 * 选用走既有选中路由。句轴的唯一事实仍是「选中预混 → 句轴任务 id → 同任务逐句指纹」，
 * 剪辑任务写下全部句，所以选中剪辑预混后字幕与对白 stem 自动对齐新句轴。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  materializeForProvider,
  mediaCandidates,
  storyboards,
  toDataRef,
} from "@muvka/db";
import {
  AUDIO_EDIT_MAX_SOURCE_MS,
  AUDIO_EDIT_MIN_OUTPUT_MS,
  AUDIO_EDIT_SAMPLE_RATE_HZ,
  type AudioDerivationKind,
  type AudioEditBody,
  type AudioEditRequest,
  type AudioEditSpec,
  AudioEditSpecSchema,
  audioEditDerivation,
  audioEditHash,
  expectedOutputSamples,
  resolveSpeedFactor,
} from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { and, desc, eq, like } from "drizzle-orm";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { type AudioEditSegment, buildAudioEditFfmpegArgs, runFfmpeg } from "./ffmpeg";
import { recordDerivedMediaCandidate, recordMediaCandidate } from "./mediaCandidates";
import { buildDialoguePremixFfmpegArgs, layoutDialogueLines } from "./shotDialoguePremix";
import {
  type ShotDialogueLineCandidate,
  type ShotDialogueLineFact,
  TTS_LINE_FINGERPRINT_PREFIX,
  decodeTtsLineFingerprint,
  dialogueTaskIdOfMix,
  encodeTtsLineFingerprint,
  listStoryboardAudioRoles,
  loadShotDialogueLineCandidates,
} from "./shotDialogueTimeline";
import { storageRoot } from "./storage";

/** 片段边缘防爆音淡入淡出的样本数（5 ms @ 48 kHz）。 */
const EDGE_FADE_SAMPLES = 240;
/** 换算毫秒到样本的系数；整数，换算无舍入。 */
const SAMPLES_PER_MS = AUDIO_EDIT_SAMPLE_RATE_HZ / 1000;
/** 变速渲染的时长容差；倍率为 1 时只容许 ffprobe 毫秒取整的 1 ms 误差。 */
const SPEED_TOLERANCE = 0.01;
/** 每句的候选条「换取」列表上限。 */
const MAX_TAKES = 8;

/** 剪辑错误码对应的 HTTP 状态；校验类错误码在路由与 worker 里共用。 */
const ERROR_STATUS = {
  not_found: 404,
  audio_edit_payload_invalid: 400,
  audio_edit_source_not_ready: 409,
  audio_edit_lines_unavailable: 409,
  audio_edit_use_lines_mode: 409,
  audio_too_long: 413,
  audio_edit_source_mismatch: 422,
  audio_edit_range_out_of_bounds: 422,
  audio_edit_output_too_short: 422,
  audio_edit_line_unknown: 422,
  audio_edit_noop: 422,
  audio_edit_fit_out_of_range: 422,
  audio_edit_duration_mismatch: 500,
} as const;

export type AudioEditErrorCode = keyof typeof ERROR_STATUS;

/**
 * 剪辑失败。`retry: false` 的是校验类（源缺失、不匹配、越界、noop），任务中心不重试；
 * 渲染与 IO 失败走普通错误，由任务的 `maxRetries` 重试一次。
 */
export class AudioEditError extends Error {
  readonly status: number;
  readonly retry?: { retry: false };

  constructor(
    readonly code: AudioEditErrorCode,
    options: { retryable?: boolean } = {},
  ) {
    super(code);
    this.name = "AudioEditError";
    this.status = ERROR_STATUS[code];
    if (!options.retryable) this.retry = { retry: false };
  }
}

/** 测试与路由注入点：ffmpeg 与时长探测。 */
export interface AudioEditDeps {
  runFfmpeg?: (args: string[], options: { signal?: AbortSignal }) => Promise<unknown>;
  probeDurationMs?: (absolutePath: string) => Promise<number>;
}

/** 默认时长探测：读不出时长按源未就绪处理（文件坏了或不是音频）。 */
export async function probeAudioFileMs(absolutePath: string): Promise<number> {
  const probe = await probeDeliveryMedia({ mediaPath: absolutePath });
  const seconds = probe.status === "available" ? probe.facts.durationSec : null;
  if (!seconds || seconds <= 0) throw new AudioEditError("audio_edit_source_not_ready");
  return Math.round(seconds * 1000);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type CandidateRow = typeof mediaCandidates.$inferSelect;

function fileExists(filePath: string | null): filePath is string {
  return Boolean(filePath) && existsSync(materializeForProvider(filePath as string));
}

/** 已解析的剪辑源：预混（或整段候选）本身、模式与句轴。 */
export interface ResolvedAudioEditSource {
  row: CandidateRow;
  mode: "lines" | "whole";
  /** 逐句模式的全部句（按起点排序）；整段模式为空。 */
  axis: ShotDialogueLineCandidate[];
  sourceDurationMs: number;
}

/**
 * 解析并核实剪辑源：属于本项目本分镜、是成功且有文件的音频预混 / 整段候选，并按句轴是否存在定模式。
 * 逐句候选（`tts-line:`）是句轴载体，不能作为源。
 */
export async function resolveAudioEditSource(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string,
  candidateId: string,
  deps: AudioEditDeps = {},
): Promise<ResolvedAudioEditSource> {
  const row = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.id, candidateId), eq(mediaCandidates.projectId, projectId)))
    .get();
  if (
    !row ||
    row.targetKind !== "storyboard" ||
    row.targetId !== storyboardId ||
    row.mediaKind !== "audio"
  ) {
    throw new AudioEditError("not_found");
  }
  if (row.state !== "succeeded" || !fileExists(row.filePath)) {
    throw new AudioEditError("audio_edit_source_not_ready");
  }
  const role = listStoryboardAudioRoles(db, projectId, storyboardId).get(row.id);
  if (!role || role.audioRole === "line" || !role.audioEditMode) {
    throw new AudioEditError("audio_edit_source_not_ready");
  }
  const taskId = dialogueTaskIdOfMix(row);
  const axis =
    role.audioEditMode === "lines" && taskId
      ? loadShotDialogueLineCandidates(db, projectId, storyboardId, taskId, row.inputFingerprint)
      : [];
  const sourceDurationMs = await (deps.probeDurationMs ?? probeAudioFileMs)(
    materializeForProvider(row.filePath),
  );
  if (sourceDurationMs > AUDIO_EDIT_MAX_SOURCE_MS) throw new AudioEditError("audio_too_long");
  return { row, mode: axis.length > 0 ? "lines" : "whole", axis, sourceDurationMs };
}

/** 剪辑器的源视图（D-1220 `AudioEditSourceView`）。 */
export interface AudioEditSourceView {
  mode: "lines" | "whole";
  source: { candidateId: string; durationMs: number; createdAt: number };
  shotDurationMs: number;
  lines?: {
    lineId: string;
    speaker: string;
    text: string;
    startMs: number;
    endMs: number;
    current: { candidateId: string; durationMs: number };
    takes: { candidateId: string; durationMs: number; createdAt: number }[];
  }[];
}

/** 同句同音色的其他取：同分镜、指纹里 lineId / 文本 / 音色 / 锚点一致的成功逐句候选，新在前。 */
function listTakes(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string,
  line: ShotDialogueLineCandidate,
): { candidateId: string; durationMs: number; createdAt: number }[] {
  const rows = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.state, "succeeded"),
        like(mediaCandidates.inputFingerprint, `${TTS_LINE_FINGERPRINT_PREFIX}%`),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt))
    .all();
  const takes: { candidateId: string; durationMs: number; createdAt: number }[] = [];
  for (const row of rows) {
    if (row.id === line.candidateId || !fileExists(row.filePath)) continue;
    const fact = decodeTtsLineFingerprint(row.inputFingerprint ?? "");
    if (!fact || !sameLineIdentity(fact, line.fact)) continue;
    takes.push({
      candidateId: row.id,
      durationMs: fact.endMs - fact.startMs,
      createdAt: row.createdAt,
    });
    if (takes.length >= MAX_TAKES) break;
  }
  return takes;
}

function sameLineIdentity(a: ShotDialogueLineFact, b: ShotDialogueLineFact): boolean {
  return (
    a.lineId === b.lineId &&
    a.text === b.text &&
    a.voiceProfileId === b.voiceProfileId &&
    a.anchorSha256 === b.anchorSha256
  );
}

/** 组装剪辑器源视图；源不就绪等错误抛 {@link AudioEditError}。 */
export async function loadAudioEditSourceView(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string,
  candidateId: string,
  deps: AudioEditDeps = {},
): Promise<AudioEditSourceView> {
  const source = await resolveAudioEditSource(db, projectId, storyboardId, candidateId, deps);
  const shot = db
    .select({ durationSec: storyboards.durationSec })
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  const view: AudioEditSourceView = {
    mode: source.mode,
    source: {
      candidateId: source.row.id,
      durationMs: source.sourceDurationMs,
      createdAt: source.row.createdAt,
    },
    shotDurationMs: Math.round((shot?.durationSec ?? 0) * 1000),
  };
  if (source.mode === "lines") {
    view.lines = source.axis.map((line) => ({
      lineId: line.fact.lineId,
      speaker: line.fact.speaker,
      text: line.fact.text,
      startMs: line.fact.startMs,
      endMs: line.fact.endMs,
      current: { candidateId: line.candidateId, durationMs: line.fact.endMs - line.fact.startMs },
      takes: listTakes(db, projectId, storyboardId, line),
    }));
  }
  return view;
}

/** 一个被编辑单元（一句或整段）的渲染计划。 */
interface EditUnit {
  /** 逐句模式的 lineId；整段模式为 `whole`。 */
  key: string;
  line: ShotDialogueLineCandidate | null;
  body: AudioEditBody;
  speedFactor: number;
  clipTotalMs: number;
}

/** {@link planAudioEdit} 的结果：执行所需的全部已核实事实。 */
export interface AudioEditPlan {
  source: ResolvedAudioEditSource;
  units: EditUnit[];
  /** 参与渲染的 clip 源（按首次出现顺序、按候选 id 去重）。 */
  clipSources: { candidateId: string; filePath: string }[];
  derivationKind: AudioDerivationKind;
  editHash: string;
}

/** 去掉 `requestId` 的剪辑表；它既是任务 payload 的去重依据，也是衍生参数 `spec`。 */
export function specOfRequest(request: AudioEditRequest): AudioEditSpec {
  const { requestId: _requestId, ...spec } = request;
  return spec as AudioEditSpec;
}

/** 把共享库抛出的剪辑码错误转成带状态的 {@link AudioEditError}。 */
function asEditError(error: unknown): unknown {
  if (error instanceof Error && error.message in ERROR_STATUS) {
    return new AudioEditError(error.message as AudioEditErrorCode);
  }
  return error;
}

/**
 * 剪辑表的服务端事实校验（D-1215）：源、句、clip 源身份、区间、输出时长。路由同步调用一次，
 * worker 执行前再调用一次——两次判定同一份代码，不会出现路由放行、worker 拒绝的口径差。
 */
export async function planAudioEdit(
  db: MuvkaDb,
  projectId: string,
  storyboardId: string,
  spec: AudioEditSpec,
  deps: AudioEditDeps = {},
): Promise<AudioEditPlan> {
  const source = await resolveAudioEditSource(
    db,
    projectId,
    storyboardId,
    spec.sourceCandidateId,
    deps,
  );
  if (spec.mode === "lines" && source.mode !== "lines") {
    throw new AudioEditError("audio_edit_lines_unavailable");
  }
  if (spec.mode === "whole" && source.mode !== "whole") {
    throw new AudioEditError("audio_edit_use_lines_mode");
  }
  const probe = deps.probeDurationMs ?? probeAudioFileMs;
  const bodies: { key: string; line: ShotDialogueLineCandidate | null; body: AudioEditBody }[] =
    spec.mode === "whole"
      ? [{ key: "whole", line: null, body: spec.edit }]
      : spec.lines.map((entry) => {
          const line = source.axis.find((item) => item.fact.lineId === entry.lineId);
          if (!line) throw new AudioEditError("audio_edit_line_unknown");
          return { key: entry.lineId, line, body: entry };
        });

  const durations = new Map<string, number>();
  const clipSources: { candidateId: string; filePath: string }[] = [];
  const loadClipSource = async (
    sourceId: string,
    line: ShotDialogueLineCandidate | null,
  ): Promise<void> => {
    if (durations.has(sourceId)) return;
    if (line === null) {
      // 整段模式的 clip 源只能是 base 本身
      if (sourceId !== source.row.id) throw new AudioEditError("audio_edit_source_mismatch");
      durations.set(sourceId, source.sourceDurationMs);
      clipSources.push({ candidateId: sourceId, filePath: source.row.filePath as string });
      return;
    }
    const row = db
      .select()
      .from(mediaCandidates)
      .where(and(eq(mediaCandidates.id, sourceId), eq(mediaCandidates.projectId, projectId)))
      .get();
    const fact = row ? decodeTtsLineFingerprint(row.inputFingerprint ?? "") : null;
    if (
      !row ||
      row.targetKind !== "storyboard" ||
      row.targetId !== storyboardId ||
      row.mediaKind !== "audio" ||
      !fact ||
      !sameLineIdentity(fact, line.fact)
    ) {
      throw new AudioEditError("audio_edit_source_mismatch");
    }
    if (row.state !== "succeeded" || !fileExists(row.filePath)) {
      throw new AudioEditError("audio_edit_source_not_ready");
    }
    const durationMs = await probe(materializeForProvider(row.filePath));
    if (durationMs > AUDIO_EDIT_MAX_SOURCE_MS) throw new AudioEditError("audio_too_long");
    durations.set(sourceId, durationMs);
    clipSources.push({ candidateId: sourceId, filePath: row.filePath });
  };

  const units: EditUnit[] = [];
  for (const { key, line, body } of bodies) {
    let clipTotalMs = 0;
    let silenceMs = 0;
    for (const segment of body.segments) {
      if (segment.kind === "silence") {
        silenceMs += segment.durationMs;
        continue;
      }
      await loadClipSource(segment.sourceCandidateId, line);
      const duration = durations.get(segment.sourceCandidateId) as number;
      if (segment.endMs > duration) throw new AudioEditError("audio_edit_range_out_of_bounds");
      clipTotalMs += segment.endMs - segment.startMs;
    }
    let speedFactor: number;
    try {
      speedFactor = resolveSpeedFactor(clipTotalMs + silenceMs, body.speed);
    } catch (error) {
      throw asEditError(error);
    }
    const outputMs = expectedOutputSamples(body, clipTotalMs) / SAMPLES_PER_MS;
    if (outputMs < AUDIO_EDIT_MIN_OUTPUT_MS)
      throw new AudioEditError("audio_edit_output_too_short");
    units.push({ key, line, body, speedFactor, clipTotalMs });
  }

  let derivationKind: AudioDerivationKind;
  try {
    derivationKind = audioEditDerivation(
      { ...spec, requestId: "plan-request" } as AudioEditRequest,
      new Map(source.axis.map((item) => [item.fact.lineId, item.candidateId])),
      durations,
    );
  } catch (error) {
    throw asEditError(error);
  }
  return {
    source,
    units,
    clipSources,
    derivationKind,
    editHash: audioEditHash({ ...spec, requestId: "plan-request" } as AudioEditRequest, sha256),
  };
}

/** 单元的输出文件名：lineId 合规直接用，否则取哈希，避免路径穿越与非法字符。 */
function unitFileName(unit: EditUnit): string {
  if (unit.line === null) return "whole.wav";
  const id = unit.line.fact.lineId;
  return `line-${/^[\w-]{1,64}$/.test(id) ? id : sha256(id).slice(0, 16)}.wav`;
}

function partialName(fileName: string): string {
  return fileName.replace(/\.wav$/, ".part.wav");
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("cancelled");
}

/**
 * 配音剪辑任务（D-1218 / D-1219）。`relatedObject` 是分镜；`payload = { request: 剪辑表, editHash }`。
 *
 * 逐句模式：渲染被编辑句、`layoutDialogueLines` 重排全部句、重新预混，然后在一个外层事务内写每句新逐句候选
 * 与经 `recordDerivedMediaCandidate` 登记的预混（`snapshot: "none"`，来源第 0 条为源预混，其后是去重有序的
 * 参与渲染的逐句候选）；整段模式只写一条衍生候选。从不自动选中。
 * 幂等与续跑：开头按 `audio-edit:<taskId>:mix|whole` 查已有候选，命中即成功；输出用确定名并先写临时名再
 * rename，续跑重渲染覆盖同名文件，不留孤儿。登记在最后一个事务里，取消或失败只删 `edit-<taskId>/`。
 * 重试：校验类错误 `retry: false`；渲染与 IO 失败走任务的 `maxRetries`。
 */
export async function runAudioCandidateEdit(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: AudioEditDeps = {},
): Promise<void> {
  const storyboardId = task.relatedObject?.id;
  if (!storyboardId) throw new AudioEditError("audio_edit_payload_invalid");
  const parsed = AudioEditSpecSchema.safeParse(task.payload.request);
  if (!parsed.success) throw new AudioEditError("audio_edit_payload_invalid");
  const spec = parsed.data;
  const derivationKey = `audio-edit:${task.id}:${spec.mode === "lines" ? "mix" : "whole"}`;
  const existing = db
    .select({ id: mediaCandidates.id })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, task.projectId),
        eq(mediaCandidates.derivationKey, derivationKey),
      ),
    )
    .get();
  if (existing) return;

  throwIfCancelled(signal);
  const plan = await planAudioEdit(db, task.projectId, storyboardId, spec, deps);
  if (task.payload.editHash !== plan.editHash)
    throw new AudioEditError("audio_edit_payload_invalid");

  const directory = join(storageRoot(db), "audio", `edit-${task.id}`);
  const run = deps.runFfmpeg ?? ((args, options) => runFfmpeg(args, options));
  const probe = deps.probeDurationMs ?? probeAudioFileMs;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const sourceFiles = new Map(
      plan.clipSources.map((item) => [item.candidateId, materializeForProvider(item.filePath)]),
    );
    const speedFactors: Record<string, number> = {};
    const rendered = new Map<string, { path: string; durationMs: number }>();
    for (const unit of plan.units) {
      throwIfCancelled(signal);
      const inputIds = [
        ...new Set(
          unit.body.segments.flatMap((s) => (s.kind === "clip" ? [s.sourceCandidateId] : [])),
        ),
      ];
      const segments: AudioEditSegment[] = unit.body.segments.map((segment) =>
        segment.kind === "silence"
          ? { kind: "silence", samples: segment.durationMs * SAMPLES_PER_MS }
          : {
              kind: "clip",
              inputIndex: inputIds.indexOf(segment.sourceCandidateId),
              startSample: segment.startMs * SAMPLES_PER_MS,
              endSample: segment.endMs * SAMPLES_PER_MS,
            },
      );
      const fileName = unitFileName(unit);
      const partial = join(directory, partialName(fileName));
      const finalPath = join(directory, fileName);
      await run(
        buildAudioEditFfmpegArgs({
          inputs: inputIds.map((id) => sourceFiles.get(id) as string),
          segments,
          speedFactor: unit.speedFactor,
          edgeFadeSamples: EDGE_FADE_SAMPLES,
          outputPath: partial,
        }),
        { signal },
      );
      throwIfCancelled(signal);
      renameSync(partial, finalPath);
      const durationMs = await probe(finalPath);
      const expectedMs = expectedOutputSamples(unit.body, unit.clipTotalMs) / SAMPLES_PER_MS;
      const tolerance = unit.speedFactor === 1 ? 1 : expectedMs * SPEED_TOLERANCE;
      if (Math.abs(durationMs - expectedMs) > tolerance) {
        throw new AudioEditError("audio_edit_duration_mismatch", { retryable: true });
      }
      speedFactors[unit.key] = unit.speedFactor;
      rendered.set(unit.key, { path: finalPath, durationMs });
    }

    const source = plan.source;
    if (spec.mode === "whole") {
      const whole = rendered.get("whole") as { path: string };
      throwIfCancelled(signal);
      const result = recordDerivedMediaCandidate(db, {
        projectId: task.projectId,
        targetKind: "storyboard",
        targetId: storyboardId,
        mediaKind: "audio",
        filePath: toDataRef(whole.path),
        prompt: source.row.prompt,
        model: source.row.model,
        derivation: {
          params: {
            kind: plan.derivationKind,
            mode: "whole",
            editHash: plan.editHash,
            spec,
            speedFactors,
          },
          key: derivationKey,
        },
        sources: [
          {
            role: "base",
            sourceCandidateId: source.row.id,
            sourceRef: source.row.filePath as string,
          },
        ],
        snapshot: "none",
      });
      if ("error" in result) throw new AudioEditError("audio_edit_source_not_ready");
      return;
    }

    // 逐句：未编辑句沿用原文件，按新时长重排全部句并重新预混。
    const lineInputs = plan.source.axis.map((line) => {
      const edited = rendered.get(line.fact.lineId);
      return {
        line,
        edited: Boolean(edited),
        path: edited?.path ?? materializeForProvider(line.filePath as string),
        durationMs: edited?.durationMs ?? line.fact.endMs - line.fact.startMs,
      };
    });
    const placed = layoutDialogueLines(
      lineInputs.map((item) => ({ ms: item.durationMs, speaker: item.line.fact.speaker })),
    );
    const mixName = "mix.wav";
    const mixPartial = join(directory, partialName(mixName));
    const mixPath = join(directory, mixName);
    throwIfCancelled(signal);
    await run(
      buildDialoguePremixFfmpegArgs({
        lines: lineInputs.map((item, index) => ({
          path: item.path,
          startMs: placed[index]?.startMs ?? 0,
        })),
        outputPath: mixPartial,
      }),
      { signal },
    );
    throwIfCancelled(signal);
    renameSync(mixPartial, mixPath);

    db.transaction((tx) => {
      lineInputs.forEach((item, index) => {
        const position = placed[index] as { startMs: number; endMs: number };
        const fact: ShotDialogueLineFact = {
          ...item.line.fact,
          taskId: task.id,
          startMs: position.startMs,
          endMs: position.endMs,
        };
        // 未编辑句保留它此前的 edit 标记（若有）：它的字节仍是上一次剪辑的产物
        if (item.edited) fact.edit = { editHash: plan.editHash };
        recordMediaCandidate(tx as unknown as MuvkaDb, {
          projectId: task.projectId,
          targetKind: "storyboard",
          targetId: storyboardId,
          mediaKind: "audio",
          filePath: item.edited ? toDataRef(item.path) : (item.line.filePath as string),
          state: "succeeded",
          prompt: fact.text,
          model: fact.model,
          inputFingerprint: encodeTtsLineFingerprint(fact),
        });
      });
      const result = recordDerivedMediaCandidate(tx, {
        projectId: task.projectId,
        targetKind: "storyboard",
        targetId: storyboardId,
        mediaKind: "audio",
        filePath: toDataRef(mixPath),
        prompt: source.row.prompt,
        model: source.row.model,
        derivation: {
          params: {
            kind: plan.derivationKind,
            mode: "lines",
            editHash: plan.editHash,
            spec,
            speedFactors,
          },
          key: derivationKey,
        },
        sources: [
          {
            role: "base",
            sourceCandidateId: source.row.id,
            sourceRef: source.row.filePath as string,
          },
          ...plan.clipSources.map((item) => ({
            role: "segment" as const,
            sourceCandidateId: item.candidateId,
            sourceRef: item.filePath,
          })),
        ],
        snapshot: "none",
      });
      // 抛错让外层事务连同刚写的逐句行一起回滚，不留「有逐句行、无预混」的半成品
      if ("error" in result) throw new AudioEditError("audio_edit_source_not_ready");
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
