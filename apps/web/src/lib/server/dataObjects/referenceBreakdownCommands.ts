/**
 * 参考片拉片聚合的命令 owner：拉片报告、镜头与「作为参考」的分镜建议值（拉片设计 D-801、D-806）。
 *
 * 数据通道：拉片路由与 worker → 本模块 → `referenceBreakdowns` / `referenceBreakdownShots` /
 * `storyboardReferenceSuggestions`；采纳建议时只经 `applyStoryboardEdit` 写分镜，本模块不碰分镜表。
 * 边界：不做 HTTP 鉴权（调用方先 `requireProject`），不起任务、不跑 ffmpeg；所有命令带 `projectId`
 * 隔离，返回 `DomainResult`，不靠异常传递业务失败。
 * 不变量：
 *   1. 所有「带任务的写」都带 `expectedTaskId`，与行上 `task_id` 不一致返回 `task_superseded` 且不写，
 *      迟到的旧任务因此覆盖不了新任务；
 *   2. 参考片只引用本项目有效持有的视频媒体版本，字节不复制；
 *   3. 建议值只存建议，一个分镜同时最多一条待处理建议，被替代的建议保留为 `superseded`；
 *   4. 稳定错误码放在失败的 `details.code`（`BreakdownErrorCode`）：`DomainErrorCode` 是共享枚举，
 *      拉片专属码不往里加，外层 `code` 取最接近的通用码。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：写拉片三表的文件必须是本 owner 或登记的清除例外，
 * 注释里不得出现调用形态的表写入。
 */
import { rmSync } from "node:fs";
import {
  type DbTransaction,
  type MuvkaDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  referenceBreakdownShots,
  referenceBreakdowns,
  resolveDataPath,
  storyboardReferenceSuggestions,
  storyboards,
} from "@muvka/db";
import {
  type BreakdownDialogue,
  BreakdownDialogueSchema,
  type BreakdownParams,
  BreakdownParamsSchema,
  type SuggestionFieldSchema,
  type TranscriptChunk,
  TranscriptChunkSchema,
  newId,
  now,
  projectChange,
} from "@muvka/shared";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { applyStoryboardEdit } from "../storyboardWrite";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts";

/** 拉片命令的稳定错误码，放在失败结果的 `details.code`。 */
export type BreakdownErrorCode =
  | "task_superseded"
  | "breakdown_not_found"
  | "breakdown_source_not_found"
  | "breakdown_source_not_video"
  | "breakdown_invalid_params"
  | "breakdown_not_resumable"
  | "breakdown_shot_not_found"
  | "breakdown_dialogue_conflict"
  | "suggestion_not_found"
  | "suggestion_not_pending"
  | "suggestion_revert_conflict"
  | "suggestion_storyboard_mismatch"
  | "suggestion_shot_mismatch"
  | "suggestion_invalid_input"
  | "suggestion_edit_rejected";

type Db = MuvkaDb | DbTransaction;
/** 建议值里可单独采纳的字段。 */
export type SuggestionField = ReturnType<typeof SuggestionFieldSchema.parse>;
type BreakdownRow = typeof referenceBreakdowns.$inferSelect;
type ShotRow = typeof referenceBreakdownShots.$inferSelect;
type SuggestionRow = typeof storyboardReferenceSuggestions.$inferSelect;

/** 单次「作为参考」最多映射的镜头数。 */
export const BREAKDOWN_APPLY_MAX_MAPPINGS = 500;

/** 拉片中间产物目录（相对 Data Root）；`work/` 子目录是可随时清理的半成品。 */
function breakdownDirRef(breakdownId: string): string {
  return `storage/intermediate/breakdowns/${breakdownId}`;
}

/** 删除拉片的中间产物目录；尽力而为，目录不存在不算错。 */
function removeBreakdownDir(breakdownId: string, subdir?: string): void {
  try {
    const ref = breakdownDirRef(breakdownId);
    rmSync(resolveDataPath(subdir ? `${ref}/${subdir}` : ref), { recursive: true, force: true });
  } catch {
    // 清理是尽力而为：数据库行才是权威，残留目录由下一次清理回收。
  }
}

function fail(
  code: BreakdownErrorCode,
  base:
    | "not_found"
    | "invalid_input"
    | "invalid_transition"
    | "version_conflict"
    | "invalid_relation",
  message: string,
  extra: Record<string, unknown> = {},
) {
  return domainFailure(base, message, { details: { code, ...extra } });
}

function loadBreakdown(db: Db, projectId: string, breakdownId: string): BreakdownRow | undefined {
  return db
    .select()
    .from(referenceBreakdowns)
    .where(
      and(eq(referenceBreakdowns.id, breakdownId), eq(referenceBreakdowns.projectId, projectId)),
    )
    .get();
}

/** 取行并核对任务归属；不一致返回失败结果（调用方原样返回）。 */
function guardTask(
  db: Db,
  input: { projectId: string; breakdownId: string; expectedTaskId: string },
): { row: BreakdownRow } | { failure: ReturnType<typeof fail> } {
  const row = loadBreakdown(db, input.projectId, input.breakdownId);
  if (!row) return { failure: fail("breakdown_not_found", "not_found", "Breakdown not found") };
  if (row.taskId !== input.expectedTaskId) {
    return {
      failure: fail("task_superseded", "version_conflict", "Breakdown task was superseded"),
    };
  }
  return { row };
}

