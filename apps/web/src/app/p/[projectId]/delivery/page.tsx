"use client";

import { MediaPreview } from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import React, { type ReactNode, useMemo, useState } from "react";

const DELIVERY_ASPECTS = ["16:9", "9:16"] as const;
type DeliveryAspect = (typeof DELIVERY_ASPECTS)[number];
type DeliveryFilterKey = "narrativeStyle" | "stylePack" | "character" | "duration" | "status";
type DeliveryStatus = "complete" | "missing" | "processing" | "blocked";

/**
 * Data-level placeholder for clips without a labeled narrative style / style
 * pack. Kept locale-neutral so filter matching is stable; it is rendered
 * through `t.deliveryUnlabeled`.
 */
const UNLABELED_SENTINEL = "__unlabeled__";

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
      <DeliveryStatePanel title={t.delivery}>
        <LoadingPanel label={t.loading} />
      </DeliveryStatePanel>
    );
  }

  if (tracks.error) {
    if (isPermissionDenied(tracks.error)) {
      return <DeliveryStatePanel title={t.deliveryDeniedTitle} message={t.deliveryDeniedMessage} />;
    }

    return (
      <DeliveryStatePanel
        title={t.deliveryErrorTitle}
        message={t.deliveryErrorMessage}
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
    return <DeliveryStatePanel title={t.delivery} message={t.deliveryEmptyMessage} />;
  }

  const groups = buildDeliveryGroups(data);
  const visibleGroups = groups.filter((group) => matchesDeliveryFilters(group, filters));
  const options = deliveryFilterOptions(groups);

  return (
    <div className="space-y-6">
      <header>
        <p className="text-xs uppercase tracking-wide text-accent">delivery</p>
        <h1 className="text-lg font-medium text-fg-heading">{t.delivery}</h1>
        <p className="mt-1 text-sm text-fg-subtle">{t.deliveryPageHint}</p>
      </header>

      {candidateSelection.error && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {t.deliverySelectFailed}
        </div>
      )}

      <DeliveryFilters
        filters={filters}
        options={options}
        onChange={(key, value) => setFilters((current) => ({ ...current, [key]: value }))}
      />

      <section className="space-y-3" aria-labelledby="delivery-grid-heading">
        <div className="flex items-center justify-between gap-3">
          <h2 id="delivery-grid-heading" className="text-base font-medium text-fg-heading">
            {t.deliveryGridTitle}
          </h2>
          <span className="text-xs text-fg-subtle tabular-nums">
            {interpolateMessage(t.deliveryGridCount, {
              shown: visibleGroups.length,
              total: groups.length,
            })}
          </span>
        </div>
        {visibleGroups.length === 0 ? (
          <div className="panel p-5 text-sm text-fg-muted" data-testid="delivery-filter-empty">
            {t.deliveryFilterEmpty}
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
        narrativeStyle: readString(brief.narrativeStyleId) || UNLABELED_SENTINEL,
        stylePack:
          readString(brief.stylePackId) ||
          readString(brief.sceneStyleId) ||
          readString(brief.sceneStyle) ||
          UNLABELED_SENTINEL,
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
  const { t } = useI18n();
  const localizeOption = (value: string) =>
    value === UNLABELED_SENTINEL ? t.deliveryUnlabeled : value;
  return (
    <section
      className="panel grid gap-3 p-4 sm:grid-cols-2 xl:grid-cols-5"
      aria-label={t.deliveryFilterAria}
    >
      <FilterSelect
        label={t.deliveryFilterNarrativeStyle}
        value={filters.narrativeStyle}
        options={options.narrativeStyles.map(localizeOption)}
        onChange={(value) => onChange("narrativeStyle", value)}
      />
      <FilterSelect
        label={t.deliveryFilterStylePack}
        value={filters.stylePack}
        options={options.stylePacks.map(localizeOption)}
        onChange={(value) => onChange("stylePack", value)}
      />
      <FilterSelect
        label={t.deliveryFilterCharacter}
        value={filters.character}
        options={options.characters}
        onChange={(value) => onChange("character", value)}
      />
      <FilterSelect
        label={t.deliveryFilterDuration}
        value={filters.duration}
        options={options.durations}
        onChange={(value) => onChange("duration", value)}
      />
      <FilterSelect
        label={t.deliveryFilterStatus}
        value={filters.status}
        options={[
          ["all", t.deliveryFilterAll],
          ["complete", t.deliveryStatus_complete],
          ["missing", t.deliveryStatus_missing],
          ["processing", t.deliveryStatus_processing],
          ["blocked", t.deliveryStatus_blocked],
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
  const { t } = useI18n();
  return (
    <label className="space-y-1 text-xs text-fg-muted">
      <span>{label}</span>
      <select
        aria-label={label}
        className="input w-full"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{t.deliveryFilterAll}</option>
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
  const { t } = useI18n();
  const localizeOption = (value: string) =>
    value === UNLABELED_SENTINEL ? t.deliveryUnlabeled : value;
  return (
    <article
      className="panel space-y-3 p-4"
      data-testid={`delivery-episode-${group.episode.id}`}
      data-delivery-status={group.status}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium text-fg">
            {group.episode.name ||
              interpolateMessage(t.deliveryEpisodeFallbackName, { episode: group.episode.episode })}
          </h3>
          <p className="mt-1 text-xs text-fg-subtle">
            {localizeOption(group.narrativeStyle)} · {localizeOption(group.stylePack)} ·{" "}
            {group.duration || t.deliveryDurationUnlabeled}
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
  const { t } = useI18n();
  // Same route param the page itself reads. Read here rather than threaded
  // through a new prop so the migration stays className-only (P1).
  const { projectId } = useParams<{ projectId: string }>();
  return (
    <div
      className={`overflow-hidden rounded-xl border bg-surface ${
        cell.missing ? "border-dashed border-line" : "border-line"
      }`}
      data-testid={`delivery-cell-${cell.aspect}`}
      data-delivery-cell-status={cell.missing ? "missing" : "selected"}
    >
      <div className="flex items-center justify-between gap-2 p-3">
        <span className="text-sm font-medium text-fg">{aspectLabel(cell.aspect, t)}</span>
        <span
          className={`text-xs ${
            cell.missing ? "text-status-warning-fg" : "text-status-success-fg"
          }`}
        >
          {cell.missing
            ? required
              ? cell.aspect === "9:16"
                ? t.deliveryMissingVertical
                : t.deliveryMissingLandscape
              : t.deliveryUnconfigured
            : t.deliverySelected}
        </span>
      </div>
      {cell.candidate?.filePath ? (
        /* §7.3 F3 stage: MediaPreview is the single frame owner, so the delivery
           preview no longer wraps raw media in its own `aspect-video` box
           (2026-09-22 contract: pages must not re-apply aspect-ratio). */
        <MediaPreview
          projectId={projectId}
          src={cell.candidate.filePath}
          kind="video"
          ratio={cell.aspect}
          frame="stage"
          authorizedSrc
        />
      ) : (
        <div className="flex aspect-video items-center justify-center bg-letterbox px-4 text-center text-sm text-fg-subtle">
          {cell.candidate ? t.deliveryMediaPending : t.deliveryNoCandidate}
        </div>
      )}
      {cell.candidates.length > 0 && cell.track && (
        <div className="space-y-2 border-t border-line p-3" data-testid="delivery-candidates">
          <p className="text-xs uppercase tracking-wide text-fg-subtle">
            {t.deliveryCandidateVersions}
          </p>
          {cell.candidates.map((candidate) => {
            const selected = candidate.id === cell.track?.selectedCandidateId;
            const selectable = candidate.state === "succeeded" && Boolean(candidate.filePath);
            return (
              <div
                key={candidate.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-line/70 px-2 py-1.5"
                data-testid={`delivery-candidate-${candidate.id}`}
              >
                <span className="min-w-0 truncate text-xs text-fg-muted" title={candidate.id}>
                  {candidate.id}
                </span>
                {selected ? (
                  <button
                    type="button"
                    className="btn-ghost btn-xs shrink-0"
                    disabled={selectionPending}
                    onClick={() => onSelectCandidate(cell.track?.id ?? "", null)}
                  >
                    {t.deliveryDiscard}
                  </button>
                ) : (
                  selectable && (
                    <button
                      type="button"
                      className="btn-ghost btn-xs shrink-0"
                      disabled={selectionPending}
                      onClick={() => onSelectCandidate(cell.track?.id ?? "", candidate.id)}
                    >
                      {t.deliveryAdopt}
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
  const { t } = useI18n();
  const labels: Record<DeliveryStatus, string> = {
    complete: t.deliveryStatus_complete,
    missing: t.deliveryStatus_missing,
    processing: t.deliveryStatus_processing,
    blocked: t.deliveryStatus_blocked,
  };
  // §2.4 / D-006 five states: complete→success, processing→running, blocked→danger,
  // missing→neutral (not generated yet, no colour).
  const tone: Record<DeliveryStatus, string> = {
    complete: "border-status-success-border bg-status-success-soft text-status-success-fg",
    processing: "border-status-running-border bg-status-running-soft text-status-running-fg",
    blocked: "border-status-danger-border bg-status-danger-soft text-status-danger-fg",
    missing: "border-line bg-chip text-fg-muted",
  };
  return (
    <span className={`chip border ${tone[status]}`} data-testid="delivery-status">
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
  const { t } = useI18n();
  const gates = quality?.gates ?? [];
  const timelines = quality?.timelines ?? [];
  const profiles = quality?.profiles ?? [];
  const variants = quality?.variants ?? [];
  return (
    <section className="space-y-4" aria-labelledby="delivery-quality-heading">
      <div>
        <p className="text-xs uppercase tracking-wide text-accent-fg">quality lifecycle</p>
        <h2 id="delivery-quality-heading" className="mt-1 text-base font-medium text-fg-heading">
          {t.deliveryQualityTitle}
        </h2>
        <p className="mt-1 text-sm text-fg-subtle">{t.deliveryQualityHint}</p>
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
          <h3 id="delivery-timeline-heading" className="text-sm font-medium text-fg">
            {t.deliveryTimelineTitle}
          </h3>
          <p className="mt-1 text-xs text-fg-subtle">{t.deliveryTimelineHint}</p>
        </div>
        <span className="text-xs text-fg-subtle tabular-nums">
          {interpolateMessage(t.deliveryTimelineCount, { count: timelines.length })}
        </span>
      </div>
      {timelines.length === 0 ? (
        <QualityEmpty label={t.deliveryTimelineEmpty} />
      ) : (
        <div className="space-y-2" data-testid="delivery-timeline-list">
          {timelines.map((timeline) => {
            const status = timeline.effectiveStatus ?? timeline.status;
            return (
              <article
                key={timeline.id}
                className="rounded-lg border border-line/70 p-3"
                data-testid={`delivery-timeline-${timeline.id}`}
                data-timeline-status={status}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-sm text-fg">{timeline.timelineKey}</p>
                    <p className="mt-1 text-xs text-fg-subtle">
                      {timeline.aspectRatio} · {timeline.locale} ·{" "}
                      {interpolateMessage(t.deliveryTimelineItems, {
                        count: timeline.items?.length ?? 0,
                      })}
                      {timeline.taskId
                        ? interpolateMessage(t.deliveryTimelineTaskSuffix, {
                            taskId: timeline.taskId,
                          })
                        : ""}
                    </p>
                  </div>
                  <QualityBadge status={status} />
                </div>
                {(timeline.staleReason || timeline.errorCode) && (
                  <p className="mt-2 text-xs text-status-warning-fg">
                    {timeline.staleReason
                      ? interpolateMessage(t.deliveryTimelineStaleReason, {
                          reason: timeline.staleReason,
                        })
                      : interpolateMessage(t.deliveryTimelineFailedReason, {
                          code: timeline.errorCode ?? "",
                        })}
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
                        <p className="text-xs text-status-warning-fg">
                          {t.deliveryEditingProjectExportUnmapped.replace(
                            "{fields}",
                            (outcomes[timeline.id]?.unmapped ?? [])
                              .map((entry) => entry.field)
                              .join("、"),
                          )}
                        </p>
                      )}
                    {outcomes[timeline.id]?.ok === false && (
                      <p className="text-xs text-status-danger-fg">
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
  const { t } = useI18n();
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-gate-heading">
      <div>
        <h3 id="delivery-gate-heading" className="text-sm font-medium text-fg">
          {t.deliveryGateTitle}
        </h3>
        <p className="mt-1 text-xs text-fg-subtle">{t.deliveryGateHint}</p>
      </div>
      {gates.length === 0 ? (
        <QualityEmpty label={t.deliveryGateEmpty} />
      ) : (
        <div className="space-y-2" data-testid="delivery-gate-list">
          {gates.map((gate) => (
            <article
              key={gate.id}
              className="rounded-lg border border-line/70 p-3"
              data-testid={`delivery-gate-${gate.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 truncate text-xs text-fg-muted" title={gate.candidateId}>
                  {gate.candidateId}
                </p>
                <QualityBadge status={gate.applicability === "stale" ? "stale" : gate.status} />
              </div>
              <p className="mt-1 text-xs text-fg-subtle">
                {gate.applicability === "current"
                  ? t.deliveryGateCurrent
                  : gate.applicability === "stale"
                    ? t.deliveryGateStale
                    : gate.applicability === "legacy_unchecked"
                      ? t.deliveryGateLegacyUnchecked
                      : t.deliveryGateUnchecked}
              </p>
              {gate.manualDecision && (
                <p className="mt-2 text-xs text-fg">
                  {interpolateMessage(t.deliveryGateManualDecision, {
                    reviewer: gate.manualDecision.reviewer || t.deliveryGateNoReviewer,
                    reason: gate.manualDecision.reason || t.deliveryGateNoReason,
                  })}
                </p>
              )}
              {gate.checks && gate.checks.length > 0 && (
                <ul className="mt-2 space-y-1 text-xs text-fg-subtle">
                  {gate.checks.map((check) => (
                    <li key={check.id}>
                      {check.source}/{check.id}：{qualityStatusLabel(check.status, t)}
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
  const { t } = useI18n();
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-profile-heading">
      <div>
        <h3 id="delivery-profile-heading" className="text-sm font-medium text-fg">
          {t.deliveryProfileTitle}
        </h3>
        <p className="mt-1 text-xs text-fg-subtle">{t.deliveryProfileHint}</p>
      </div>
      {profiles.length === 0 ? (
        <QualityEmpty label={t.deliveryProfileEmpty} />
      ) : (
        <div className="grid gap-2 sm:grid-cols-2" data-testid="delivery-profile-list">
          {profiles.map((profile) => (
            <article
              key={profile.id}
              className="rounded-lg border border-line/70 p-3"
              data-testid={`delivery-profile-${profile.id}`}
            >
              <p className="text-sm text-fg">{profile.id}</p>
              <p className="mt-1 text-xs text-fg-subtle tabular-nums">
                {profile.aspectRatio} · {profile.resolution.width}×{profile.resolution.height}
              </p>
              <p className="mt-1 text-xs text-fg-muted">
                {profile.mode === "master_reframe"
                  ? t.deliveryProfileMasterReframe
                  : t.deliveryProfileNative}
              </p>
              {profile.safeArea && (
                <p className="mt-1 text-xs text-fg-subtle">
                  {interpolateMessage(t.deliveryProfileSafeArea, {
                    left: Math.round(profile.safeArea.left * 100),
                    top: Math.round(profile.safeArea.top * 100),
                  })}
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
  const { t } = useI18n();
  const tLabels = t as Record<string, string>;
  return (
    <section className="panel space-y-3 p-4" aria-labelledby="delivery-variant-heading">
      <div>
        <h3 id="delivery-variant-heading" className="text-sm font-medium text-fg">
          {t.deliveryVariantTitle}
        </h3>
        <p className="mt-1 text-xs text-fg-subtle">{t.deliveryVariantHint}</p>
      </div>
      {variants.length === 0 ? (
        <QualityEmpty label={t.deliveryVariantEmpty} />
      ) : (
        <div className="space-y-3" data-testid="delivery-variant-list">
          {variants.map((variant) => (
            <article
              key={variant.id}
              className="rounded-lg border border-line/70 p-3"
              data-testid={`delivery-variant-${variant.id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-sm text-fg">{variant.groupKey}</p>
                  <p className="mt-1 text-xs text-fg-subtle">
                    {interpolateMessage(t.deliveryVariantAxis, { axis: variant.axis })}
                  </p>
                </div>
                <QualityBadge status={variant.status} />
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[620px] text-left text-xs text-fg-muted tabular-nums">
                  <thead className="text-fg-subtle">
                    <tr>
                      <th className="pb-2 pr-3">{t.deliveryVariantColMember}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColCandidate}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColAspectLocale}</th>
                      <th className="pb-2 pr-3">{t.deliveryVariantColGate}</th>
                      <th className="pb-2 pr-3">{t.status}</th>
                      <th className="pb-2">{t.deliveryVariantColOutcome}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(variant.members ?? []).map((member) => (
                      <tr key={member.id} className="border-t border-line/50">
                        <td className="py-2 pr-3">
                          {member.isWinner
                            ? t.deliveryVariantPromoted
                            : member.isBaseline
                              ? t.deliveryVariantBaseline
                              : member.supersedesMemberId
                                ? t.deliveryVariantRegenerated
                                : t.deliveryVariantCandidate}
                        </td>
                        <td className="py-2 pr-3">{member.axisValue}</td>
                        <td className="py-2 pr-3">
                          {member.aspectRatio}/{member.locale}
                        </td>
                        <td className="py-2 pr-3">
                          {member.gateStatus
                            ? (tLabels[`deliveryQualityStatus_${member.gateStatus}`] ??
                              member.gateStatus)
                            : t.deliveryQualityStatus_unchecked}
                        </td>
                        <td className="py-2 pr-3">
                          {tLabels[`deliveryQualityStatus_${member.status}`] ?? member.status}
                        </td>
                        <td className="py-2">{formatOutcome(member.outcome, member.tags, t)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {variant.winnerMemberId ? (
                <p className="mt-2 text-xs text-status-success-fg">
                  {interpolateMessage(t.deliveryVariantWinner, {
                    reviewer: variant.winnerReviewer || t.deliveryGateNoReviewer,
                    reason: variant.winnerReason || t.deliveryGateNoReason,
                  })}
                </p>
              ) : (
                <p className="mt-2 text-xs text-fg-subtle">{t.deliveryVariantNoWinner}</p>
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
    <p className="rounded-lg border border-dashed border-line p-3 text-xs text-fg-subtle">
      {label}
    </p>
  );
}

function QualityBadge({ status }: { status: string }) {
  const { t } = useI18n();
  // §2.4 / D-006: the delivery gate/variant status is one of the five registered
  // states, so the badge takes the matching status triple rather than a neutral
  // chip. Unknown codes fall back to the neutral queued treatment.
  const tone: Record<string, string> = {
    succeeded: "border-status-success-border bg-status-success-soft text-status-success-fg",
    passed: "border-status-success-border bg-status-success-soft text-status-success-fg",
    running: "border-status-running-border bg-status-running-soft text-status-running-fg",
    pending: "border-status-running-border bg-status-running-soft text-status-running-fg",
    awaiting: "border-status-awaiting-border bg-status-awaiting-soft text-status-awaiting-fg",
    stale: "border-status-awaiting-border bg-status-awaiting-soft text-status-awaiting-fg",
    failed: "border-status-danger-border bg-status-danger-soft text-status-danger-fg",
    blocked: "border-status-danger-border bg-status-danger-soft text-status-danger-fg",
  };
  return (
    <span
      className={`chip border ${tone[status] ?? "border-line bg-chip text-fg-muted"}`}
      data-quality-status={status}
    >
      {qualityStatusLabel(status, t)}
    </span>
  );
}

function qualityStatusLabel(status: string, t: Dict): string {
  return (t as Record<string, string>)[`deliveryQualityStatus_${status}`] ?? status;
}

function formatOutcome(
  outcome: Record<string, unknown> | null | undefined,
  tags: Record<string, unknown> | undefined,
  t: Dict,
): string {
  const source = outcome ?? tags;
  if (!source || Object.keys(source).length === 0) return t.deliveryOutcomeUnrecorded;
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
  return duration ? (duration.endsWith("s") ? duration : `${duration}s`) : "";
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

function aspectLabel(aspect: DeliveryAspect, t: Dict): string {
  return aspect === "16:9" ? t.deliveryAspectLandscape : t.deliveryAspectPortrait;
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
      <h1 className="text-lg font-medium text-fg-heading">{title}</h1>
      <div className="panel space-y-3 p-5" data-testid="delivery-state">
        {children}
        {message && <p className="text-sm text-fg-muted">{message}</p>}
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
