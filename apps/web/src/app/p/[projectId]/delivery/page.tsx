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
  if (data.tracks.length === 0) {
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
    </div>
  );
}

async function loadDeliveryData(projectId: string): Promise<DeliveryData> {
  const response = await api<{
    tracks?: DeliveryTrack[];
    candidates?: DeliveryCandidate[];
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
  };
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
