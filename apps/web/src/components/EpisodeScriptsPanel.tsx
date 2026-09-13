"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StreamingTextView } from "@/components/StreamingOutput";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import {
  type GenerationStreamSlice,
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { useI18n } from "@/lib/i18n/provider";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { episodeEditorKey } from "./EpisodeScriptsPanel.logic";

export interface EpisodeSummary {
  id: string;
  episode: number;
  name: string;
  extractState: string;
  errorReason: string | null;
  version: number;
  updatedAt: number;
}

export interface EpisodeFull extends EpisodeSummary {
  content: string;
}

/**
 * The durable multi-episode script layer (Project 1:N ScriptEpisode): a
 * list of every generated EP script plus a view-first markdown editor for
 * the selected one. Episodes usually arrive from the agent's <scriptItem>
 * output; manual creation/editing is for fixes and imports.
 */
export function EpisodeScriptsPanel({
  projectId,
  onFocusEpisode,
}: {
  projectId: string;
  onFocusEpisode?: (episodeId: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      5000,
      (data) => data?.episodes,
    ),
  });

  const selected = useQuery({
    queryKey: ["episode", projectId, selectedId],
    queryFn: () =>
      api<{ episode: EpisodeFull }>(`/api/projects/${projectId}/episodes/${selectedId}`),
    enabled: !!selectedId,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
    queryClient.invalidateQueries({ queryKey: ["episode", projectId, selectedId] });
  };

  const create = useMutation({
    mutationFn: () =>
      api<{ episode: EpisodeFull }>(`/api/projects/${projectId}/episodes`, {
        method: "POST",
        json: {},
      }),
    onSuccess: (data) => {
      setSelectedId(data.episode.id);
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Failed to create episode";
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-create" });
    },
  });

  const save = useMutation({
    mutationFn: (next: { name: string; content: string }) =>
      api(`/api/projects/${projectId}/episodes/${selectedId}`, {
        method: "PUT",
        json: { ...next, expectedVersion: selected.data?.episode?.version ?? 0 },
      }),
    onSuccess: invalidate,
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Failed to save episode";
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-save" });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/${projectId}/episodes/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setSelectedId(null);
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : "Failed to delete episode";
      useFeedbackStore.getState().notify({ tone: "error", message, mergeKey: "episode-remove" });
    },
  });

  const removeSelectedEpisode = async () => {
    if (!selectedId) return;
    if (
      !(await confirm({
        title: t.deleteEpisodeTitle,
        message: t.deleteEpisodeBody,
        confirmLabel: t.delete,
        destructive: true,
      }))
    )
      return;
    remove.mutate(selectedId);
  };

  const rows = episodes.data?.episodes ?? [];
  const episode = selected.data?.episode;

  // The agent keys an episode script by its id (when the surface had it
  // selected) or by inferred episode number. Prefer whichever is live.
  const streamById = useGenerationStream(selectedId ? `episode_script:${selectedId}` : null);
  const streamByNum = useGenerationStream(episode ? `episode_script:ep#${episode.episode}` : null);
  const stream = pickActiveStream(streamById, streamByNum);

  // A new episode the agent is still writing has no row yet, so it can't be
  // selected — surface it as a read-only "incoming" card keyed by ep#/surface.
  const incoming = useGenerationStreamsByPrefix("episode_script:").filter(
    (s) => isStreaming(s) && !rows.some((ep) => s.key === `episode_script:${ep.id}`),
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-white">{t.episodeScripts}</h2>
        <div className="flex items-start gap-2">
          {incoming.length === 0 && (
            <CreativeDocumentGenerateButton
              projectId={projectId}
              target="episode_script"
              label={t.generateNextEpisode}
            />
          )}
          <button
            type="button"
            className="btn-ghost"
            disabled={create.isPending}
            onClick={() => create.mutate()}
          >
            {t.newEpisode}
          </button>
        </div>
      </div>

      {incoming.map((s) => (
        <div key={s.key} className="panel result-surface p-3">
          <StreamingTextView text={s.text} className="text-sm" plain />
        </div>
      ))}

      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} className="min-h-32" />
      ) : rows.length === 0 && incoming.length === 0 ? (
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "workflowGuideEmptyActionTitle",
            bodyKey: "noEpisodes",
            primaryCta: { labelKey: "newEpisode", onClick: () => create.mutate() },
          }}
        />
      ) : (
        <div className="panel divide-y divide-edge">
          {rows.map((ep) => (
            <button
              type="button"
              key={ep.id}
              className={`flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-zinc-800/50 ${
                selectedId === ep.id ? "bg-zinc-800/70" : ""
              }`}
              onClick={() => {
                onFocusEpisode?.(ep.id);
                setSelectedId(selectedId === ep.id ? null : ep.id);
              }}
            >
              <span className="chip bg-zinc-800 text-zinc-400">EP{ep.episode}</span>
              <span className="flex-1 truncate text-zinc-200">{ep.name || t.empty}</span>
              <span className="text-xs text-zinc-500">v{ep.version}</span>
              <span className="text-xs text-zinc-500">
                {new Date(ep.updatedAt).toLocaleString()}
              </span>
            </button>
          ))}
        </div>
      )}

      {selectedId &&
        (selected.isLoading ? (
          <LoadingPanel label={t.loading} className="min-h-[50vh]" />
        ) : (
          episode && (
            <MarkdownEditor
              key={episodeEditorKey(episode)}
              content={episode.content}
              title={episode.name}
              titlePlaceholder={t.episodeTitle}
              saving={save.isPending}
              onSave={({ content, title }) =>
                save.mutateAsync({ name: title ?? episode.name, content })
              }
              heightClass="min-h-[50vh]"
              streaming={stream ? { text: stream.text, active: isStreaming(stream) } : undefined}
              toolbar={
                <button
                  type="button"
                  className="btn-ghost text-red-400"
                  disabled={remove.isPending}
                  onClick={removeSelectedEpisode}
                >
                  {t.delete}
                </button>
              }
            />
          )
        ))}
      {dialog}
    </div>
  );
}

/** Prefer a live stream over a settled one; otherwise the first non-null slice. */
function pickActiveStream(
  ...slices: (GenerationStreamSlice | null)[]
): GenerationStreamSlice | null {
  return slices.find((slice) => isStreaming(slice)) ?? slices.find(Boolean) ?? null;
}
