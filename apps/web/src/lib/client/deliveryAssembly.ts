/**
 * 成片装配的客户端读模型（D-513）：逐集 × 画幅的预检视图、格子状态判定、阻断原因汇总与合集快照类型。
 *
 * 数据通道：`GET delivery/episodes/:id/readiness`（预检 + 当前时间线）→ 本模块 → 交付页矩阵的每一格；
 * `GET delivery/compilations[/:id]` → 合集面板。写操作在各组件里经 `serverActions.submitAction` 发出。
 * 边界：阻断的唯一事实来源是服务端 `deliveryAssemblyReadiness`；这里只按它返回的原因决定呈现，不重复判定。
 * 格子状态（互斥，按此优先级）：已有时间线时按其有效状态——排队 / 运行 = 装配中，成功且未过期 = 已装配，
 * 过期 = 需重新装配，失败 / 取消 = 失败；没有时间线（或仍是预览）时有阻断原因 = 阻断，否则 = 未装配。
 * 草稿模式：只在草稿下降级为警告的原因（`draftOnly`）不算阻断；正式模式把它们并入阻断。
 * 不变量：只有处于装配中的格子才轮询，其余格子靠操作后的失效刷新。
 */
import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";

/** 预检的阻断原因（服务端 `AssemblyBlocker` + 集层面的 `no_tracks`）；每个码在诊断字典里有白话。 */
export const ASSEMBLY_BLOCKERS = [
  "no_tracks",
  "no_selected_video",
  "track_without_shots",
  "source_stale",
  "source_unverifiable",
  "source_gate_failed",
  "source_gate_unchecked",
  "aspect_mixed",
  "aspect_not_deliverable",
  "aspect_mismatch",
  "dialogue_audio_missing",
  "dialogue_audio_stale",
  "dialogue_exceeds_clip",
  "source_below_720p",
] as const;

export type AssemblyAspect = "9:16" | "16:9";
export const ASSEMBLY_ASPECTS: readonly AssemblyAspect[] = ["9:16", "16:9"];

export interface TrackReadinessView {
  trackId: string;
  order: number;
  sourceCandidateId: string | null;
  /** 任何模式都阻断的原因。 */
  blockers: string[];
  /** 只阻断正式装配、草稿装配降级为警告的原因。 */
  draftOnly: string[];
  gateBasis: "gate_pass" | "manual_gate_decision" | null;
  sourceShortEdgePx: number | null;
  dialogue: "present" | "missing" | "none";
}

export interface TimelineRefView {
  id: string;
  status: string;
  effectiveStatus: string;
  stale: boolean;
  outputCandidateId: string | null;
  /** 成片文件的 Data Root 相对引用；同名 `.srt` 并列在旁。服务端未提供时为空，播放与下载入口随之隐藏。 */
  outputPath?: string | null;
}

export interface ReadinessView {
  ready: boolean;
  draftOnly: boolean;
  draft: boolean;
  episodeBlockers: string[];
  tracks: TrackReadinessView[];
  sourceHash: string;
  timelineKey: string;
  timeline: TimelineRefView | null;
}

export type CellPhase = "blocked" | "unassembled" | "processing" | "succeeded" | "stale" | "failed";

/** 某一轨（或集层面）的阻断原因汇总；`trackId` 为 null 表示集层面。 */
export interface BlockerGroup {
  trackId: string | null;
  order: number;
  codes: string[];
}

/** 当前模式下的全部阻断原因：集层面在前，各轨按镜序；草稿模式不含 `draftOnly`。 */
export function blockerGroups(readiness: ReadinessView, draft: boolean): BlockerGroup[] {
  const groups: BlockerGroup[] = [];
  if (readiness.episodeBlockers.length > 0) {
    groups.push({ trackId: null, order: -1, codes: [...readiness.episodeBlockers] });
  }
  for (const track of [...readiness.tracks].sort((a, b) => a.order - b.order)) {
    const codes = [...track.blockers, ...(draft ? [] : track.draftOnly)];
    if (codes.length > 0) groups.push({ trackId: track.trackId, order: track.order, codes });
  }
  return groups;
}

