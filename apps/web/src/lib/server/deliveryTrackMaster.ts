/**
 * 轨成片（track master）owner（D-501 / D-502）：由轨的已选视频候选衍生交付画框的 `video_composite` 候选，
 * 并为它取得交付门禁证据。
 *
 * 数据通道：`video_tracks.selected_candidate_id` → 源 `video_candidates` 字节 → `buildTrackMasterFfmpegArgs`
 * 确定性变换（画框、24 fps、去音轨）→ Data Root `storage/intermediate/track-master/…` → `media_candidates` 一行
 * （快照 `kind: "track_master"`）→ `evaluateAndRecordDeliveryGate`（规格实测 + 继承源候选门证据）→ 门 `pass` 才选中。
 * 边界：只读源视频，不重生成、不改轨选中；轨成片是中间件，时间线对 `selectedCompositeId` 的约束
 * （已选中、`succeeded`、有文件、存在对它当前 `pass` 的门 run）一条不放宽；门没过就不选中。
 * 幂等：同轨同源同配方（`inputFingerprint` 相同）且字节仍在时直接复用，不再跑 ffmpeg。
 * 选中语义：只取消同轨其它「轨成片」（快照 kind 为 track_master）的选中；宣发写的无快照 `video_composite`
 * 不受影响。新轨成片一旦生成，旧的就对应已被取代的源，无论新门是否通过都取消其选中，避免时间线继续引用它。
 * 单位与路径：库里存 data ref（相对、正斜杠）；宿主绝对路径只在本函数内部用于 ffmpeg 与探测。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type MarkArtLandDb,
  materializeForProvider,
  mediaCandidates,
  resolveDataPath,
  toDataRef,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { canonicalJsonStringify } from "@markartland/shared/canonicalJson";
import { and, eq } from "drizzle-orm";
import { ASSEMBLY_RECIPE_VERSION } from "./deliveryAssemblyReadiness";
import {
  type DeliverySourceSelectionCheck,
  evaluateAndRecordDeliveryGate,
} from "./deliveryGateEvaluator";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  DELIVERY_ASPECT_RATIOS,
  type DeliveryAspectRatio,
  deliveryProfileForAspect,
  trackMasterSpecForAspect,
} from "./deliveryProfiles";
import {
  FfmpegAbortedError,
  TRACK_MASTER_FPS,
  buildTrackMasterFfmpegArgs,
  runFfmpeg,
} from "./ffmpeg";
import { mediaCandidateBodyHash, resolveMediaCandidateGateEvidence } from "./mediaCandidates";

/** 源候选门证据里本模块用到的字段（`MediaCandidateGateEvidence` 的子集，便于测试注入）。 */
export interface SourceGateEvidence {
  status: string;
  stale: boolean;
  runId: string | null;
  manual: { decision: string; reviewerId: string; reason: string } | null;
}

export interface TrackMasterDeps {
  /** 取源视频候选的门证据；默认走与采用路由同口径的 `resolveMediaCandidateGateEvidence`。 */
  gateEvidence: (
    db: MarkArtLandDb,
    input: {
      projectId: string;
      candidateKind: "video_candidate";
      candidateId: string;
      filePath: string | null;
      generationSnapshotRef: string | null;
      inputFingerprint: string | null;
      legacyErrorReason?: string | null;
    },
  ) => SourceGateEvidence;
  /** 探测源视频显示尺寸（px，已按旋转换算）与帧率；探测不到返回 null。入参是 data ref。 */
  probeSource: (
    dataRef: string,
  ) => Promise<{ width: number; height: number; fps: number | null } | null>;
  /** 跑 ffmpeg；参数数组原样传入，取消经 `signal`。 */
  runFfmpeg: (args: string[], options: { signal?: AbortSignal }) => Promise<unknown>;
  /** 轨成片门禁探测的注入点，仅测试用。 */
  gateProbe?: Parameters<typeof evaluateAndRecordDeliveryGate>[2]["probe"];
}

