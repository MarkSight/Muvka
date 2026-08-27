"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import React, { type ReactNode, useMemo, useState } from "react";

const DELIVERY_ASPECTS = ["16:9", "9:16"] as const;
type DeliveryAspect = (typeof DELIVERY_ASPECTS)[number];
type DeliveryFilterKey = "narrativeStyle" | "stylePack" | "character" | "duration" | "status";
type DeliveryStatus = "complete" | "missing" | "processing" | "blocked";

interface DeliveryTrack {
  id: string;
  scriptEpisodeId: string | null;
  order: number;
  aspectRatio: string | null;
  durationSec: number;
  state: string;
  failureReason: string | null;
  selectedCandidateId: string | null;
}

interface DeliveryCandidate {
  id: string;
  trackId: string;
  filePath: string | null;
  state: string;
  errorReason?: string | null;
}

interface DeliveryEpisode {
  id: string;
  episode: number;
  name: string;
  structured: Record<string, unknown>;
}

interface DeliveryData {
  tracks: DeliveryTrack[];
  candidates: DeliveryCandidate[];
  episodes: DeliveryEpisode[];
  deliveryQuality?: DeliveryQualityData;
}

type DeliveryGateStatus = "pass" | "manual" | "fail" | "stale" | "unchecked" | "pending";

interface DeliveryGateView {
  id: string;
  candidateId: string;
  status: DeliveryGateStatus;
  applicability?: "current" | "stale" | "legacy_unchecked" | "unchecked";
  manualDecision?: { reviewer?: string; reason?: string; decidedAt?: number } | null;
  checks?: Array<{ id: string; source: string; status: string; detail?: string }>;
}

interface DeliveryTimelineView {
  id: string;
  timelineKey: string;
  aspectRatio: string;
  locale: string;
  status: string;
  effectiveStatus?: string;
  staleReason?: string | null;
  taskId?: string | null;
  errorCode?: string | null;
  items?: Array<{ id: string; order: number; scriptEpisodeId: string; videoTrackId: string }>;
}

interface DeliveryProfileView {
  id: string;
  aspectRatio: string;
  resolution: { width: number; height: number };
  mode?: "native_generate" | "master_reframe";
  safeArea?: { left: number; right: number; top: number; bottom: number };
}

interface DeliveryVariantMemberView {
  id: string;
  candidateId: string;
  axisValue: string;
  aspectRatio: string;
  locale: string;
  status: string;
  gateStatus?: string | null;
  isBaseline?: boolean;
  isWinner?: boolean;
  supersedesMemberId?: string | null;
  tags?: Record<string, unknown>;
  outcome?: Record<string, unknown> | null;
}

interface DeliveryVariantGroupView {
  id: string;
  groupKey: string;
  axis: string;
  status: string;
  winnerMemberId?: string | null;
  winnerReviewer?: string | null;
  winnerReason?: string | null;
  winnerAt?: number | null;
  members?: DeliveryVariantMemberView[];
}

interface DeliveryQualityData {
  gates?: DeliveryGateView[];
  timelines?: DeliveryTimelineView[];
  profiles?: DeliveryProfileView[];
  variants?: DeliveryVariantGroupView[];
}

interface DeliveryCell {
  aspect: DeliveryAspect;
  track: DeliveryTrack | null;
  candidate: DeliveryCandidate | null;
  candidates: DeliveryCandidate[];
  missing: boolean;
}

interface DeliveryGroup {
  episode: DeliveryEpisode;
  narrativeStyle: string;
  stylePack: string;
  characters: string[];
  duration: string;
  requiredAspects: DeliveryAspect[];
  status: DeliveryStatus;
  cells: Record<DeliveryAspect, DeliveryCell>;
}

interface DeliveryFilters {
  narrativeStyle: string;
  stylePack: string;
  character: string;
  duration: string;
  status: "all" | DeliveryStatus;
}

type CandidateSelection = {
  trackId: string;
  candidateId: string | null;
};