function touch(
  db: Db,
  breakdownId: string,
  patch: Partial<typeof referenceBreakdowns.$inferInsert>,
) {
  db.update(referenceBreakdowns)
    .set({ ...patch, updatedAt: now() })
    .where(eq(referenceBreakdowns.id, breakdownId))
    .run();
}

function readProgress(row: BreakdownRow): {
  segmentsDone: number;
  segmentsTotal: number;
  shotsDone: number;
  shotsTotal: number;
} {
  const p = row.progress as Record<string, unknown>;
  const n = (key: string) => (typeof p[key] === "number" ? (p[key] as number) : 0);
  return {
    segmentsDone: n("segmentsDone"),
    segmentsTotal: n("segmentsTotal"),
    shotsDone: n("shotsDone"),
    shotsTotal: n("shotsTotal"),
  };
}

// ── 拉片报告 ──────────────────────────────────────────────────────────────────────

/** 创建拉片的入参；`params` 缺省按共享默认值冻结。 */
export interface CreateReferenceBreakdownInput {
  projectId: string;
  sourceMediaVersionId: string;
  title?: string;
  params?: Partial<BreakdownParams>;
}

/**
 * 创建一行拉片（状态 `queued`、尚无任务）。
 *
 * 参考片必须是本项目 project 范围里有效持有（active membership）的视频版本，否则不建行：
 * 不在范围或不存在 → `breakdown_source_not_found`，不是视频 → `breakdown_source_not_video`。
 * 参数在这里冻结，换参数重拉是再建一行。
 */
export function createReferenceBreakdown(
  db: Db,
  input: CreateReferenceBreakdownInput,
): DomainResult<{ breakdown: BreakdownRow }> {
  const params = BreakdownParamsSchema.safeParse(input.params ?? {});
  if (!params.success) {
    return fail("breakdown_invalid_params", "invalid_input", "Invalid breakdown parameters");
  }
  const version = db
    .select({
      id: mediaAssetVersions.id,
      mediaKind: mediaAssetVersions.mediaKind,
      displayName: mediaAssetVersions.displayName,
    })
    .from(mediaAssetVersions)
    .innerJoin(
      mediaAssetMemberships,
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaAssetVersions.id),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .innerJoin(
      creationScopes,
      and(
        eq(creationScopes.id, mediaAssetMemberships.scopeId),
        eq(creationScopes.kind, "project"),
        eq(creationScopes.projectId, input.projectId),
      ),
    )
    .where(eq(mediaAssetVersions.id, input.sourceMediaVersionId))
    .get();
  if (!version) {
    return fail("breakdown_source_not_found", "not_found", "Source media is not in this project");
  }
  if (version.mediaKind !== "video") {
    return fail("breakdown_source_not_video", "invalid_input", "Source media is not a video");
  }
  const timestamp = now();
  const row: typeof referenceBreakdowns.$inferInsert = {
    id: newId("rbd"),
    projectId: input.projectId,
    sourceMediaVersionId: version.id,
    title: (input.title ?? "").trim() || version.displayName || "",
    params: params.data,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(referenceBreakdowns).values(row).run();
  const created = loadBreakdown(db, input.projectId, row.id as string);
  if (!created) return fail("breakdown_not_found", "not_found", "Breakdown not found");
  return domainSuccess({ breakdown: created });
}

/**
 * 把一个新画面任务挂到拉片上，状态回到 `queued`。
 *
 * 只接受两种前态：尚未挂过任务的新行，或 `failed` / `cancelled`（用户「继续」）；
 * 以条件更新做 compare-and-swap，两次并发的「继续」只有一次生效，另一次 `breakdown_not_resumable`。
 */
export function attachBreakdownTask(
  db: Db,
  input: { projectId: string; breakdownId: string; taskId: string },
): DomainResult<{ breakdown: BreakdownRow }> {
  const result = db
    .update(referenceBreakdowns)
    .set({ taskId: input.taskId, state: "queued", failureCode: null, updatedAt: now() })
    .where(
      and(
        eq(referenceBreakdowns.id, input.breakdownId),
        eq(referenceBreakdowns.projectId, input.projectId),
        or(
          and(eq(referenceBreakdowns.state, "queued"), isNull(referenceBreakdowns.taskId)),
          inArray(referenceBreakdowns.state, ["failed", "cancelled"]),
        ),
      ),
    )
    .run();
  const row = loadBreakdown(db, input.projectId, input.breakdownId);
  if (!row) return fail("breakdown_not_found", "not_found", "Breakdown not found");
  if (result.changes === 0) {
    return fail(
      "breakdown_not_resumable",
      "invalid_transition",
      "Breakdown cannot take a new task",
      {
        state: row.state,
      },
    );
  }
  return domainSuccess({ breakdown: row });
}

/** worker 开工：`queued` / `running`（重启续跑）置 `running`；已终态的拉片不复活。 */
export function markBreakdownRunning(
  db: Db,
  input: { projectId: string; breakdownId: string; expectedTaskId: string },
): DomainResult<{ breakdown: BreakdownRow }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  if (guarded.row.state !== "queued" && guarded.row.state !== "running") {
    return fail("breakdown_not_resumable", "invalid_transition", "Breakdown is already settled", {
      state: guarded.row.state,
    });
  }
  touch(db, input.breakdownId, { state: "running", failureCode: null });
  return domainSuccess({ breakdown: { ...guarded.row, state: "running" } });
}