const defaultDeps: TrackMasterDeps = {
  gateEvidence: resolveMediaCandidateGateEvidence,
  probeSource: async (dataRef) => {
    const probe = await probeDeliveryMedia({ mediaPath: materializeForProvider(dataRef) });
    if (probe.status !== "available") return null;
    const size = probe.facts.video.resolution;
    if (!size) return null;
    const rotated = Math.abs(probe.facts.video.rotationDegrees ?? 0) % 180 === 90;
    return {
      width: rotated ? size.height : size.width,
      height: rotated ? size.width : size.height,
      fps: probe.facts.video.framesPerSecond,
    };
  },
  runFfmpeg: (args, options) => runFfmpeg(args, options),
};

export type TrackMasterErrorCode =
  | "invalid_aspect"
  | "no_selected_video"
  | "source_unverifiable"
  | "aspect_mismatch"
  | "track_master_failed"
  | "gate_record_failed";

export type TrackMasterResult =
  | {
      ok: true;
      candidateId: string;
      /** data ref。 */
      filePath: string;
      reused: boolean;
      /** 轨成片当前是否被选中（门 `pass` 才会选中）。 */
      selected: boolean;
      gateRunId: string;
      gateStatus: string;
    }
  | { ok: false; code: TrackMasterErrorCode };

export interface DeriveTrackMasterInput {
  projectId: string;
  trackId: string;
  aspect: DeliveryAspectRatio;
  signal?: AbortSignal;
}

/**
 * 源候选门证据 → 轨成片门的 `source.selection` 检查（D-502 / U-1）：
 * `pass` → pass；人工批准 → pass 且 `actual` 保留审核人与理由；人工否决 / `fail` / 已过期 → fail；
 * `warn` / `unavailable` / `legacy_unverifiable` → unchecked（正式装配被阻断，草稿除外）。
 */
export function mapSourceGateEvidence(evidence: SourceGateEvidence): DeliverySourceSelectionCheck {
  const ruleSource = "mediaCandidates.resolveMediaCandidateGateEvidence";
  const expected = { sourceGate: "pass_or_approved_manual" };
  const common = { ruleSource, expected };
  if (evidence.stale) {
    return { ...common, status: "fail", actual: { status: "stale" }, detail: "source_gate_stale" };
  }
  switch (evidence.status) {
    case "pass":
      return {
        ...common,
        status: "pass",
        actual: { basis: "gate_pass", sourceRunId: evidence.runId },
      };
    case "manual":
      if (evidence.manual?.decision === "approve") {
        return {
          ...common,
          status: "pass",
          actual: {
            basis: "manual_gate_decision",
            sourceRunId: evidence.runId,
            reviewerId: evidence.manual.reviewerId,
            reason: evidence.manual.reason,
          },
        };
      }
      return { ...common, status: "fail", actual: { status: "manual_not_approved" } };
    case "fail":
      return { ...common, status: "fail", actual: { status: "fail", sourceRunId: evidence.runId } };
    default:
      return {
        ...common,
        status: "unchecked",
        actual: { status: evidence.status },
        detail: `source_gate_${evidence.status}`,
      };
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 轨成片快照里只读 `kind`；解析不了的快照一律不当轨成片。 */
function isTrackMasterSnapshot(ref: string | null): boolean {
  if (!ref) return false;
  try {
    return (JSON.parse(ref) as { kind?: unknown }).kind === "track_master";
  } catch {
    return false;
  }
}

/** 同轨现有轨成片（任意状态的 `track_master` 快照行）。 */
function trackMasterRows(db: MarkArtLandDb, projectId: string, trackId: string) {
  return db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "video_track"),
        eq(mediaCandidates.targetId, trackId),
        eq(mediaCandidates.mediaKind, "video_composite"),
      ),
    )
    .all()
    .filter((row) => isTrackMasterSnapshot(row.generationSnapshotRef));
}