export default function DeliveryPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const tracks = useQuery({
    queryKey: ["delivery-tracks", projectId],
    queryFn: () => loadDeliveryData(projectId),
  });
  const [filters, setFilters] = useState<DeliveryFilters>({
    narrativeStyle: "",
    stylePack: "",
    character: "",
    duration: "",
    status: "all",
  });
  const candidateSelection = useMutation({
    mutationFn: ({ trackId, candidateId }: CandidateSelection) =>
      api(`/api/projects/${projectId}/tracks/${trackId}`, {
        method: "PATCH",
        json: { selectedCandidateId: candidateId },
      }),
    onSuccess: () => {
      void tracks.refetch();
    },
  });

  if (tracks.isLoading) {
    return (
      <DeliveryStatePanel title="交付墙">
        <LoadingPanel label={t.loading} />
      </DeliveryStatePanel>
    );
  }

  if (tracks.error) {
    if (isPermissionDenied(tracks.error)) {
      return <DeliveryStatePanel title="无法访问交付墙" message="当前项目不允许查看交付墙。" />;
    }

    return (
      <DeliveryStatePanel
        title="交付墙加载失败"
        message="成片数据暂时无法读取，请稍后重试。"
        action={
          <button type="button" className="btn" onClick={() => void tracks.refetch()}>
            {t.retry}
          </button>
        }
      />
    );
  }

  const data = normalizeDeliveryData(tracks.data);
  if (data.tracks.length === 0 && !hasDeliveryQualityRecords(data.deliveryQuality)) {
    return (
      <DeliveryStatePanel
        title="交付墙"
        message="还没有可交付的成片。先在片段制作页完成视频生成，再回到这里查看。"
      />
    );
  }

  const groups = buildDeliveryGroups(data);
  const visibleGroups = groups.filter((group) => matchesDeliveryFilters(group, filters));
  const options = deliveryFilterOptions(groups);

  return (
    <div className="space-y-6">
      <header>
        <p className="text-xs uppercase tracking-wide text-accent">delivery</p>
        <h1 className="text-lg font-semibold text-white">交付墙</h1>
        <p className="mt-1 text-sm text-zinc-500">
          横竖画幅并排查看候选，按片段属性筛选交付状态并采用最终版本。
        </p>
      </header>

      {candidateSelection.error && (
        <div className="panel border-red-500/40 bg-red-950/30 p-3 text-sm text-red-200">
          候选选定失败，请稍后重试。
        </div>
      )}

      <DeliveryFilters
        filters={filters}
        options={options}
        onChange={(key, value) => setFilters((current) => ({ ...current, [key]: value }))}
      />

      <section className="space-y-3" aria-labelledby="delivery-grid-heading">
        <div className="flex items-center justify-between gap-3">
          <h2 id="delivery-grid-heading" className="text-base font-semibold text-white">
            成片网格
          </h2>
          <span className="text-xs text-zinc-500">
            {visibleGroups.length}/{groups.length} 个片段
          </span>
        </div>
        {visibleGroups.length === 0 ? (
          <div className="panel p-5 text-sm text-zinc-400" data-testid="delivery-filter-empty">
            没有符合当前筛选条件的片段。
          </div>
        ) : (
          <div className="space-y-4" data-testid="delivery-grid">
            {visibleGroups.map((group) => (
              <DeliveryEpisodeGroup
                key={group.episode.id}
                group={group}
                onSelectCandidate={(trackId, candidateId) =>
                  candidateSelection.mutate({ trackId, candidateId })
                }
                selectionPending={candidateSelection.isPending}
              />
            ))}
          </div>
        )}
      </section>

      <DeliveryQualityWall quality={data.deliveryQuality} projectId={projectId} />
    </div>
  );
}

async function loadDeliveryData(projectId: string): Promise<DeliveryData> {
  const response = await api<{
    tracks?: DeliveryTrack[];
    candidates?: DeliveryCandidate[];
    deliveryQuality?: DeliveryQualityData;
  }>(`/api/projects/${projectId}/tracks`);
  const tracks = response.tracks ?? [];
  const episodeIds = [
    ...new Set(tracks.map((track) => track.scriptEpisodeId).filter(Boolean)),
  ] as string[];
  const episodeResponses = await Promise.all(
    episodeIds.map((episodeId) =>
      api<{ episode?: DeliveryEpisode }>(`/api/projects/${projectId}/episodes/${episodeId}`),
    ),
  );

  return {
    tracks,
    candidates: response.candidates ?? [],
    deliveryQuality: response.deliveryQuality,
    episodes: episodeResponses
      .map((response) => response.episode)
      .filter((episode): episode is DeliveryEpisode => Boolean(episode)),
  };
}