/** 写探测结果并进入扫描阶段。 */
export function recordBreakdownSourceFacts(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    facts: { durationMs: number; width: number; height: number; fps: number; hasAudio: boolean };
  },
): DomainResult<{ phase: "scan" }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  touch(db, input.breakdownId, { sourceFacts: input.facts, phase: "scan" });
  return domainSuccess({ phase: "scan" as const });
}

/** 一个扫描段的计划区间。 */
export interface BreakdownSegmentPlan {
  index: number;
  startMs: number;
  endMs: number;
}

/**
 * 记录一段扫描完成：同一事务里更新该段的 `done` 与候选切点，并刷新段进度。
 *
 * 配方版本（`recipeVersion`）与已存 checkpoint 不一致、或还没有 checkpoint 时，先按 `planned`
 * 整表重建（所有段 `done: false`），再标记本段；一致时保留其他段的完成状态，供续跑跳过。
 */
export function recordBreakdownSegmentScan(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    recipeVersion: string;
    planned: readonly BreakdownSegmentPlan[];
    segmentIndex: number;
    candidates: readonly { ptsMs: number; score: number }[];
  },
): DomainResult<{ segmentsDone: number; segmentsTotal: number }> {
  return runInTransaction(db, (tx) => {
    const guarded = guardTask(tx, input);
    if ("failure" in guarded) return guarded.failure;
    if (!input.planned.some((segment) => segment.index === input.segmentIndex)) {
      return fail("breakdown_invalid_params", "invalid_input", "Segment is not in the plan");
    }
    type StoredSegment = BreakdownSegmentPlan & {
      done: boolean;
      candidates: { ptsMs: number; score: number }[];
    };
    const stored = guarded.row.scanCheckpoint as {
      recipeVersion?: string;
      segments?: StoredSegment[];
    } | null;
    const reusable =
      stored?.recipeVersion === input.recipeVersion && Array.isArray(stored.segments);
    const segments: StoredSegment[] = reusable
      ? (stored?.segments as StoredSegment[])
      : input.planned.map((segment) => ({ ...segment, done: false, candidates: [] }));
    const target = segments.find((segment) => segment.index === input.segmentIndex);
    if (!target) return fail("breakdown_invalid_params", "invalid_input", "Segment is not stored");
    target.done = true;
    target.candidates = input.candidates.map((c) => ({ ptsMs: c.ptsMs, score: c.score }));
    const segmentsDone = segments.filter((segment) => segment.done).length;
    touch(tx, input.breakdownId, {
      scanCheckpoint: { recipeVersion: input.recipeVersion, segments },
      progress: { ...readProgress(guarded.row), segmentsDone, segmentsTotal: segments.length },
    });
    return domainSuccess({ segmentsDone, segmentsTotal: segments.length });
  });
}

/** 一个待物化的镜头。 */
export interface BreakdownShotDraft {
  startMs: number;
  endMs: number;
  cutScore: number | null;
}

function sameShots(rows: readonly ShotRow[], drafts: readonly BreakdownShotDraft[]): boolean {
  return (
    rows.length === drafts.length &&
    rows.every((row, i) => {
      const draft = drafts[i];
      return (
        draft !== undefined &&
        row.startMs === draft.startMs &&
        row.endMs === draft.endMs &&
        row.cutScore === draft.cutScore
      );
    })
  );
}

/**
 * 物化镜头行：已有镜头与切点完全相同则跳过（`reused`），否则整表替换。
 * 参数冻结加扫描确定性保证只有首次物化会真正写入；替换会级联删除挂在旧镜头上的建议。
 */