/**
 * 事务内选中 / 取消：同轨其它轨成片一律取消选中，`select` 为真再选中目标行。
 * 不经 `selectMediaCandidate`：后者按「图片 / 视频候选的连续性门」判定，口径与轨成片的门不同。
 */
function applyTrackMasterSelection(
  db: MarkArtLandDb,
  projectId: string,
  trackId: string,
  candidateId: string,
  select: boolean,
): void {
  const stale = trackMasterRows(db, projectId, trackId).filter(
    (row) => row.id !== candidateId && row.selected,
  );
  db.transaction((tx) => {
    for (const row of stale) {
      tx.update(mediaCandidates)
        .set({ selected: false, selectedAt: null })
        .where(eq(mediaCandidates.id, row.id))
        .run();
    }
    if (select) {
      tx.update(mediaCandidates)
        .set({ selected: true, selectedAt: now() })
        .where(eq(mediaCandidates.id, candidateId))
        .run();
    }
  });
}

/**
 * 对一条轨衍生（或复用）交付画幅的轨成片，并取门禁证据。
 *
 * 失败不抛业务错误而是返回 `ok: false` + 码；只有调用方取消（`FfmpegAbortedError`）原样抛出，
 * 半成品会被删除。门没过时候选仍保留（带证据，可查原因）但不选中。
 */