function normalizeDeliveryData(value: unknown): DeliveryData {
  if (!value || typeof value !== "object") return { tracks: [], candidates: [], episodes: [] };
  const data = value as Partial<DeliveryData>;
  return {
    tracks: Array.isArray(data.tracks) ? data.tracks : [],
    candidates: Array.isArray(data.candidates) ? data.candidates : [],
    episodes: Array.isArray(data.episodes) ? data.episodes : [],
    deliveryQuality: normalizeDeliveryQuality(data.deliveryQuality),
  };
}

function normalizeDeliveryQuality(value: unknown): DeliveryQualityData | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const quality = value as Partial<DeliveryQualityData>;
  return {
    gates: Array.isArray(quality.gates) ? quality.gates : [],
    timelines: Array.isArray(quality.timelines) ? quality.timelines : [],
    profiles: Array.isArray(quality.profiles) ? quality.profiles : [],
    variants: Array.isArray(quality.variants) ? quality.variants : [],
  };
}

function hasDeliveryQualityRecords(quality: DeliveryQualityData | undefined): boolean {
  return Boolean(
    quality &&
      (quality.gates?.length ?? 0) +
        (quality.timelines?.length ?? 0) +
        (quality.profiles?.length ?? 0) +
        (quality.variants?.length ?? 0) >
        0,
  );
}

function buildDeliveryGroups(data: DeliveryData): DeliveryGroup[] {
  const episodesById = new Map(data.episodes.map((episode) => [episode.id, episode]));
  const candidatesById = new Map(data.candidates.map((candidate) => [candidate.id, candidate]));
  const tracksByEpisode = new Map<string, DeliveryTrack[]>();
  for (const track of data.tracks) {
    if (!track.scriptEpisodeId) continue;
    tracksByEpisode.set(track.scriptEpisodeId, [
      ...(tracksByEpisode.get(track.scriptEpisodeId) ?? []),
      track,
    ]);
  }

  return [...tracksByEpisode.entries()]
    .map(([episodeId, tracks]) => {
      const episode = episodesById.get(episodeId);
      if (!episode) return null;
      const brief = readClipBrief(episode);
      const requiredAspects = readRequiredAspects(brief);
      const cells = Object.fromEntries(
        DELIVERY_ASPECTS.map((aspect) => {
          const aspectTracks = tracks
            .filter((candidate) => normalizeAspect(candidate.aspectRatio) === aspect)
            .sort((left, right) => left.order - right.order);
          const track =
            aspectTracks.find((candidate) => candidate.selectedCandidateId) ??
            aspectTracks[0] ??
            null;
          const candidate = track?.selectedCandidateId
            ? (candidatesById.get(track.selectedCandidateId) ?? null)
            : null;
          return [
            aspect,
            {
              aspect,
              track,
              candidate,
              candidates: track ? data.candidates.filter((item) => item.trackId === track.id) : [],
              missing: !track || !track.selectedCandidateId || !candidate,
            } satisfies DeliveryCell,
          ];
        }),
      ) as Record<DeliveryAspect, DeliveryCell>;

      return {
        episode,
        narrativeStyle: readString(brief.narrativeStyleId) || "未标注",
        stylePack:
          readString(brief.stylePackId) ||
          readString(brief.sceneStyleId) ||
          readString(brief.sceneStyle) ||
          "未标注",
        characters: readStrings(brief.castAssetIds ?? brief.characterIds),
        duration: formatDuration(brief.durationTier ?? brief.durationSec ?? tracks[0]?.durationSec),
        requiredAspects,
        status: deliveryGroupStatus(cells, requiredAspects),
        cells,
      } satisfies DeliveryGroup;
    })
    .filter((group): group is DeliveryGroup => Boolean(group));
}

function deliveryGroupStatus(
  cells: Record<DeliveryAspect, DeliveryCell>,
  requiredAspects: readonly DeliveryAspect[],
): DeliveryStatus {
  const allCells = Object.values(cells);
  if (
    allCells.some(
      ({ track, candidate }) =>
        track?.failureReason ||
        candidate?.errorReason ||
        isBlockedState(track?.state) ||
        isBlockedState(candidate?.state),
    )
  ) {
    return "blocked";
  }
  if (
    allCells.some(
      ({ track, candidate }) =>
        isProcessingState(track?.state) || isProcessingState(candidate?.state),
    )
  ) {
    return "processing";
  }
  if (requiredAspects.every((aspect) => !cells[aspect]?.missing)) return "complete";
  return "missing";
}