export function materializeBreakdownShots(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    shots: readonly BreakdownShotDraft[];
  },
): DomainResult<{ shotCount: number }> {
  return runInTransaction(db, (tx) => {
    const guarded = guardTask(tx, input);
    if ("failure" in guarded) return guarded.failure;
    const existing = tx
      .select()
      .from(referenceBreakdownShots)
      .where(eq(referenceBreakdownShots.breakdownId, input.breakdownId))
      .orderBy(asc(referenceBreakdownShots.ord))
      .all();
    if (sameShots(existing, input.shots)) {
      return domainSuccess({ shotCount: existing.length }, [], { reused: true });
    }
    const params = BreakdownParamsSchema.parse(guarded.row.params);
    tx.delete(referenceBreakdownShots)
      .where(eq(referenceBreakdownShots.breakdownId, input.breakdownId))
      .run();
    const timestamp = now();
    input.shots.forEach((shot, ord) => {
      tx.insert(referenceBreakdownShots)
        .values({
          id: newId("rbs"),
          breakdownId: input.breakdownId,
          projectId: input.projectId,
          ord,
          startMs: shot.startMs,
          endMs: shot.endMs,
          cutScore: shot.cutScore,
          visionState: params.vision ? "pending" : "not_requested",
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
    });
    touch(tx, input.breakdownId, {
      phase: "frames",
      progress: { ...readProgress(guarded.row), shotsDone: 0, shotsTotal: input.shots.length },
    });
    return domainSuccess({ shotCount: input.shots.length });
  });
}

function loadShot(db: Db, breakdownId: string, shotId: string): ShotRow | undefined {
  return db
    .select()
    .from(referenceBreakdownShots)
    .where(
      and(
        eq(referenceBreakdownShots.id, shotId),
        eq(referenceBreakdownShots.breakdownId, breakdownId),
      ),
    )
    .get();
}

/** 写一个镜头的代表帧，并刷新「已抽帧镜头数」进度。 */
export function recordShotKeyframe(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    shotId: string;
    keyframeRef: string;
  },
): DomainResult<{ shotsDone: number }> {
  return runInTransaction(db, (tx) => {
    const guarded = guardTask(tx, input);
    if ("failure" in guarded) return guarded.failure;
    if (!loadShot(tx, input.breakdownId, input.shotId)) {
      return fail("breakdown_shot_not_found", "not_found", "Shot not found");
    }
    tx.update(referenceBreakdownShots)
      .set({ keyframeRef: input.keyframeRef, updatedAt: now() })
      .where(eq(referenceBreakdownShots.id, input.shotId))
      .run();
    const shotsDone =
      tx
        .select({ n: sql<number>`count(*)` })
        .from(referenceBreakdownShots)
        .where(
          and(
            eq(referenceBreakdownShots.breakdownId, input.breakdownId),
            sql`${referenceBreakdownShots.keyframeRef} is not null`,
          ),
        )
        .get()?.n ?? 0;
    touch(tx, input.breakdownId, { progress: { ...readProgress(guarded.row), shotsDone } });
    return domainSuccess({ shotsDone });
  });
}

/** 首次视觉调用前冻结实际模型 ref：已冻结则保持原值（续跑不换模型）。 */
export function freezeBreakdownVisionModel(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    modelRef: string;
  },
): DomainResult<{ modelRef: string }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  const frozen = guarded.row.visionModelRef ?? input.modelRef;
  if (guarded.row.visionModelRef === null) {
    touch(db, input.breakdownId, { visionModelRef: input.modelRef, visionState: "pending" });
  }
  return domainSuccess({ modelRef: frozen });
}

/** 写一个镜头的视觉说明结果（含失败 / 超限跳过），进入视觉阶段。 */
export function recordShotVision(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    shotId: string;
    visionState: "done" | "failed" | "skipped_limit" | "not_requested" | "unavailable";
    vision?: Record<string, unknown> | null;
  },
): DomainResult<{ visionState: string }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  if (!loadShot(db, input.breakdownId, input.shotId)) {
    return fail("breakdown_shot_not_found", "not_found", "Shot not found");
  }
  db.update(referenceBreakdownShots)
    .set({
      visionState: input.visionState,
      vision: input.visionState === "done" ? (input.vision ?? null) : null,
      updatedAt: now(),
    })
    .where(eq(referenceBreakdownShots.id, input.shotId))
    .run();
  touch(db, input.breakdownId, { phase: "vision" });
  return domainSuccess({ visionState: input.visionState });
}

/** 写整段节奏与视觉整体状态，进入收尾阶段。 */
export function recordBreakdownRhythm(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTaskId: string;
    rhythm: Record<string, unknown>;
    visionState: "not_requested" | "unavailable" | "done" | "partial";
  },
): DomainResult<{ phase: "summary" }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  touch(db, input.breakdownId, {
    rhythm: input.rhythm,
    visionState: input.visionState,
    phase: "summary",
  });
  return domainSuccess({ phase: "summary" as const });
}

/** 画面部分完成：置成功、清失败码，并删除 `work/` 半成品。 */
export function completeBreakdownPicture(
  db: Db,
  input: { projectId: string; breakdownId: string; expectedTaskId: string },
): DomainResult<{ state: "succeeded" }> {
  const guarded = guardTask(db, input);
  if ("failure" in guarded) return guarded.failure;
  touch(db, input.breakdownId, { state: "succeeded", phase: "done", failureCode: null });
  removeBreakdownDir(input.breakdownId, "work");
  return domainSuccess({ state: "succeeded" as const });
}

/** 终态副作用用的任务最小形状。 */
export interface BreakdownSettledTask {
  id: string;
  errorCode?: string | null;
}

/**
 * 画面任务以失败 / 取消终结时落拉片状态（终态副作用调用）。
 *
 * 按任务 id 找行：行上 `task_id` 已换成新任务（旧任务迟到）或拉片已不存在，则无任何效果；
 * 已 `succeeded` 的拉片不回退。清理 `work/` 半成品，已完成段的 checkpoint 与已抽代表帧保留供「继续」。
 */
export function settleBreakdownTask(
  db: Db,
  task: BreakdownSettledTask,
  outcome: "failed" | "cancelled",
): DomainResult<{ settled: boolean }> {
  const row = db
    .select()
    .from(referenceBreakdowns)
    .where(eq(referenceBreakdowns.taskId, task.id))
    .get();
  if (!row || (row.state !== "queued" && row.state !== "running")) {
    return domainSuccess({ settled: false });
  }
  touch(db, row.id, {
    state: outcome,
    failureCode: outcome === "failed" ? task.errorCode?.trim() || "breakdown_failed" : null,
  });
  removeBreakdownDir(row.id, "work");
  return domainSuccess({ settled: true });
}

// ── 台词 ──────────────────────────────────────────────────────────────────────────

