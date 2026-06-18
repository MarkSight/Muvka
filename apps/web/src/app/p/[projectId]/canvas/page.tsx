"use client";

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { useProjectRatio } from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { InfiniteCanvas } from "@/components/canvas/InfiniteCanvas";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * Infinite Canvas — one per script episode. An episode must be selected (only
 * episodes of the current project are offered) before the canvas is shown.
 */
export default function CanvasPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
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
      <div className="flex items-center gap-3">
        <h1 className="shrink-0 text-lg font-semibold text-white">{t.canvas}</h1>
        {rows.length > 0 && (
          <select
            className="input w-[32rem] min-w-72 max-w-full"
            value={episodeId ?? ""}
            onChange={(e) => setEpisodeId(e.target.value)}
            aria-label={t.selectEpisode}
          >
            {rows.map((ep) => (
              <option key={ep.id} value={ep.id}>
                EP{ep.episode} {ep.name}
              </option>
            ))}
          </select>
        )}
      </div>

      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} className="min-h-0 flex-1" />
      ) : rows.length === 0 ? (
        <div className="panel p-4 text-sm text-zinc-500">{t.noEpisodes}</div>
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
