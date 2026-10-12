/**
 * 成片装配预检读模型（D-504、D-506、D-507）：逐轨回答「能否装配、为什么不能、是否只能做草稿」，并算装配源哈希。
 *
 * 数据通道：`videoTracks` / 已选视频候选 / 分镜与逐句 TTS / 项目素材选择 → 本模块 → 装配路由（预检、入队前复核）
 * 与 `delivery_assembly` worker（执行开头再跑一次，输入可能在排队期间变化）。路由与 worker 调同一个函数，
 * 阻断的唯一事实来源在这里。
 * 边界：只读，不写库、不跑 ffmpeg、不生成任何东西。唯一的外部读取是源视频尺寸探测（`probeVideoSize`，
 * 默认走 `probeDeliveryMedia`），测试经 `deps` 注入。门证据与陈旧判定也经 `deps` 注入，默认用既有只读函数。
 *
 * 阻断分两层（U-2）：`blockers` 是任何模式都阻断的硬原因；`draftOnly` 是只阻断正式装配、草稿装配降级为警告的原因
 * （缺 TTS 对白、对白超出镜头、源短边 < 720、无快照的旧候选）。
 * `assemblySourceHash` 是纯函数：同样的事实得到同样的哈希；重做 TTS、换配音文件、换源视频候选、改素材选择都会改变它。
 */
import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  materializeForProvider,
  storyboards,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { canonicalJsonStringify } from "@markartland/shared/canonicalJson";
import { and, asc, eq, inArray } from "drizzle-orm";
import { resolveContinuityStaleness } from "./continuityStaleness";
import { listProjectSoundChoices } from "./dataObjects/projectSoundChoiceCommands";
import { listSoundEntries } from "./dataObjects/soundLibraryCommands";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { DELIVERY_ASPECT_RATIOS, deliveryProfileForAspect } from "./deliveryProfiles";
import { type TimelineShotFact, resolveShotFacts } from "./deliveryTimeline";
import {
  type ResolveMediaCandidateGateInput,
  resolveMediaCandidateGateEvidence,
} from "./mediaCandidates";
import { loadShotDialogueLines } from "./shotDialogueTimeline";
import { resolveTrackAspect } from "./trackAspect";

/** 轨成片配方版本；配方（滤镜、编码参数）一改就升，进装配哈希让旧成片读时过期。 */
export const ASSEMBLY_RECIPE_VERSION = 1;
/**
 * 源与交付画框的显示比偏差上限（相对值，2%）：超出不做隐式裁切或加黑边（D-504）。
 * H3 768P 竖屏实测 768×1344，与 9:16 偏差 1.56%，所以不能用 1%。读模型与轨成片 owner 共用本常量。
 */
export const ASSEMBLY_ASPECT_TOLERANCE = 0.02;
/** 正式装配的源短边下限，单位 px（D-504、主稿 D-326）。 */
const MIN_SOURCE_SHORT_EDGE_PX = 720;

export type AssemblyBlocker =
  | "no_selected_video"
  | "track_without_shots"
  | "source_stale"
  | "source_unverifiable"
  | "source_gate_failed"
  | "source_gate_unchecked"
  | "aspect_mixed"
  | "aspect_not_deliverable"
  | "aspect_mismatch"
  | "dialogue_audio_missing"
  | "dialogue_exceeds_clip"
  | "source_below_720p";

export interface AssemblyReadinessInput {
  projectId: string;
  scriptEpisodeId: string;
  aspect: string;
  locale: string;
  draft: boolean;
}

export interface TrackReadiness {
  trackId: string;
  order: number;
  sourceCandidateId: string | null;
  /** 任何模式都阻断的原因。 */
  blockers: AssemblyBlocker[];
  /** 只阻断正式装配、草稿装配降级为警告的原因。 */
  draftOnly: AssemblyBlocker[];
  /** 源视频采用依据：门通过，或人工批准（保留审核记录）；没有可用依据为 null。 */
  gateBasis: "gate_pass" | "manual_gate_decision" | null;
  sourceShortEdgePx: number | null;
  /** 对白状态：`none` 本轨没有台词；`present` 台词都有 TTS 预混；`missing` 有台词缺预混。 */
  dialogue: "present" | "missing" | "none";
}

export interface AssemblyReadiness {
  /** 每条轨都没有任何阻断原因：可正式装配。 */
  ready: boolean;
  /** 不能正式装配，但没有硬阻断：只能做草稿装配。 */
  draftOnly: boolean;
  episodeBlockers: "no_tracks"[];
  tracks: TrackReadiness[];
  /** 装配源哈希（sha256 十六进制）；`timelineKey` 取前 16 位。 */
  sourceHash: string;
}