/** 直接设置台词状态（未识别原因、无音轨、失败 / 取消等）；形状过 `BreakdownDialogueSchema`。 */
export function setBreakdownDialogue(
  db: Db,
  input: { projectId: string; breakdownId: string; dialogue: BreakdownDialogue },
): DomainResult<{ dialogue: BreakdownDialogue }> {
  const parsed = BreakdownDialogueSchema.safeParse(input.dialogue);
  if (!parsed.success) {
    return fail("breakdown_invalid_params", "invalid_input", "Invalid dialogue state");
  }
  const row = loadBreakdown(db, input.projectId, input.breakdownId);
  if (!row) return fail("breakdown_not_found", "not_found", "Breakdown not found");
  touch(db, input.breakdownId, { dialogue: parsed.data });
  return domainSuccess({ dialogue: parsed.data });
}

/**
 * 把识别任务挂到拉片：台词进入 `pending`，保留此前已完成的块供续识别。
 * 已有另一个识别任务在 `pending` 时拒绝（`breakdown_dialogue_conflict`）；同一任务重复挂接幂等。
 */
export function attachBreakdownTranscript(
  db: Db,
  input: { projectId: string; breakdownId: string; taskId: string },
): DomainResult<{ dialogue: BreakdownDialogue }> {
  return runInTransaction(db, (tx) => {
    const row = loadBreakdown(tx, input.projectId, input.breakdownId);
    if (!row) return fail("breakdown_not_found", "not_found", "Breakdown not found");
    const current = BreakdownDialogueSchema.safeParse(row.dialogue);
    const currentDialogue = current.success ? current.data : null;
    if (currentDialogue?.state === "pending") {
      if (currentDialogue.taskId === input.taskId) {
        return domainSuccess({ dialogue: currentDialogue }, [], { reused: true });
      }
      return fail("breakdown_dialogue_conflict", "invalid_transition", "Transcription is running");
    }
    const carried =
      currentDialogue && "chunks" in currentDialogue
        ? currentDialogue.chunks.filter((chunk) => chunk.done)
        : [];
    const next: BreakdownDialogue = { state: "pending", taskId: input.taskId, chunks: carried };
    touch(tx, input.breakdownId, { dialogue: next });
    return domainSuccess({ dialogue: next });
  });
}

/**
 * 记录一个识别块（按 `index` 覆盖同块），并把块内台词按与镜头区间重叠重新分配到各镜头。
 * 台词必须处于 `pending` 且任务 id 一致，否则 `task_superseded` 且不写。
 */
export function recordTranscriptChunk(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    expectedTranscriptTaskId: string;
    chunk: TranscriptChunk;
  },
): DomainResult<{ chunks: number }> {
  return runInTransaction(db, (tx) => {
    const row = loadBreakdown(tx, input.projectId, input.breakdownId);
    if (!row) return fail("breakdown_not_found", "not_found", "Breakdown not found");
    const current = BreakdownDialogueSchema.safeParse(row.dialogue);
    if (
      !current.success ||
      current.data.state !== "pending" ||
      current.data.taskId !== input.expectedTranscriptTaskId
    ) {
      return fail("task_superseded", "version_conflict", "Transcription task was superseded");
    }
    const chunk = TranscriptChunkSchema.safeParse(input.chunk);
    if (!chunk.success) {
      return fail("breakdown_invalid_params", "invalid_input", "Invalid transcript chunk");
    }
    const chunks = [...current.data.chunks.filter((c) => c.index !== chunk.data.index), chunk.data];
    chunks.sort((a, b) => a.index - b.index);
    touch(tx, input.breakdownId, { dialogue: { ...current.data, chunks } });
    assignDialogueToShots(tx, input.breakdownId, chunks);
    return domainSuccess({ chunks: chunks.length });
  });
}

/** 按台词与镜头 `[start, end)` 区间的重叠，把所有已完成块的台词分配到镜头；整体重算，天然幂等。 */
function assignDialogueToShots(db: Db, breakdownId: string, chunks: readonly TranscriptChunk[]) {
  const lines = chunks.filter((c) => c.done).flatMap((c) => c.lines);
  const shots = db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, breakdownId))
    .all();
  for (const shot of shots) {
    const assigned = lines.filter((line) => line.startMs < shot.endMs && line.endMs > shot.startMs);
    db.update(referenceBreakdownShots)
      .set({ dialogueLines: assigned, updatedAt: now() })
      .where(eq(referenceBreakdownShots.id, shot.id))
      .run();
  }
}

// ── 删除 ──────────────────────────────────────────────────────────────────────────

/**
 * 删除一次拉片：先取消活动的画面任务与识别任务（回调由调用方注入，本模块不依赖任务中心），
 * 再删行（镜头与该拉片的全部建议级联删除），最后删中间产物目录。
 * 已采纳到分镜的值已是分镜自己的数据，不回滚。
 */
export function deleteReferenceBreakdown(
  db: MuvkaDb,
  input: { projectId: string; breakdownId: string; cancelTask?: (taskId: string) => void },
): DomainResult<{ deleted: true }> {
  const row = loadBreakdown(db, input.projectId, input.breakdownId);
  if (!row) return fail("breakdown_not_found", "not_found", "Breakdown not found");
  const dialogue = BreakdownDialogueSchema.safeParse(row.dialogue);
  const taskIds = [
    row.taskId,
    dialogue.success && dialogue.data.state === "pending" ? dialogue.data.taskId : null,
  ].filter((id): id is string => Boolean(id));
  for (const taskId of taskIds) {
    try {
      input.cancelTask?.(taskId);
    } catch {
      // 任务可能已结束；取消失败不阻止删除，worker 下一次写会得到 not_found 并退出。
    }
  }
  db.delete(referenceBreakdowns)
    .where(
      and(
        eq(referenceBreakdowns.id, input.breakdownId),
        eq(referenceBreakdowns.projectId, input.projectId),
      ),
    )
    .run();
  removeBreakdownDir(input.breakdownId);
  return domainSuccess({ deleted: true as const });
}