function matchesDeliveryFilters(group: DeliveryGroup, filters: DeliveryFilters): boolean {
  return (
    (!filters.narrativeStyle || group.narrativeStyle === filters.narrativeStyle) &&
    (!filters.stylePack || group.stylePack === filters.stylePack) &&
    (!filters.character || group.characters.includes(filters.character)) &&
    (!filters.duration || group.duration === filters.duration) &&
    (filters.status === "all" || group.status === filters.status)
  );
}

function deliveryFilterOptions(groups: readonly DeliveryGroup[]) {
  return {
    narrativeStyles: unique(groups.map((group) => group.narrativeStyle)),
    stylePacks: unique(groups.map((group) => group.stylePack)),
    characters: unique(groups.flatMap((group) => group.characters)),
    durations: unique(groups.map((group) => group.duration)),
  };
}

function DeliveryFilters({
  filters,
  options,
  onChange,
}: {
  filters: DeliveryFilters;
  options: ReturnType<typeof deliveryFilterOptions>;
  onChange: (key: DeliveryFilterKey, value: string) => void;
}) {
  return (
    <section className="panel grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-5" aria-label="交付墙筛选">
      <FilterSelect
        label="叙事风格"
        value={filters.narrativeStyle}
        options={options.narrativeStyles}
        onChange={(value) => onChange("narrativeStyle", value)}
      />
      <FilterSelect
        label="画风包"
        value={filters.stylePack}
        options={options.stylePacks}
        onChange={(value) => onChange("stylePack", value)}
      />
      <FilterSelect
        label="出场角色"
        value={filters.character}
        options={options.characters}
        onChange={(value) => onChange("character", value)}
      />
      <FilterSelect
        label="时长档"
        value={filters.duration}
        options={options.durations}
        onChange={(value) => onChange("duration", value)}
      />
      <FilterSelect
        label="完成状态"
        value={filters.status}
        options={[
          ["all", "全部"],
          ["complete", "完成"],
          ["missing", "缺少画幅"],
          ["processing", "处理中"],
          ["blocked", "阻塞"],
        ]}
        onChange={(value) => onChange("status", value)}
      />
    </section>
  );
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly (string | readonly [string, string])[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="space-y-1 text-xs text-zinc-400">
      <span>{label}</span>
      <select
        aria-label={label}
        className="input w-full"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">全部</option>
        {options.map((option) => {
          const [optionValue, optionLabel] = Array.isArray(option) ? option : [option, option];
          return (
            <option key={optionValue} value={optionValue}>
              {optionLabel}
            </option>
          );
        })}
      </select>
    </label>
  );
}

function DeliveryEpisodeGroup({
  group,
  onSelectCandidate,
  selectionPending,
}: {
  group: DeliveryGroup;
  onSelectCandidate: (trackId: string, candidateId: string | null) => void;
  selectionPending: boolean;
}) {
  return (
    <article
      className="panel space-y-3 p-4"
      data-testid={`delivery-episode-${group.episode.id}`}
      data-delivery-status={group.status}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-200">
            {group.episode.name || `片段 ${group.episode.episode}`}
          </h3>
          <p className="mt-1 text-xs text-zinc-500">
            {group.narrativeStyle} · {group.stylePack} · {group.duration}
            {group.characters.length > 0 ? ` · ${group.characters.join("、")}` : ""}
          </p>
        </div>
        <DeliveryStatusBadge status={group.status} />
      </div>
      <div className="grid gap-3 md:grid-cols-2" data-testid="delivery-aspect-pair">
        {DELIVERY_ASPECTS.map((aspect) => (
          <DeliveryCellView
            key={aspect}
            cell={group.cells[aspect]}
            required={group.requiredAspects.includes(aspect)}
            onSelectCandidate={onSelectCandidate}
            selectionPending={selectionPending}
          />
        ))}
      </div>
    </article>
  );
}