export interface AssemblyReadinessDeps {
  staleness: (
    db: MarkArtLandDb,
    input: { projectId: string; trackId: string; candidateId: string },
  ) => { status: "fresh" | "stale" | "unverifiable"; snapshotIntegrity: string };
  gateEvidence: (
    db: MarkArtLandDb,
    input: ResolveMediaCandidateGateInput,
  ) => {
    status: string;
    stale: boolean;
    runId: string | null;
    manual: { decision: string } | null;
  };
  /** 探测源视频显示尺寸（px）；探测失败返回 null。 */
  probeVideoSize: (dataRef: string) => Promise<{ width: number; height: number } | null>;
}

const defaultDeps: AssemblyReadinessDeps = {
  staleness: (db, { projectId, trackId, candidateId }) =>
    resolveContinuityStaleness(db, {
      projectId,
      target: { kind: "video_track", videoTrackId: trackId, candidateId },
    }),
  gateEvidence: resolveMediaCandidateGateEvidence,
  probeVideoSize: async (dataRef) => {
    const probe = await probeDeliveryMedia({ mediaPath: materializeForProvider(dataRef) });
    if (probe.status !== "available") return null;
    const size = probe.facts.video.resolution;
    if (!size) return null;
    const rotation = Math.abs(probe.facts.video.rotationDegrees ?? 0) % 180;
    return rotation === 90 ? { width: size.height, height: size.width } : size;
  },
};

interface HashTrackFact {
  trackId: string;
  sourceCandidateId: string | null;
  gate: { runId: string | null; status: string; manualDecision: string | null } | null;
  shots: Array<{ id: string; audioPath: string | null; ttsTaskId: string | null }>;
}

export interface AssemblySourceFacts {
  tracks: HashTrackFact[];
  soundChoices: unknown[];
  soundPool: string[];
  aspect: string;
  locale: string;
  draft: boolean;
}

/** 装配源哈希：对规范 JSON 取 sha256。轨按集内顺序、素材选择与可选池已排序，入参顺序不影响结果。 */
export function assemblySourceHash(facts: AssemblySourceFacts): string {
  return createHash("sha256")
    .update(canonicalJsonStringify({ recipeVersion: ASSEMBLY_RECIPE_VERSION, ...facts }))
    .digest("hex");
}

function dialogueLineCount(videoDesc: unknown): number {
  const dialogue = (videoDesc as { dialogue?: unknown } | null)?.dialogue;
  if (!Array.isArray(dialogue)) return 0;
  return dialogue.filter((entry) => typeof (entry as { line?: unknown })?.line === "string").length;
}

function push(list: AssemblyBlocker[], blocker: AssemblyBlocker) {
  if (!list.includes(blocker)) list.push(blocker);
}