// ── 分镜参考建议（D-806） ───────────────────────────────────────────────────────────

/** 建议值的三个字段。 */
export type SuggestedValues = {
  [K in SuggestionField]?: K extends "durationSec" ? number : string;
};

/**
 * 由镜头推出建议值。时长恒有（切分必有区间），景别与运镜只在视觉说明 `done` 且不是
 * `uncertain` 时给出；`fields` 之外的字段不写入。
 */
export function suggestionValuesFromShot(
  shot: Pick<ShotRow, "startMs" | "endMs" | "visionState" | "vision">,
  fields: readonly SuggestionField[],
): SuggestedValues {
  const out: SuggestedValues = {};
  if (fields.includes("durationSec")) {
    out.durationSec = Math.max(0.1, Math.round(((shot.endMs - shot.startMs) / 1000) * 10) / 10);
  }
  if (shot.visionState === "done" && shot.vision) {
    const vision = shot.vision as Record<string, unknown>;
    const usable = (value: unknown): value is string =>
      typeof value === "string" && value !== "uncertain" && value.length > 0;
    if (fields.includes("shotSize") && usable(vision.shotSize)) out.shotSize = vision.shotSize;
    if (fields.includes("cameraMovement") && usable(vision.cameraMovement)) {
      out.cameraMovement = vision.cameraMovement;
    }
  }
  return out;
}

const SUGGESTION_FIELDS: readonly SuggestionField[] = ["shotSize", "cameraMovement", "durationSec"];

/** 读分镜当前三个字段值（景别与运镜在 `videoDesc` 里）。 */
function storyboardValues(row: typeof storyboards.$inferSelect): SuggestedValues {
  const desc = row.videoDesc as Record<string, unknown>;
  return {
    ...(typeof desc.shotSize === "string" ? { shotSize: desc.shotSize } : {}),
    ...(typeof desc.cameraMovement === "string" ? { cameraMovement: desc.cameraMovement } : {}),
    durationSec: row.durationSec,
  };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return a === b;
}

/** 建议行的对外形状；`suggested` 与 `baseline` 已是普通对象。 */
export interface SuggestionRecord {
  id: string;
  storyboardId: string;
  breakdownId: string;
  shotId: string;
  suggested: SuggestedValues;
  baseline: SuggestedValues;
  fieldStates: Record<string, string>;
  state: string;
}

function toRecord(row: SuggestionRow): SuggestionRecord {
  return {
    id: row.id,
    storyboardId: row.storyboardId,
    breakdownId: row.breakdownId,
    shotId: row.shotId,
    suggested: row.suggested as SuggestedValues,
    baseline: row.baseline as SuggestedValues,
    fieldStates: row.fieldStates,
    state: row.state,
  };
}

/**
 * 为一批分镜创建建议（单事务）：只写建议表，不改分镜。
 *
 * 校验：镜头属于该拉片、分镜属于本项目且 `scriptEpisodeId` 一致、`storyboardId` 不重复、
 * 映射数 ≤ 500。同分镜已有待处理建议先置 `superseded` 再插新行；没有任何可建议字段的镜头
 * 进 `skipped`（`no_values`）。
 */