function DeliveryCellView({
  cell,
  required,
  onSelectCandidate,
  selectionPending,
}: {
  cell: DeliveryCell;
  required: boolean;
  onSelectCandidate: (trackId: string, candidateId: string | null) => void;
  selectionPending: boolean;
}) {
  return (
    <div
      className={`overflow-hidden rounded border bg-surface ${
        cell.missing ? "border-dashed border-edge" : "border-edge"
      }`}
      data-testid={`delivery-cell-${cell.aspect}`}
      data-delivery-cell-status={cell.missing ? "missing" : "selected"}
    >
      <div className="flex items-center justify-between gap-2 p-3">
        <span className="text-sm font-semibold text-zinc-200">{aspectLabel(cell.aspect)}</span>
        <span className={`text-xs ${cell.missing ? "text-amber-300" : "text-emerald-300"}`}>
          {cell.missing
            ? required
              ? `缺${cell.aspect === "9:16" ? "竖屏" : "横屏"}`
              : "未配置"
            : "已选候选"}
        </span>
      </div>
      {cell.candidate?.filePath ? (
        <video
          className="aspect-video w-full bg-black object-contain"
          controls
          preload="metadata"
          src={cell.candidate.filePath}
        >
          <track kind="captions" srcLang="zh" label="字幕" src="data:text/vtt,WEBVTT" />
        </video>
      ) : (
        <div className="flex aspect-video items-center justify-center bg-black px-4 text-center text-sm text-zinc-500">
          {cell.candidate ? "候选已选，媒体文件待落盘" : "尚未选定该画幅的候选成片。"}
        </div>
      )}
      {cell.candidates.length > 0 && cell.track && (
        <div className="space-y-2 border-t border-edge p-3" data-testid="delivery-candidates">
          <p className="text-xs uppercase tracking-wide text-zinc-500">候选版本</p>
          {cell.candidates.map((candidate) => {
            const selected = candidate.id === cell.track?.selectedCandidateId;
            const selectable = candidate.state === "succeeded" && Boolean(candidate.filePath);
            return (
              <div
                key={candidate.id}
                className="flex items-center justify-between gap-2 rounded border border-edge/70 px-2 py-1.5"
                data-testid={`delivery-candidate-${candidate.id}`}
              >
                <span className="min-w-0 truncate text-xs text-zinc-400" title={candidate.id}>
                  {candidate.id}
                </span>
                {selected ? (
                  <button
                    type="button"
                    className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
                    disabled={selectionPending}
                    onClick={() => onSelectCandidate(cell.track?.id ?? "", null)}
                  >
                    废弃
                  </button>
                ) : (
                  selectable && (
                    <button
                      type="button"
                      className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
                      disabled={selectionPending}
                      onClick={() => onSelectCandidate(cell.track?.id ?? "", candidate.id)}
                    >
                      采用
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  const labels: Record<DeliveryStatus, string> = {
    complete: "完成",
    missing: "缺少画幅",
    processing: "处理中",
    blocked: "阻塞",
  };
  return (
    <span
      className="rounded border border-edge px-2 py-1 text-xs text-zinc-300"
      data-testid="delivery-status"
    >
      {labels[status]}
    </span>
  );
}

/**
 * This wall is a read-only adapter. Commands continue through their aggregate API owners:
 * selecting a short-form candidate remains the existing track relation, while timeline and
 * variant lifecycle changes are deliberately not recreated as client-side table writes.
 */
function DeliveryQualityWall({
  quality,
  projectId,
}: {
  quality: DeliveryQualityData | undefined;
  projectId: string;
}) {
  const gates = quality?.gates ?? [];
  const timelines = quality?.timelines ?? [];
  const profiles = quality?.profiles ?? [];
  const variants = quality?.variants ?? [];
  return (
    <section className="space-y-4" aria-labelledby="delivery-quality-heading">
      <div>
        <p className="text-xs uppercase tracking-wide text-accent">quality lifecycle</p>
        <h2 id="delivery-quality-heading" className="mt-1 text-base font-semibold text-white">
          长片与变体交付状态
        </h2>
        <p className="mt-1 text-sm text-zinc-500">
          保留成片网格的既有采用关系，并集中呈现冻结时间线、质量证据、交付模式与单轴变体决策。
        </p>
      </div>
      <DeliveryTimelinePanel timelines={timelines} projectId={projectId} />
      <div className="grid gap-4 xl:grid-cols-2">
        <DeliveryGatePanel gates={gates} />
        <DeliveryProfilePanel profiles={profiles} />
      </div>
      <DeliveryVariantPanel variants={variants} />
    </section>
  );
}

interface EditingProjectExportOutcome {
  ok: boolean;
  unmapped?: Array<{ itemId: string; field: string }>;
  missing?: Array<{ itemId: string; reason: string }>;
}

/** D-017: same-format download trigger used elsewhere in this app (see BranchIntegrityPanel). */
function downloadTextFile(filename: string, contents: string, mimeType: string) {
  const blob = new Blob([contents], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function DeliveryTimelinePanel({
  timelines,
  projectId,
}: {
  timelines: DeliveryTimelineView[];
  projectId: string;
}) {
  const { t } = useI18n();
  const [outcomes, setOutcomes] = useState<Record<string, EditingProjectExportOutcome>>({});
  const exportEditingProject = useMutation({
    mutationFn: async (timelineId: string) => {
      // Raw fetch, not the shared `api()` helper: a 422 "missing media" reply
      // is a normal outcome here, not a request failure — its body (the
      // `missing` list) must reach the UI, not be collapsed into a thrown Error.
      const res = await fetch(
        `/api/projects/${projectId}/delivery/timelines/${timelineId}/editing-project`,
      );
      const body = (await res.json()) as {
        xml?: string;
        unmapped?: Array<{ itemId: string; field: string }>;
        filename?: string;
        missing?: Array<{ itemId: string; reason: string }>;
      };
      return { timelineId, ok: res.ok, body };
    },
    onSuccess: ({ timelineId, ok, body }) => {
      if (ok && body.xml && body.filename) {
        downloadTextFile(body.filename, body.xml, "application/xml");
        setOutcomes((current) => ({
          ...current,
          [timelineId]: { ok: true, unmapped: body.unmapped ?? [] },
        }));
      } else {
        setOutcomes((current) => ({
          ...current,
          [timelineId]: { ok: false, missing: body.missing ?? [] },
        }));
      }
    },
  });

  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-timeline-heading">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 id="delivery-timeline-heading" className="text-sm font-semibold text-zinc-200">
            长片时间线
          </h3>
          <p className="mt-1 text-xs text-zinc-500">
            preview → queued → running → succeeded，可重试或标记 stale。
          </p>
        </div>
        <span className="text-xs text-zinc-500">{timelines.length} 条</span>
      </div>
      {timelines.length === 0 ? (
        <QualityEmpty label="尚无冻结时间线；已有短片仍可在上方交付墙浏览和采用。" />
      ) : (
        <div className="space-y-2" data-testid="delivery-timeline-list">
          {timelines.map((timeline) => {
            const status = timeline.effectiveStatus ?? timeline.status;
            return (
              <article
                key={timeline.id}
                className="rounded border border-edge/70 p-3"
                data-testid={`delivery-timeline-${timeline.id}`}
                data-timeline-status={status}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm text-zinc-200">{timeline.timelineKey}</p>
                    <p className="mt-1 text-xs text-zinc-500">
                      {timeline.aspectRatio} · {timeline.locale} · {timeline.items?.length ?? 0}{" "}
                      个片段
                      {timeline.taskId ? ` · 任务 ${timeline.taskId}` : ""}
                    </p>
                  </div>
                  <QualityBadge status={status} />
                </div>
                {(timeline.staleReason || timeline.errorCode) && (
                  <p className="mt-2 text-xs text-amber-200">
                    {timeline.staleReason
                      ? `输入已变化：${timeline.staleReason}`
                      : `失败原因：${timeline.errorCode}`}
                  </p>
                )}
                {status === "succeeded" && (
                  <div className="mt-2 space-y-1">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={
                        exportEditingProject.isPending &&
                        exportEditingProject.variables === timeline.id
                      }
                      onClick={() => exportEditingProject.mutate(timeline.id)}
                    >
                      {exportEditingProject.isPending &&
                      exportEditingProject.variables === timeline.id
                        ? t.deliveryEditingProjectExportPending
                        : t.deliveryEditingProjectExportAction}
                    </button>
                    {outcomes[timeline.id]?.ok &&
                      (outcomes[timeline.id]?.unmapped?.length ?? 0) > 0 && (
                        <p className="text-xs text-amber-300">
                          {t.deliveryEditingProjectExportUnmapped.replace(
                            "{fields}",
                            (outcomes[timeline.id]?.unmapped ?? [])
                              .map((entry) => entry.field)
                              .join("、"),
                          )}
                        </p>
                      )}
                    {outcomes[timeline.id]?.ok === false && (
                      <p className="text-xs text-red-400">
                        {t.deliveryEditingProjectExportMissing.replace(
                          "{items}",
                          (outcomes[timeline.id]?.missing ?? [])
                            .map((entry) => entry.itemId)
                            .join("、"),
                        )}
                      </p>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function DeliveryGatePanel({ gates }: { gates: DeliveryGateView[] }) {
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-gate-heading">
      <div>
        <h3 id="delivery-gate-heading" className="text-sm font-semibold text-zinc-200">
          交付 gate 证据
        </h3>
        <p className="mt-1 text-xs text-zinc-500">
          current、stale、unchecked、manual、fail 都保留原始检查和人工决定。
        </p>
      </div>
      {gates.length === 0 ? (
        <QualityEmpty label="尚无可展示的 gate 记录；旧项目不会因此被判为通过。" />
      ) : (
        <div className="space-y-2" data-testid="delivery-gate-list">
          {gates.map((gate) => (
            <article
              key={gate.id}
              className="rounded border border-edge/70 p-3"
              data-testid={`delivery-gate-${gate.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 truncate text-xs text-zinc-400" title={gate.candidateId}>
                  {gate.candidateId}
                </p>
                <QualityBadge status={gate.applicability === "stale" ? "stale" : gate.status} />
              </div>
              <p className="mt-1 text-xs text-zinc-500">
                {gate.applicability === "current"
                  ? "当前证据"
                  : gate.applicability === "stale"
                    ? "源或策略已变化"
                    : gate.applicability === "legacy_unchecked"
                      ? "旧记录待复核"
                      : "尚未完成检查"}
              </p>
              {gate.manualDecision && (
                <p className="mt-2 text-xs text-zinc-300">
                  人工审核：{gate.manualDecision.reviewer || "未署名"} ·{" "}
                  {gate.manualDecision.reason || "未填写原因"}
                </p>
              )}
              {gate.checks && gate.checks.length > 0 && (
                <ul className="mt-2 space-y-1 text-xs text-zinc-500">
                  {gate.checks.map((check) => (
                    <li key={check.id}>
                      {check.source}/{check.id}：{check.status}
                      {check.detail ? ` · ${check.detail}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function DeliveryProfilePanel({ profiles }: { profiles: DeliveryProfileView[] }) {
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-profile-heading">
      <div>
        <h3 id="delivery-profile-heading" className="text-sm font-semibold text-zinc-200">
          交付 profile 与重构图
        </h3>
        <p className="mt-1 text-xs text-zinc-500">
          native_generate 保持默认；master_reframe 必须显式选择且使用当前 gate 允许的主片。
        </p>
      </div>
      {profiles.length === 0 ? (
        <QualityEmpty label="尚无 profile 读模型；成片仍按其既有画幅显示。" />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2" data-testid="delivery-profile-list">
          {profiles.map((profile) => (
            <article
              key={profile.id}
              className="rounded border border-edge/70 p-3"
              data-testid={`delivery-profile-${profile.id}`}
            >
              <p className="text-sm text-zinc-200">{profile.id}</p>
              <p className="mt-1 text-xs text-zinc-500">
                {profile.aspectRatio} · {profile.resolution.width}×{profile.resolution.height}
              </p>
              <p className="mt-1 text-xs text-zinc-400">
                {profile.mode === "master_reframe" ? "主片重构（显式）" : "原生生成（默认）"}
              </p>
              {profile.safeArea && (
                <p className="mt-1 text-xs text-zinc-500">
                  安全区：{Math.round(profile.safeArea.left * 100)}% /{" "}
                  {Math.round(profile.safeArea.top * 100)}%
                </p>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function DeliveryVariantPanel({ variants }: { variants: DeliveryVariantGroupView[] }) {
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-variant-heading">
      <div>
        <h3 id="delivery-variant-heading" className="text-sm font-semibold text-zinc-200">
          变体对比与晋级
        </h3>
        <p className="mt-1 text-xs text-zinc-500">
          并排保留 baseline、候选、QC、任务、标签与结果；缺值不生成排名，只有 gate pass 可晋级。
        </p>
      </div>
      {variants.length === 0 ? (
        <QualityEmpty label="尚无单轴变体组。画幅和语言属于交付维度，不会被显示为实验轴。" />
      ) : (
        <div className="space-y-3" data-testid="delivery-variant-list">
          {variants.map((variant) => (
            <article
              key={variant.id}
              className="rounded border border-edge/70 p-3"
              data-testid={`delivery-variant-${variant.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm text-zinc-200">{variant.groupKey}</p>
                  <p className="mt-1 text-xs text-zinc-500">实验轴：{variant.axis}</p>
                </div>
                <QualityBadge status={variant.status} />
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[620px] text-left text-xs text-zinc-400">
                  <thead className="text-zinc-500">
                    <tr>
                      <th className="pb-2 pr-3">成员</th>
                      <th className="pb-2 pr-3">候选</th>
                      <th className="pb-2 pr-3">画幅/语言</th>
                      <th className="pb-2 pr-3">gate</th>
                      <th className="pb-2 pr-3">状态</th>
                      <th className="pb-2">结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(variant.members ?? []).map((member) => (
                      <tr key={member.id} className="border-t border-edge/50">
                        <td className="py-2 pr-3">
                          {member.isWinner
                            ? "晋级"
                            : member.isBaseline
                              ? "基线"
                              : member.supersedesMemberId
                                ? "重生成"
                                : "候选"}
                        </td>
                        <td className="py-2 pr-3">{member.axisValue}</td>
                        <td className="py-2 pr-3">
                          {member.aspectRatio}/{member.locale}
                        </td>
                        <td className="py-2 pr-3">{member.gateStatus ?? "unchecked"}</td>
                        <td className="py-2 pr-3">{member.status}</td>
                        <td className="py-2">{formatOutcome(member.outcome, member.tags)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {variant.winnerMemberId ? (
                <p className="mt-2 text-xs text-emerald-200">
                  晋级由 {variant.winnerReviewer || "未署名审核者"} 确认：
                  {variant.winnerReason || "未填写原因"}
                </p>
              ) : (
                <p className="mt-2 text-xs text-zinc-500">
                  尚未晋级；仅 current pass 成员可以调用既有晋级命令。
                </p>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function QualityEmpty({ label }: { label: string }) {
  return (
    <p className="rounded border border-dashed border-edge p-3 text-xs text-zinc-500">{label}</p>
  );
}

function QualityBadge({ status }: { status: string }) {
  return (
    <span
      className="rounded border border-edge px-2 py-1 text-xs text-zinc-300"
      data-quality-status={status}
    >
      {qualityStatusLabel(status)}
    </span>
  );
}

function qualityStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    pass: "通过",
    manual: "人工审核",
    fail: "失败",
    stale: "已过期",
    unchecked: "待检查",
    pending: "待检查",
    preview: "预览",
    queued: "排队",
    running: "处理中",
    succeeded: "已完成",
    failed: "失败",
    cancelled: "已取消",
    active: "进行中",
    promoted: "已晋级",
  };
  return labels[status] ?? status;
}

function formatOutcome(
  outcome: Record<string, unknown> | null | undefined,
  tags: Record<string, unknown> | undefined,
): string {
  const source = outcome ?? tags;
  if (!source || Object.keys(source).length === 0) return "未记录";
  return Object.entries(source)
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(" · ");
}

function readClipBrief(episode: DeliveryEpisode): Record<string, unknown> {
  const structured = episode.structured;
  const brief = structured?.clipBrief;
  return brief && typeof brief === "object" && !Array.isArray(brief)
    ? (brief as Record<string, unknown>)
    : {};
}

function readRequiredAspects(brief: Record<string, unknown>): DeliveryAspect[] {
  const aspects = readStrings(brief.aspects).filter((aspect): aspect is DeliveryAspect =>
    DELIVERY_ASPECTS.includes(aspect as DeliveryAspect),
  );
  return aspects.length > 0 ? aspects : [...DELIVERY_ASPECTS];
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(readString).filter(Boolean) : [];
}

function formatDuration(value: unknown): string {
  const duration =
    typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  return duration ? (duration.endsWith("s") ? duration : `${duration}s`) : "未标注时长";
}

function normalizeAspect(value: string | null): DeliveryAspect | null {
  return DELIVERY_ASPECTS.includes(value as DeliveryAspect) ? (value as DeliveryAspect) : null;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function isProcessingState(value: string | null | undefined): boolean {
  return value === "pending" || value === "queued" || value === "running" || value === "generating";
}

function isBlockedState(value: string | null | undefined): boolean {
  return value === "failed" || value === "blocked" || value === "expired";
}

function aspectLabel(aspect: DeliveryAspect): string {
  return aspect === "16:9" ? "横屏 16:9" : "竖屏 9:16";
}

function DeliveryStatePanel({
  title,
  message,
  children,
  action,
}: {
  title: string;
  message?: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold text-white">{title}</h1>
      <div className="panel space-y-3 p-5" data-testid="delivery-state">
        {children}
        {message && <p className="text-sm text-zinc-400">{message}</p>}
        {action}
      </div>
    </div>
  );
}

function isPermissionDenied(error: unknown): boolean {
  const code = error instanceof Error ? error.message.toLowerCase() : "";
  return [
    "forbidden",
    "permission_denied",
    "unauthorized",
    "request_failed_401",
    "request_failed_403",
  ].some((marker) => code === marker);
}