export async function deriveTrackMaster(
  db: MarkArtLandDb,
  input: DeriveTrackMasterInput,
  injected: Partial<TrackMasterDeps> = {},
): Promise<TrackMasterResult> {
  const deps: TrackMasterDeps = { ...defaultDeps, ...injected };
  const { projectId, trackId, aspect } = input;
  const profile = (DELIVERY_ASPECT_RATIOS as readonly string[]).includes(aspect)
    ? deliveryProfileForAspect(aspect)
    : null;
  if (!profile) return { ok: false, code: "invalid_aspect" };

  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  const source =
    track?.selectedCandidateId != null
      ? db
          .select()
          .from(videoCandidates)
          .where(
            and(
              eq(videoCandidates.projectId, projectId),
              eq(videoCandidates.trackId, trackId),
              eq(videoCandidates.id, track.selectedCandidateId),
            ),
          )
          .get()
      : undefined;
  if (!track || !source || source.state !== "succeeded" || !source.filePath) {
    return { ok: false, code: "no_selected_video" };
  }

  const sourceBodyHash = mediaCandidateBodyHash({ filePath: source.filePath });
  const size = sourceBodyHash ? await deps.probeSource(source.filePath) : null;
  if (!sourceBodyHash || !size) return { ok: false, code: "source_unverifiable" };

  const frame = profile.resolution;
  const specProfile = trackMasterSpecForAspect(aspect);
  const upscale = Math.min(size.width, size.height) < Math.min(frame.width, frame.height);
  const snapshotBody = {
    kind: "track_master",
    recipeVersion: ASSEMBLY_RECIPE_VERSION,
    sourceVideoCandidateId: source.id,
    sourceBodyHash,
    profileId: specProfile.id,
    frame: { w: frame.width, h: frame.height },
    fps: TRACK_MASTER_FPS,
    sourceFps: size.fps,
    upscale,
  };
  const canonicalHash = sha256(canonicalJsonStringify(snapshotBody));

  // 复用：同指纹、已落库且字节还在。
  const existing = trackMasterRows(db, projectId, trackId).find(
    (row) =>
      row.inputFingerprint === canonicalHash &&
      row.state === "succeeded" &&
      row.filePath &&
      existsSync(resolveDataPath(row.filePath)),
  );

  let candidateId: string;
  let filePath: string;
  let reused = false;
  if (existing?.filePath) {
    candidateId = existing.id;
    filePath = existing.filePath;
    reused = true;
  } else {
    // ffmpeg 参数构建对画幅偏差（超 2% 容差）抛 `aspect_mismatch`，在落任何文件前就失败。
    let args: string[];
    const finalPath = resolveDataPath(
      `storage/intermediate/track-master/${projectId}/${trackId}/${canonicalHash.slice(0, 16)}.mp4`,
    );
    const tempPath = finalPath.replace(/\.mp4$/, ".tmp.mp4");
    try {
      args = buildTrackMasterFfmpegArgs({
        sourcePath: materializeForProvider(source.filePath),
        outputPath: tempPath,
        frame,
        source: { width: size.width, height: size.height },
      });
    } catch (error) {
      if (error instanceof Error && error.message === "aspect_mismatch") {
        return { ok: false, code: "aspect_mismatch" };
      }
      return { ok: false, code: "track_master_failed" };
    }
    mkdirSync(dirname(finalPath), { recursive: true });
    try {
      await deps.runFfmpeg(args, input.signal ? { signal: input.signal } : {});
      if (!existsSync(tempPath) || statSync(tempPath).size === 0) {
        throw new Error("track_master_empty_output");
      }
      await rename(tempPath, finalPath);
    } catch (error) {
      await rm(tempPath, { force: true });
      if (error instanceof FfmpegAbortedError || input.signal?.aborted) {
        throw error instanceof FfmpegAbortedError ? error : new FfmpegAbortedError();
      }
      return { ok: false, code: "track_master_failed" };
    }
    candidateId = newId("tmc");
    filePath = toDataRef(finalPath);
    db.insert(mediaCandidates)
      .values({
        id: candidateId,
        projectId,
        targetKind: "video_track",
        targetId: trackId,
        mediaKind: "video_composite",
        filePath,
        state: "succeeded",
        selected: false,
        generationSnapshotRef: JSON.stringify({ ...snapshotBody, canonicalHash }),
        inputFingerprint: canonicalHash,
        createdAt: now(),
      })
      .run();
  }

  // 门禁证据（D-502）：规格实测 + 继承源候选门证据；源侧任何一项变化都落到新指纹、新运行。
  const evidence = deps.gateEvidence(db, {
    projectId,
    candidateKind: "video_candidate",
    candidateId: source.id,
    filePath: source.filePath,
    generationSnapshotRef: source.generationSnapshotRef,
    inputFingerprint: source.inputFingerprint,
    legacyErrorReason: source.errorReason,
  });
  const masterBodyHash = mediaCandidateBodyHash({ filePath });
  const gateFingerprint = sha256(
    canonicalJsonStringify({
      masterBodyHash,
      sourceVideoCandidateId: source.id,
      sourceBodyHash,
      sourceGateRunId: evidence.runId,
      sourceGateStatus: evidence.status,
      sourceGateStale: evidence.stale,
      manual: evidence.manual,
      recipeVersion: ASSEMBLY_RECIPE_VERSION,
    }),
  );
  const gate = await evaluateAndRecordDeliveryGate(
    db,
    {
      projectId,
      actor: "system",
      source: "task",
      operationId: `track-master:${trackId}`,
    },
    {
      candidateKind: "media_candidate",
      candidateId,
      sourceFingerprint: gateFingerprint,
      mediaPath: resolveDataPath(filePath),
      profile: specProfile,
      visualPolicy: "inherited_from_source",
      sourceSelection: mapSourceGateEvidence(evidence),
      ...(input.signal || deps.gateProbe
        ? { probe: { ...(input.signal ? { signal: input.signal } : {}), ...deps.gateProbe } }
        : {}),
    },
  );
  if (!gate.ok) return { ok: false, code: "gate_record_failed" };

  const passed = gate.value.status === "pass";
  applyTrackMasterSelection(db, projectId, trackId, candidateId, passed);
  return {
    ok: true,
    candidateId,
    filePath,
    reused,
    selected: passed,
    gateRunId: gate.value.run.id,
    gateStatus: gate.value.status,
  };
}