export function cellPhase(readiness: ReadinessView, draft: boolean): CellPhase {
  const timeline = readiness.timeline;
  if (timeline) {
    const status = timeline.effectiveStatus;
    if (status === "queued" || status === "running") return "processing";
    if (status === "succeeded" && !timeline.stale) return "succeeded";
    if (status === "stale" || timeline.stale) return "stale";
    if (status === "failed" || status === "cancelled") return "failed";
  }
  return blockerGroups(readiness, draft).length > 0 ? "blocked" : "unassembled";
}

/** 页面此刻看到的 `trackId → 源视频候选 id`，随装配请求交回，服务端据此识别页面是否已过期。 */
export function expectedSelections(readiness: ReadinessView): Record<string, string> {
  return Object.fromEntries(
    readiness.tracks.flatMap((track) =>
      track.sourceCandidateId ? [[track.trackId, track.sourceCandidateId] as const] : [],
    ),
  );
}

/** 制作页对应镜头的跳转地址（沿用交付页既有的 `focus=videoTrack:` 约定）。 */
export function productionTrackHref(projectId: string, episodeId: string, trackId: string): string {
  return `/p/${projectId}/production?${new URLSearchParams({
    scriptEpisodeId: episodeId,
    focus: `videoTrack:${trackId}`,
  }).toString()}`;
}

/** 成片同名字幕文件的引用（装配产物把 `.srt` 并列在 `.mp4` 旁）。 */
export function srtPathFor(outputPath: string): string {
  return outputPath.replace(/\.mp4$/i, ".srt");
}

export const readinessQueryKey = (
  projectId: string,
  episodeId: string,
  aspect: string,
  locale: string,
  draft: boolean,
) => ["delivery-readiness", projectId, episodeId, aspect, locale, draft] as const;

/** 一格的预检；装配中每 2 秒刷新一次，其余靠操作后失效。 */
export function useEpisodeReadiness(input: {
  projectId: string;
  episodeId: string;
  aspect: string;
  locale: string;
  draft: boolean;
}) {
  const { projectId, episodeId, aspect, locale, draft } = input;
  return useQuery({
    queryKey: readinessQueryKey(projectId, episodeId, aspect, locale, draft),
    queryFn: () =>
      api<ReadinessView>(
        `/api/projects/${projectId}/delivery/episodes/${episodeId}/readiness?${new URLSearchParams({
          aspect,
          locale,
          draft: draft ? "true" : "false",
        }).toString()}`,
      ),
    refetchInterval: (query) => {
      const status = query.state.data?.timeline?.effectiveStatus;
      return status === "queued" || status === "running" ? 2000 : false;
    },
  });
}

// ── 合集 ────────────────────────────────────────────────────────────────

export interface CompilationRow {
  id: string;
  compilationKey: string;
  aspectRatio: string;
  locale: string;
  status: string;
  updatedAt: number;
}

export interface CompilationMemberView {
  id: string;
  ord: number;
  scriptEpisodeId: string;
  timelineId: string;
  outputCandidateId: string;
}

export interface CompilationSnapshotView {
  compilation: CompilationRow & {
    taskId: string | null;
    outputCandidateId: string | null;
    errorCode: string | null;
    outputPath?: string | null;
  };
  members: CompilationMemberView[];
  effectiveStatus: string;
  stale: boolean;
  staleReason: string | null;
}

export const compilationsQueryKey = (projectId: string) =>
  ["delivery-compilations", projectId] as const;

export const compilationQueryKey = (projectId: string, compilationId: string) =>
  ["delivery-compilation", projectId, compilationId] as const;

export function useCompilationList(projectId: string) {
  return useQuery({
    queryKey: compilationsQueryKey(projectId),
    queryFn: () =>
      api<{ compilations: CompilationRow[] }>(`/api/projects/${projectId}/delivery/compilations`),
  });
}

/** 合集快照；排队 / 运行中每 2 秒刷新。 */
export function useCompilationSnapshot(projectId: string, compilationId: string | null) {
  return useQuery({
    enabled: compilationId !== null,
    queryKey: compilationQueryKey(projectId, compilationId ?? ""),
    queryFn: () =>
      api<CompilationSnapshotView>(
        `/api/projects/${projectId}/delivery/compilations/${compilationId}`,
      ),
    refetchInterval: (query) => {
      const status = query.state.data?.effectiveStatus;
      return status === "queued" || status === "running" ? 2000 : false;
    },
  });
}
