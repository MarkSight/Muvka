"use client";

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeWorkspaceEditor } from "@/components/EpisodeWorkspaceEditor";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * The production area. Production state is scoped to one script episode
 * (ScriptEpisode 1:1 production workspace set), so an episode must be
 * selected before any workspace is shown.
 */
export default function ProductionPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const [episodeId, setEpisodeId] = useState<string | null>(null);
  const [active, setActive] = useState("shooting_plan");

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: 8000,
  });
  const rows = episodes.data?.episodes ?? [];

  useEffect(() => {
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  const selected = rows.find((ep) => ep.id === episodeId);

  const tabs = [
    { kind: "shooting_plan", label: t.shootingPlan },
    { kind: "asset_list", label: t.assetList },
    { kind: "storyboard_table", label: t.storyboardTable },
    { kind: "storyboard_panel", label: t.storyboardPanel },
    { kind: "video_tracks", label: t.videoTracks },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <h1 className="text-lg font-semibold text-white">{t.production}</h1>
        {rows.length > 0 && (
          <select
            className="input w-auto"
            value={episodeId ?? ""}
            onChange={(e) => setEpisodeId(e.target.value)}
          >
            {rows.map((ep) => (
              <option key={ep.id} value={ep.id}>
                EP{ep.episode} {ep.name}
              </option>
            ))}
          </select>
        )}
        {selected && <ExtractAssetsButton projectId={projectId} episode={selected} />}
      </div>

      {rows.length === 0 ? (
        <div className="panel space-y-2 p-4">
          <p className="text-sm text-zinc-400">{t.productionNeedsEpisode}</p>
          <p className="text-sm text-zinc-500">{t.noEpisodes}</p>
        </div>
      ) : !episodeId ? null : (
        <>
          <div className="flex items-center gap-1 border-b border-edge">
            {tabs.map((tab) => (
              <button
                type="button"
                key={tab.kind}
                className={`tab ${active === tab.kind ? "tab-active" : ""}`}
                onClick={() => setActive(tab.kind)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {(active === "shooting_plan" || active === "storyboard_table") && (
            <EpisodeWorkspaceEditor projectId={projectId} episodeId={episodeId} kind={active} />
          )}
          {active === "asset_list" && (
            <EpisodeAssetsPanel projectId={projectId} episodeId={episodeId} />
          )}
          {active === "storyboard_panel" && (
            <EpisodeStoryboardsPanel projectId={projectId} episodeId={episodeId} />
          )}
          {active === "video_tracks" && (
            <EpisodeTracksPanel projectId={projectId} episodeId={episodeId} />
          )}
        </>
      )}
    </div>
  );
}

/* ── episode assets ─────────────────────────────────────────────────────── */

interface Asset {
  id: string;
  type: string;
  name: string;
  description: string;
  generationState: string;
  generatedImagePath: string | null;
}

interface DerivedAsset {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  generationState: string;
}

/** Assets (and their derived versions) used by the selected episode. */
function EpisodeAssetsPanel({ projectId, episodeId }: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });

  const assets = data.data?.assets ?? [];
  const derivedByBase = new Map<string, DerivedAsset[]>();
  for (const d of data.data?.derivedAssets ?? []) {
    derivedByBase.set(d.baseAssetId, [...(derivedByBase.get(d.baseAssetId) ?? []), d]);
  }

  if (assets.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;
  return (
    <div className="grid grid-cols-2 gap-3">
      {assets.map((asset) => (
        <div key={asset.id} className="panel space-y-2 p-3">
          <div className="flex items-center justify-between">
            <h3 className="font-medium text-white">{asset.name}</h3>
            <div className="flex items-center gap-2">
              <span className="chip bg-zinc-800 text-zinc-400">{asset.type}</span>
              <StateChip state={asset.generationState} />
            </div>
          </div>
          {asset.description && <p className="text-xs text-zinc-400">{asset.description}</p>}
          {(derivedByBase.get(asset.id) ?? []).length > 0 && (
            <div className="border-t border-edge pt-2">
              <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">{t.derived}</p>
              {(derivedByBase.get(asset.id) ?? []).map((derived) => (
                <div key={derived.id} className="flex items-center gap-2 text-xs text-zinc-300">
                  <span className="chip bg-zinc-800 text-zinc-400">{derived.kind}</span>
                  <span>{derived.name}</span>
                  <span className="ml-auto">
                    <StateChip state={derived.generationState} />
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/* ── episode storyboard rows ────────────────────────────────────────────── */

interface StoryboardRow {
  id: string;
  sceneNo: number;
  order: number;
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  imagePath: string | null;
  generationState: string;
  subtitle: string;
}

interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  order: number;
}

/** The selected episode's storyboard rows with their ordered asset links. */
function EpisodeStoryboardsPanel({
  projectId,
  episodeId,
}: {
  projectId: string;
  episodeId: string;
}) {
  const { t } = useI18n();
  const data = useQuery({
    queryKey: ["episode-storyboards", projectId, episodeId],
    queryFn: () =>
      api<{ storyboards: StoryboardRow[]; storyboardAssets: StoryboardAssetLink[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });

  const rows = data.data?.storyboards ?? [];
  const linkCount = new Map<string, number>();
  for (const link of data.data?.storyboardAssets ?? []) {
    linkCount.set(link.storyboardId, (linkCount.get(link.storyboardId) ?? 0) + 1);
  }

  if (rows.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;
  return (
    <div className="panel divide-y divide-edge">
      {rows.map((row) => (
        <div key={row.id} className="flex items-center gap-3 px-3 py-2 text-sm">
          <span className="chip bg-zinc-800 text-zinc-400">
            {row.sceneNo}-{row.order + 1}
          </span>
          <span className="flex-1 truncate text-zinc-300" title={row.visualPrompt}>
            {row.visualPrompt || row.subtitle || t.empty}
          </span>
          <span className="text-xs text-zinc-500">
            {t.assets}: {linkCount.get(row.id) ?? 0}
          </span>
          <span className="text-xs text-zinc-500">
            {t.duration}: {row.durationSec}s
          </span>
          {row.imagePath && <span className="text-xs text-emerald-400">🖼</span>}
          <StateChip state={row.generationState} />
        </div>
      ))}
    </div>
  );
}

/* ── episode video tracks ───────────────────────────────────────────────── */

interface Track {
  id: string;
  order: number;
  prompt: string;
  durationSec: number;
  state: string;
  selectedCandidateId: string | null;
  failureReason: string | null;
}

interface Candidate {
  id: string;
  trackId: string;
  filePath: string | null;
  state: string;
}

interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
  order: number;
}

/** The selected episode's video tracks, candidates, and selections. */
function EpisodeTracksPanel({ projectId, episodeId }: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-tracks", projectId, episodeId],
    queryFn: () =>
      api<{ tracks: Track[]; candidates: Candidate[]; trackStoryboards: TrackStoryboardLink[] }>(
        `/api/projects/${projectId}/tracks?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["episode-tracks", projectId, episodeId] });

  const generate = useMutation({
    mutationFn: (trackId: string) =>
      api(`/api/projects/${projectId}/tracks/generate`, {
        method: "POST",
        json: { trackIds: [trackId] },
      }),
    onSuccess: invalidate,
  });

  const select = useMutation({
    mutationFn: (input: { trackId: string; candidateId: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}`, {
        method: "PATCH",
        json: { selectedCandidateId: input.candidateId },
      }),
    onSuccess: invalidate,
  });

  const tracks = data.data?.tracks ?? [];
  const candidatesByTrack = new Map<string, Candidate[]>();
  for (const c of data.data?.candidates ?? []) {
    candidatesByTrack.set(c.trackId, [...(candidatesByTrack.get(c.trackId) ?? []), c]);
  }
  const memberCount = new Map<string, number>();
  for (const link of data.data?.trackStoryboards ?? []) {
    memberCount.set(link.videoTrackId, (memberCount.get(link.videoTrackId) ?? 0) + 1);
  }

  if (tracks.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;
  return (
    <div className="space-y-3">
      {tracks.map((track) => (
        <div key={track.id} className="panel space-y-2 p-3">
          <div className="flex items-center gap-3">
            <span className="chip bg-zinc-800 text-zinc-400">#{track.order + 1}</span>
            <span className="text-xs text-zinc-500">
              {t.storyboardPanel}: {memberCount.get(track.id) ?? 0}
            </span>
            <span className="text-xs text-zinc-500">
              {t.duration}: {track.durationSec}s
            </span>
            <span className="ml-auto">
              <StateChip state={track.state} />
            </span>
            <button
              type="button"
              className="btn"
              disabled={generate.isPending || !track.prompt}
              onClick={() => generate.mutate(track.id)}
            >
              {t.generateVideo}
            </button>
          </div>
          {track.prompt && (
            <p className="line-clamp-2 font-mono text-[11px] text-zinc-500" title={track.prompt}>
              {track.prompt}
            </p>
          )}
          {track.failureReason && <p className="text-xs text-red-400">{track.failureReason}</p>}
          {(candidatesByTrack.get(track.id) ?? []).length > 0 && (
            <div className="border-t border-edge pt-2">
              <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">
                {t.candidates}
              </p>
              {(candidatesByTrack.get(track.id) ?? []).map((candidate) => (
                <div key={candidate.id} className="flex items-center gap-2 text-xs text-zinc-300">
                  <StateChip state={candidate.state} />
                  <span className="flex-1 truncate text-zinc-500">{candidate.filePath ?? ""}</span>
                  {track.selectedCandidateId === candidate.id ? (
                    <span className="chip bg-emerald-900 text-emerald-300">{t.selected}</span>
                  ) : (
                    candidate.state === "succeeded" && (
                      <button
                        type="button"
                        className="btn-ghost px-2 py-1 text-xs"
                        onClick={() =>
                          select.mutate({ trackId: track.id, candidateId: candidate.id })
                        }
                      >
                        {t.selected}
                      </button>
                    )
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/* ── shared bits ────────────────────────────────────────────────────────── */

/** Queue asset extraction for the selected episode's script. */
function ExtractAssetsButton({
  projectId,
  episode,
}: {
  projectId: string;
  episode: EpisodeSummary;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const extract = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episode.id}/extract`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
      queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId, episode.id] });
    },
  });
  const busy = episode.extractState === "queued" || episode.extractState === "generating";
  return (
    <button
      type="button"
      className="btn"
      disabled={extract.isPending || busy}
      onClick={() => extract.mutate()}
    >
      {t.extractAssets}
      {busy ? "…" : ""}
    </button>
  );
}

function StateChip({ state }: { state: string }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    idle: "bg-zinc-700 text-zinc-300",
    queued: "bg-amber-900 text-amber-300",
    generating: "bg-blue-900 text-blue-300",
    succeeded: "bg-emerald-900 text-emerald-300",
    failed: "bg-red-900 text-red-300",
    cancelled: "bg-zinc-800 text-zinc-500",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.idle}`}>{label}</span>;
}