export function createStoryboardSuggestions(
  db: Db,
  input: {
    projectId: string;
    breakdownId: string;
    scriptEpisodeId: string;
    mapping: readonly { shotId: string; storyboardId: string }[];
    fields: readonly SuggestionField[];
  },
): DomainResult<{
  created: number;
  superseded: number;
  skipped: { storyboardId: string; reason: "no_values" }[];
}> {
  if (
    input.mapping.length === 0 ||
    input.mapping.length > BREAKDOWN_APPLY_MAX_MAPPINGS ||
    input.fields.length === 0 ||
    input.fields.some((field) => !SUGGESTION_FIELDS.includes(field)) ||
    new Set(input.mapping.map((m) => m.storyboardId)).size !== input.mapping.length
  ) {
    return fail("suggestion_invalid_input", "invalid_input", "Invalid suggestion mapping");
  }
  return runInTransaction(db, (tx) => {
    if (!loadBreakdown(tx, input.projectId, input.breakdownId)) {
      return fail("breakdown_not_found", "not_found", "Breakdown not found");
    }
    const shots = new Map(
      tx
        .select()
        .from(referenceBreakdownShots)
        .where(
          and(
            eq(referenceBreakdownShots.breakdownId, input.breakdownId),
            inArray(
              referenceBreakdownShots.id,
              input.mapping.map((m) => m.shotId),
            ),
          ),
        )
        .all()
        .map((shot) => [shot.id, shot]),
    );
    const boards = new Map(
      tx
        .select()
        .from(storyboards)
        .where(
          and(
            eq(storyboards.projectId, input.projectId),
            inArray(
              storyboards.id,
              input.mapping.map((m) => m.storyboardId),
            ),
          ),
        )
        .all()
        .map((board) => [board.id, board]),
    );
    for (const item of input.mapping) {
      if (!shots.has(item.shotId)) {
        return fail(
          "suggestion_shot_mismatch",
          "invalid_relation",
          "Shot is not in this breakdown",
        );
      }
      const board = boards.get(item.storyboardId);
      if (!board || board.scriptEpisodeId !== input.scriptEpisodeId) {
        return fail(
          "suggestion_storyboard_mismatch",
          "invalid_relation",
          "Storyboard is not in this episode",
        );
      }
    }
    let created = 0;
    let superseded = 0;
    const skipped: { storyboardId: string; reason: "no_values" }[] = [];
    const timestamp = now();
    for (const item of input.mapping) {
      const shot = shots.get(item.shotId) as ShotRow;
      const board = boards.get(item.storyboardId) as typeof storyboards.$inferSelect;
      const suggested = suggestionValuesFromShot(shot, input.fields);
      if (Object.keys(suggested).length === 0) {
        skipped.push({ storyboardId: item.storyboardId, reason: "no_values" });
        continue;
      }
      const replaced = tx
        .update(storyboardReferenceSuggestions)
        .set({ state: "superseded", updatedAt: timestamp })
        .where(
          and(
            eq(storyboardReferenceSuggestions.storyboardId, item.storyboardId),
            eq(storyboardReferenceSuggestions.state, "pending"),
          ),
        )
        .run();
      superseded += replaced.changes;
      const current = storyboardValues(board);
      tx.insert(storyboardReferenceSuggestions)
        .values({
          id: newId("rsg"),
          projectId: input.projectId,
          storyboardId: item.storyboardId,
          breakdownId: input.breakdownId,
          shotId: item.shotId,
          suggested,
          baseline: Object.fromEntries(
            Object.keys(suggested).map((key) => [key, current[key as keyof SuggestedValues]]),
          ),
          fieldStates: Object.fromEntries(Object.keys(suggested).map((key) => [key, "pending"])),
          adoptedPrevious: {},
          createdAt: timestamp,
          updatedAt: timestamp,
        })
        .run();
      created += 1;
    }
    return domainSuccess({ created, superseded, skipped });
  });
}

function loadSuggestion(
  db: Db,
  projectId: string,
  suggestionId: string,
): SuggestionRow | undefined {
  return db
    .select()
    .from(storyboardReferenceSuggestions)
    .where(
      and(
        eq(storyboardReferenceSuggestions.id, suggestionId),
        eq(storyboardReferenceSuggestions.projectId, projectId),
      ),
    )
    .get();
}

/** `suggested` 里真有的字段才可采纳 / 忽略；返回非法字段则调用失败。 */
function validFieldList(row: SuggestionRow, fields: readonly SuggestionField[]): boolean {
  const known = new Set(Object.keys(row.suggested));
  return fields.every((field) => known.has(field));
}

/**
 * 采纳 / 忽略建议的若干字段（单事务）。
 *
 * 采纳经 `applyStoryboardEdit` 只写所选字段（值取 `suggested`），所以不会重置提示词状态；
 * 返回的 `previous` 是写之前分镜的这些字段值，同时存进 `adopted_previous` 供撤销。
 * `applyStoryboardEdit` 报错则整个事务回滚。全部字段都不再 `pending` 时建议置 `resolved`。
 */
export function resolveStoryboardSuggestion(
  db: Db,
  input: {
    projectId: string;
    suggestionId: string;
    adopt: readonly SuggestionField[];
    dismiss: readonly SuggestionField[];
  },
): DomainResult<{ suggestion: SuggestionRecord; previous: SuggestedValues }> {
  return runInTransaction(
    db,
    (tx) => {
      const row = loadSuggestion(tx, input.projectId, input.suggestionId);
      if (!row) return fail("suggestion_not_found", "not_found", "Suggestion not found");
      if (row.state !== "pending") {
        return fail("suggestion_not_pending", "invalid_transition", "Suggestion is not pending");
      }
      const adopt = [...new Set(input.adopt)];
      const dismiss = [...new Set(input.dismiss)].filter((field) => !adopt.includes(field));
      if (!validFieldList(row, [...adopt, ...dismiss])) {
        return fail(
          "suggestion_invalid_input",
          "invalid_input",
          "Field is not part of the suggestion",
        );
      }
      const states = { ...row.fieldStates };
      const stillPending = (field: SuggestionField) => states[field] === "pending";
      const toAdopt = adopt.filter(stillPending);
      const toDismiss = dismiss.filter(stillPending);
      let previous: SuggestedValues = {};
      const adoptedPrevious: Record<string, unknown> = { ...row.adoptedPrevious };
      if (toAdopt.length > 0) {
        const board = tx
          .select()
          .from(storyboards)
          .where(
            and(eq(storyboards.id, row.storyboardId), eq(storyboards.projectId, input.projectId)),
          )
          .get();
        if (!board)
          return fail("suggestion_storyboard_mismatch", "not_found", "Storyboard not found");
        const before = storyboardValues(board);
        previous = Object.fromEntries(
          toAdopt.map((field) => [field, before[field]]),
        ) as SuggestedValues;
        const suggested = row.suggested as SuggestedValues;
        const edited = applyStoryboardEdit(
          tx,
          input.projectId,
          row.storyboardId,
          Object.fromEntries(toAdopt.map((field) => [field, suggested[field]])),
        );
        if ("error" in edited) {
          throw new SuggestionEditRejected(edited.error);
        }
        for (const field of toAdopt) {
          states[field] = "adopted";
          adoptedPrevious[field] = before[field] ?? null;
        }
      }
      for (const field of toDismiss) states[field] = "dismissed";
      const resolved = Object.values(states).every((state) => state !== "pending");
      tx.update(storyboardReferenceSuggestions)
        .set({
          fieldStates: states,
          adoptedPrevious,
          state: resolved ? "resolved" : "pending",
          updatedAt: now(),
        })
        .where(eq(storyboardReferenceSuggestions.id, row.id))
        .run();
      const updated = loadSuggestion(tx, input.projectId, input.suggestionId) as SuggestionRow;
      return domainSuccess(
        { suggestion: toRecord(updated), previous },
        toAdopt.length > 0
          ? [
              projectChange("storyboards", {
                projectId: input.projectId,
                objectId: row.storyboardId,
              }),
            ]
          : [],
      );
    },
    mapSuggestionEditRejected,
  );
}

