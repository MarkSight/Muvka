"use client";

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeSelect } from "@/components/EpisodeSelect";
import { MediaPreview, useProjectRatio } from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { InfiniteCanvas } from "@/components/canvas/InfiniteCanvas";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

interface PromoCanvasSummary {
  storyboards: Array<{
    imagePath: string | null;
    generationState: string;
  }>;
  tracks: Array<{
    state: string;
    selectedCandidateId: string | null;
  }>;
}

type ClipCompletionState = "draft" | "processing" | "ready" | "done" | "blocked";

function clipCompletionState(
  episode: Pick<EpisodeSummary, "extractState" | "errorReason">,
  summary?: PromoCanvasSummary,
): ClipCompletionState {
  if (episode.errorReason || episode.extractState === "failed") return "blocked";
  const tracks = summary?.tracks ?? [];
  if (tracks.length > 0 && tracks.every((track) => track.state === "succeeded")) return "done";
  if (
    isActiveGenerationState(episode.extractState) ||
    tracks.some((track) => isActiveGenerationState(track.state))
  ) {
    return "processing";
  }
  return episode.extractState === "succeeded" ? "ready" : "draft";
}

function clipCompletionLabel(t: Dict, state: ClipCompletionState): string {
  if (state === "blocked") return t.state_failed;
  if (state === "processing") return t.state_generating;
  if (state === "done") return t.state_succeeded;
  return t.ready;
}

/**
 * Infinite Canvas — one per script episode. An episode must be selected (only
 * episodes of the current project are offered) before the canvas is shown.
 */
export default function CanvasPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });

  if (project.data?.project.projectType === "game_promo") {
    return <PromoCanvasPage projectId={projectId} />;
  }

  return <LegacyCanvasPage projectId={projectId} />;
}

function LegacyCanvasPage({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const [episodeId, setEpisodeId] = useState<string | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      8000,
      (data) => data?.episodes,
    ),
  });
  const rows = episodes.data?.episodes ?? [];

  useEffect(() => {
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="shrink-0 text-18 font-medium text-fg-heading">{t.canvas}</h1>
        {rows.length > 0 && (
          <EpisodeSelect
            value={episodeId ?? ""}
            onChange={setEpisodeId}
            ariaLabel={t.selectEpisode}
            episodes={rows}
          />
        )}
      </div>

      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} className="min-h-0 flex-1" />
      ) : rows.length === 0 ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.noEpisodes}</div>
      ) : !episodeId ? null : (
        <div className="min-h-0 flex-1">
          <InfiniteCanvas
            key={episodeId}
            projectId={projectId}
            episodeId={episodeId}
            ratio={ratio}
          />
        </div>
      )}
    </div>
  );
}

function PromoCanvasPage({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const [episodeId, setEpisodeId] = useState<string | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      8000,
      (data) => data?.episodes,
    ),
  });
  const rows = episodes.data?.episodes ?? [];
  const summaries = useQueries({
    queries: rows.map((clip) => ({
      queryKey: ["promo-canvas-summary", projectId, clip.id],
      queryFn: async (): Promise<PromoCanvasSummary> => {
        const [storyboardResult, trackResult] = await Promise.all([
          api<{ storyboards: PromoCanvasSummary["storyboards"] }>(
            `/api/projects/${projectId}/storyboards?scriptEpisodeId=${clip.id}&view=summary`,
          ),
          api<{ tracks: PromoCanvasSummary["tracks"] }>(
            `/api/projects/${projectId}/tracks?scriptEpisodeId=${clip.id}&view=summary`,
          ),
        ]);
        return { storyboards: storyboardResult.storyboards, tracks: trackResult.tracks };
      },
    })),
  });

  useEffect(() => {
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  const text = t as unknown as Record<string, string>;
  return (
    <div className="flex h-[calc(100vh-3rem)] min-h-0 flex-col gap-3">
      <h1 className="shrink-0 text-18 font-medium text-fg-heading">{t.canvas}</h1>
      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} className="min-h-0 flex-1" />
      ) : rows.length === 0 ? (
        <div className="panel p-4 text-14 text-fg-subtle">{t.noEpisodes}</div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3">
          <aside
            data-testid="promo-clip-selector"
            className="panel w-64 shrink-0 overflow-y-auto p-2"
            aria-label={t.canvas}
          >
            <div className="mb-2 px-2 text-12 font-medium uppercase tracking-wide text-fg-subtle">
              {t.canvas}
            </div>
            <div className="space-y-1">
              {rows.map((clip, index) => {
                const summary = summaries[index]?.data;
                const state = clipCompletionState(clip, summary);
                const thumbnail = summary?.storyboards.find((row) => row.imagePath)?.imagePath;
                return (
                  <button
                    key={clip.id}
                    type="button"
                    data-testid="promo-clip-selector-item"
                    className={`flex w-full items-center gap-2 rounded-xl p-2 text-left transition-colors ${episodeId === clip.id ? "bg-accent-soft ring-1 ring-accent" : "hover:bg-hover"}`}
                    aria-pressed={episodeId === clip.id}
                    onClick={() => setEpisodeId(clip.id)}
                  >
                    <div
                      data-testid="promo-clip-thumbnail"
                      /* §7.3 F0 微缩略：48×64 的列表首帧，用登记形状 4px。 */
                      className="h-12 w-16 shrink-0 overflow-hidden rounded-keycap border border-line bg-surface"
                    >
                      {thumbnail ? (
                        <MediaPreview
                          projectId={projectId}
                          src={thumbnail}
                          kind="image"
                          ratio="16:9"
                          state="succeeded"
                          alt={interpolateMessage(t.canvasThumbnailAlt, { name: clip.name })}
                          className="h-full w-full"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center text-10 text-fg-disabled">
                          {t.canvasThumbnailPlaceholder}
                        </div>
                      )}
                    </div>
                    <span className="min-w-0 flex-1 truncate text-12 text-fg">
                      {clip.name ||
                        interpolateMessage(t.canvasClipFallbackName, { episode: clip.episode })}
                    </span>
                    <span
                      data-testid="clip-completion-badge"
                      /* §2.4 D-006 状态五态：blocked → danger，done → success，
                          其余沿用中性（processing 由 clipCompletionLabel 承担文案）。 */
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-10 ${
                        state === "blocked"
                          ? "bg-status-danger-soft text-status-danger-fg"
                          : state === "done"
                            ? "bg-status-success-soft text-status-success-fg"
                            : state === "processing"
                              ? "bg-status-running-soft text-status-running-fg"
                              : "bg-chip text-fg-muted"
                      }`}
                    >
                      {clipCompletionLabel(t, state)}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
          {episodeId && (
            <div className="min-h-0 min-w-0 flex-1">
              <InfiniteCanvas
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                ratio={ratio}
                promoMode
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