/** 对一集在给定画幅 / 语言 / 草稿模式下做装配预检。 */
export async function deliveryAssemblyReadiness(
  db: MarkArtLandDb,
  input: AssemblyReadinessInput,
  deps: AssemblyReadinessDeps = defaultDeps,
): Promise<AssemblyReadiness> {
  const { projectId, scriptEpisodeId, aspect } = input;
  const rows = db
    .select()
    .from(videoTracks)
    .where(
      and(eq(videoTracks.projectId, projectId), eq(videoTracks.scriptEpisodeId, scriptEpisodeId)),
    )
    .orderBy(asc(videoTracks.order), asc(videoTracks.id))
    .all();
  const profile = (DELIVERY_ASPECT_RATIOS as readonly string[]).includes(aspect)
    ? deliveryProfileForAspect(aspect)
    : null;

  const tracks: TrackReadiness[] = [];
  const hashTracks: HashTrackFact[] = [];
  for (const track of rows) {
    const blockers: AssemblyBlocker[] = [];
    const draftOnly: AssemblyBlocker[] = [];
    let gateBasis: TrackReadiness["gateBasis"] = null;
    let shortEdge: number | null = null;
    let dialogue: TrackReadiness["dialogue"] = "none";
    let gateFact: HashTrackFact["gate"] = null;

    const shots = resolveShotFacts(db, projectId, scriptEpisodeId, track.id, track.storyboardId);
    const shotFacts: TimelineShotFact[] = shots.ok ? shots.value : [];
    if (!shots.ok) push(blockers, "track_without_shots");

    const candidate = track.selectedCandidateId
      ? db
          .select()
          .from(videoCandidates)
          .where(
            and(
              eq(videoCandidates.projectId, projectId),
              eq(videoCandidates.trackId, track.id),
              eq(videoCandidates.id, track.selectedCandidateId),
            ),
          )
          .get()
      : undefined;
    if (!candidate || candidate.state !== "succeeded" || !candidate.filePath) {
      push(blockers, "no_selected_video");
    } else {
      // 源门证据：通过或人工批准才可用；无快照旧候选只算草稿条件（U-2），其余未过一律硬阻断。
      const evidence = deps.gateEvidence(db, {
        projectId,
        candidateKind: "video_candidate",
        candidateId: candidate.id,
        filePath: candidate.filePath,
        generationSnapshotRef: candidate.generationSnapshotRef,
        inputFingerprint: candidate.inputFingerprint,
        legacyErrorReason: candidate.errorReason,
      });
      gateFact = {
        runId: evidence.runId,
        status: evidence.status,
        manualDecision: evidence.manual?.decision ?? null,
      };
      const legacy = evidence.status === "legacy_unverifiable";
      if (!legacy) {
        const staleness = deps.staleness(db, {
          projectId,
          trackId: track.id,
          candidateId: candidate.id,
        });
        if (staleness.status === "stale") push(blockers, "source_stale");
        else if (staleness.status === "unverifiable") push(blockers, "source_unverifiable");
      }
      if (evidence.status === "pass") gateBasis = "gate_pass";
      else if (evidence.status === "manual" && evidence.manual?.decision === "approve")
        gateBasis = "manual_gate_decision";
      else if (evidence.status === "fail" || evidence.status === "manual")
        push(blockers, "source_gate_failed");
      else if (legacy) push(draftOnly, "source_gate_unchecked");
      else push(blockers, "source_gate_unchecked");

      // 画幅与几何（D-504）：请求画幅必须可交付，且集内每条轨的画幅都等于它。
      if (!profile) push(blockers, "aspect_not_deliverable");
      else if (resolveTrackAspect(db, projectId, track.id).aspect !== aspect)
        push(blockers, "aspect_mixed");
      else {
        const size = await deps.probeVideoSize(candidate.filePath);
        if (!size) push(blockers, "source_unverifiable");
        else {
          shortEdge = Math.min(size.width, size.height);
          const target = profile.resolution.width / profile.resolution.height;
          const deviation = Math.abs(size.width / size.height / target - 1);
          if (deviation > ASSEMBLY_ASPECT_TOLERANCE) push(blockers, "aspect_mismatch");
          else if (shortEdge < MIN_SOURCE_SHORT_EDGE_PX) push(draftOnly, "source_below_720p");
        }
      }
    }

    // 对白（D-507）：有台词的镜头必须有 TTS 预混；逐句时间轴终点不得超出本镜时长。
    if (shotFacts.length > 0) {
      const shotRows = db
        .select({
          id: storyboards.id,
          durationSec: storyboards.durationSec,
          videoDesc: storyboards.videoDesc,
        })
        .from(storyboards)
        .where(
          and(
            eq(storyboards.projectId, projectId),
            inArray(
              storyboards.id,
              shotFacts.map((shot) => shot.id),
            ),
          ),
        )
        .all();
      const spoken = shotRows.filter((row) => dialogueLineCount(row.videoDesc) > 0);
      if (spoken.length > 0) {
        const audioById = new Map(shotFacts.map((shot) => [shot.id, shot.dialogue.audioPath]));
        const missing = spoken.some((row) => !audioById.get(row.id));
        dialogue = missing ? "missing" : "present";
        if (missing) push(draftOnly, "dialogue_audio_missing");
        else if (
          spoken.some((row) => {
            const end = Math.max(
              0,
              ...loadShotDialogueLines(db, projectId, row.id).map((l) => l.endMs),
            );
            return end > row.durationSec * 1000;
          })
        )
          push(draftOnly, "dialogue_exceeds_clip");
      }
    }

    tracks.push({
      trackId: track.id,
      order: track.order,
      sourceCandidateId: candidate?.id ?? null,
      blockers,
      draftOnly,
      gateBasis,
      sourceShortEdgePx: shortEdge,
      dialogue,
    });
    hashTracks.push({
      trackId: track.id,
      sourceCandidateId: track.selectedCandidateId,
      gate: gateFact,
      shots: shotFacts.map((shot) => ({ id: shot.id, ...shot.dialogue })),
    });
  }

  const context = {
    projectId,
    actor: "system" as const,
    source: "task" as const,
    operationId: "assembly-readiness",
  };
  const soundChoices = listProjectSoundChoices(db, context)
    .map((row) => ({
      targetKind: row.targetKind,
      targetKey: row.targetKey,
      category: row.category,
      entryId: row.entryId,
      disabled: row.disabled,
    }))
    .sort((a, b) => canonicalJsonStringify(a).localeCompare(canonicalJsonStringify(b)));
  const soundPool = listSoundEntries(db, context, { state: "active" })
    .filter((entry) => entry.qaState === "passed")
    .map((entry) => entry.id)
    .sort();

  const episodeBlockers: "no_tracks"[] = tracks.length === 0 ? ["no_tracks"] : [];
  const hardBlocked = episodeBlockers.length > 0 || tracks.some((t) => t.blockers.length > 0);
  const anyDraftOnly = tracks.some((t) => t.draftOnly.length > 0);
  return {
    ready: !hardBlocked && !anyDraftOnly,
    draftOnly: !hardBlocked && anyDraftOnly,
    episodeBlockers,
    tracks,
    sourceHash: assemblySourceHash({
      tracks: hashTracks,
      soundChoices,
      soundPool,
      aspect,
      locale: input.locale,
      draft: input.draft,
    }),
  };
}