/** 采纳时分镜写入被拒：用异常触发事务回滚，外层映射成失败结果。 */
class SuggestionEditRejected extends Error {}

function mapSuggestionEditRejected(error: unknown) {
  if (error instanceof SuggestionEditRejected) {
    return fail("suggestion_edit_rejected", "invalid_input", error.message);
  }
  throw error;
}

/**
 * 撤销已采纳的字段（单事务）：只对 `adopted` 字段，且分镜当前值必须仍等于 `suggested`
 * （compare-and-swap），否则 `suggestion_revert_conflict`。恢复的是采纳前一刻的值而不是
 * `baseline`（用户在建议创建后又手改过分镜时两者不同）。撤销后字段与建议回到 `pending`；
 * 期间同分镜若已生成新的待处理建议，唯一索引冲突同样报 `suggestion_revert_conflict`，分镜不改。
 */
export function revertStoryboardSuggestion(
  db: Db,
  input: { projectId: string; suggestionId: string; fields: readonly SuggestionField[] },
): DomainResult<{ suggestion: SuggestionRecord }> {
  return runInTransaction(
    db,
    (tx) => {
      const row = loadSuggestion(tx, input.projectId, input.suggestionId);
      if (!row) return fail("suggestion_not_found", "not_found", "Suggestion not found");
      const fields = [...new Set(input.fields)];
      if (fields.length === 0 || !fields.every((field) => row.fieldStates[field] === "adopted")) {
        return fail("suggestion_revert_conflict", "version_conflict", "Field is not adopted");
      }
      const board = tx
        .select()
        .from(storyboards)
        .where(
          and(eq(storyboards.id, row.storyboardId), eq(storyboards.projectId, input.projectId)),
        )
        .get();
      if (!board)
        return fail("suggestion_storyboard_mismatch", "not_found", "Storyboard not found");
      const current = storyboardValues(board);
      const suggested = row.suggested as SuggestedValues;
      if (!fields.every((field) => valuesEqual(current[field], suggested[field]))) {
        return fail("suggestion_revert_conflict", "version_conflict", "Storyboard value changed");
      }
      const restore: Record<string, unknown> = {};
      for (const field of fields) {
        const previous = (row.adoptedPrevious as Record<string, unknown>)[field];
        // 采纳前该字段没有值（null）时无从恢复成「无」：保持当前值，只回退建议状态。
        if (previous !== null && previous !== undefined) restore[field] = previous;
      }
      if (Object.keys(restore).length > 0) {
        const edited = applyStoryboardEdit(tx, input.projectId, row.storyboardId, restore);
        if ("error" in edited) throw new SuggestionEditRejected(edited.error);
      }
      const states = { ...row.fieldStates };
      const previousMap = { ...row.adoptedPrevious } as Record<string, unknown>;
      for (const field of fields) {
        states[field] = "pending";
        delete previousMap[field];
      }
      tx.update(storyboardReferenceSuggestions)
        .set({
          fieldStates: states,
          adoptedPrevious: previousMap,
          state: "pending",
          updatedAt: now(),
        })
        .where(eq(storyboardReferenceSuggestions.id, row.id))
        .run();
      const updated = loadSuggestion(tx, input.projectId, input.suggestionId) as SuggestionRow;
      return domainSuccess({ suggestion: toRecord(updated) }, [
        projectChange("storyboards", { projectId: input.projectId, objectId: row.storyboardId }),
      ]);
    },
    (error) => {
      if (error instanceof SuggestionEditRejected) {
        return fail("suggestion_edit_rejected", "invalid_input", error.message);
      }
      // 部分唯一索引冲突：期间同分镜又生成了新的待处理建议。
      if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
        return fail("suggestion_revert_conflict", "version_conflict", "A newer suggestion exists");
      }
      throw error;
    },
  );
}

/**
 * 在事务里跑命令；业务失败以返回值表达（事务正常提交，失败路径上调用方没有写过任何行），
 * 抛出的异常触发回滚并交给 `onError` 映射成失败结果，映射不了的重新抛出。
 */
function runInTransaction<T>(
  db: Db,
  run: (tx: DbTransaction) => DomainResult<T>,
  onError?: (error: unknown) => ReturnType<typeof fail>,
): DomainResult<T> {
  try {
    return db.transaction(run);
  } catch (error) {
    if (onError) return onError(error);
    throw error;
  }
}
