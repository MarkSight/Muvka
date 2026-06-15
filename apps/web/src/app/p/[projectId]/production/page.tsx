"use client";

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeWorkspaceEditor } from "@/components/EpisodeWorkspaceEditor";
import { type MediaKind, MediaPreview, useProjectRatio } from "@/components/MediaPreview";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import {
  type AssetMentionCatalogItem,
  renderAssetMentionParts,
  resolveAssetLabel,
} from "@markartland/shared/assetMentions";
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
      <div className="flex items-center gap-3 overflow-x-auto">
        <h1 className="shrink-0 whitespace-nowrap text-lg font-semibold text-white">
          {t.production}
        </h1>
        {rows.length > 0 && (
          <select
            className="input w-[32rem] min-w-72 max-w-full shrink"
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

          {active === "shooting_plan" && (
            <EpisodeWorkspaceEditor projectId={projectId} episodeId={episodeId} kind={active} />
          )}
          {active === "storyboard_table" && (
            <EpisodeStoryboardTable projectId={projectId} episodeId={episodeId} />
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
  referenceImagePath: string | null;
  filePath: string | null;
}

interface DerivedAsset {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  generationState: string;
  generatedImagePath: string | null;
}

/** Which media field/kind an asset type previews with. */
function assetMedia(asset: Asset): { kind: MediaKind; src: string | null } {
  if (asset.type === "clip") return { kind: "video", src: asset.filePath };
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath };
  return { kind: "image", src: asset.generatedImagePath ?? asset.referenceImagePath };
}

/** Assets (and their derived versions) used by the selected episode. */
function EpisodeAssetsPanel({ projectId, episodeId }: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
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
        <div key={asset.id} className="panel flex gap-3 p-3">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate font-medium text-white">{asset.name}</h3>
              <div className="flex shrink-0 items-center gap-2">
                <span className="chip bg-zinc-800 text-zinc-400">{asset.type}</span>
                <StateChip state={asset.generationState} />
              </div>
            </div>
            {asset.description && <p className="text-xs text-zinc-400">{asset.description}</p>}
            {assetMedia(asset).kind === "audio" && (
              <MediaPreview
                projectId={projectId}
                src={asset.filePath}
                kind="audio"
                ratio={ratio}
                state={asset.generationState}
              />
            )}
            {(derivedByBase.get(asset.id) ?? []).length > 0 && (
              <div className="border-t border-edge pt-2">
                <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">
                  {t.derived}
                </p>
                {(derivedByBase.get(asset.id) ?? []).map((derived) => (
                  <div
                    key={derived.id}
                    className="flex items-center gap-2 py-1 text-xs text-zinc-300"
                  >
                    <MediaPreview
                      projectId={projectId}
                      src={derived.generatedImagePath}
                      kind="image"
                      ratio={ratio}
                      state={derived.generationState}
                      alt={derived.name}
                      className="w-10 shrink-0"
                    />
                    <span className="chip bg-zinc-800 text-zinc-400">{derived.kind}</span>
                    <span className="truncate">{derived.name}</span>
                    <span className="ml-auto">
                      <StateChip state={derived.generationState} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {assetMedia(asset).kind !== "audio" && (
            <MediaPreview
              projectId={projectId}
              src={assetMedia(asset).src}
              kind={assetMedia(asset).kind}
              ratio={ratio}
              state={asset.generationState}
              alt={asset.name}
              className="w-20 shrink-0"
            />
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
  videoDesc: {
    shotSize?: string;
    cameraMovement?: string;
    characterAction?: string;
    scene?: string;
  };
  imagePath: string | null;
  generationState: string;
  subtitle: string;
}

interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  assetKind?: string;
  order: number;
}

/** Structured storyboard rows rendered as the actual shot table. */
function EpisodeStoryboardTable({
  projectId,
  episodeId,
}: {
  projectId: string;
  episodeId: string;
}) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const data = useQuery({
    queryKey: ["episode-storyboard-table", projectId, episodeId],
    queryFn: () =>
      api<{ storyboards: StoryboardRow[]; storyboardAssets: StoryboardAssetLink[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });
  const assetsQ = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });

  const rows = data.data?.storyboards ?? [];
  const assetCatalog = buildAssetMentionCatalog(
    assetsQ.data?.assets ?? [],
    assetsQ.data?.derivedAssets ?? [],
  );
  const linksByStoryboard = new Map<string, StoryboardAssetLink[]>();
  for (const link of data.data?.storyboardAssets ?? []) {
    linksByStoryboard.set(link.storyboardId, [
      ...(linksByStoryboard.get(link.storyboardId) ?? []),
      link,
    ]);
  }

  if (rows.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;

  return (
    <div className="overflow-hidden border border-edge bg-panel">
      <div className="max-h-[calc(100vh-220px)] overflow-auto">
        <table className="w-full min-w-[1120px] border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-zinc-950 text-zinc-400">
            <tr className="border-b border-edge">
              <th className="w-20 px-3 py-2 font-medium">{t.storyboardPanel}</th>
              <th className="w-20 px-3 py-2 font-medium">场次</th>
              <th className="w-16 px-3 py-2 font-medium">{t.duration}</th>
              <th className="w-24 px-3 py-2 font-medium">景别</th>
              <th className="w-24 px-3 py-2 font-medium">运镜</th>
              <th className="px-3 py-2 font-medium">{t.visualPrompt}</th>
              <th className="w-64 px-3 py-2 font-medium">台词</th>
              <th className="w-20 px-3 py-2 font-medium">{t.assets}</th>
              <th className="w-24 px-3 py-2 font-medium">状态</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge">
            {rows.map((row) => (
              <tr key={row.id} className="align-top text-zinc-300">
                <td className="px-3 py-2">
                  <MediaPreview
                    projectId={projectId}
                    src={row.imagePath}
                    kind="image"
                    ratio={ratio}
                    state={row.generationState}
                    className="w-16"
                  />
                </td>
                <td className="px-3 py-2">
                  <span className="chip bg-zinc-800 text-zinc-300">
                    {row.sceneNo}-{row.order + 1}
                  </span>
                </td>
                <td className="px-3 py-2 text-zinc-400">{row.durationSec}s</td>
                <td className="px-3 py-2 text-zinc-400">
                  {shotSizeLabel(row.videoDesc?.shotSize)}
                </td>
                <td className="px-3 py-2 text-zinc-400">
                  {cameraMovementLabel(row.videoDesc?.cameraMovement)}
                </td>
                <td className="px-3 py-2 leading-5">
                  <AssetMentionText
                    text={row.visualPrompt || row.videoDesc?.characterAction || t.empty}
                    catalog={assetCatalog}
                  />
                </td>
                <td className="px-3 py-2 leading-5 text-zinc-400">{row.subtitle || t.empty}</td>
                <td className="px-3 py-2">
                  <AssetRefChips
                    links={linksByStoryboard.get(row.id) ?? []}
                    catalog={assetCatalog}
                  />
                </td>
                <td className="px-3 py-2">
                  <StateChip state={row.generationState} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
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
  const ratio = useProjectRatio(projectId);
  const data = useQuery({
    queryKey: ["episode-storyboards", projectId, episodeId],
    queryFn: () =>
      api<{ storyboards: StoryboardRow[]; storyboardAssets: StoryboardAssetLink[] }>(
        `/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });

  const rows = data.data?.storyboards ?? [];
  const assetsQ = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: 5000,
  });
  const assetCatalog = buildAssetMentionCatalog(
    assetsQ.data?.assets ?? [],
    assetsQ.data?.derivedAssets ?? [],
  );
  const linksByStoryboard = new Map<string, StoryboardAssetLink[]>();
  for (const link of data.data?.storyboardAssets ?? []) {
    linksByStoryboard.set(link.storyboardId, [
      ...(linksByStoryboard.get(link.storyboardId) ?? []),
      link,
    ]);
  }

  if (rows.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;
  return (
    <div className="panel divide-y divide-edge">
      {rows.map((row) => (
        <div key={row.id} className="flex items-center gap-3 px-3 py-2 text-sm">
          <MediaPreview
            projectId={projectId}
            src={row.imagePath}
            kind="image"
            ratio={ratio}
            state={row.generationState}
            className="w-14 shrink-0"
          />
          <span className="chip bg-zinc-800 text-zinc-400">
            {row.sceneNo}-{row.order + 1}
          </span>
          <span className="flex-1 truncate text-zinc-300" title={row.visualPrompt}>
            <AssetMentionText
              text={row.visualPrompt || row.subtitle || t.empty}
              catalog={assetCatalog}
            />
          </span>
          <AssetRefChips links={linksByStoryboard.get(row.id) ?? []} catalog={assetCatalog} />
          <span className="text-xs text-zinc-500">
            {t.duration}: {row.durationSec}s
          </span>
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
  storyboardImagePath: string | null;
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
  const ratio = useProjectRatio(projectId);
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

  const build = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/tracks`, {
        method: "POST",
        json: { scriptEpisodeId: episodeId },
      }),
    onSuccess: invalidate,
  });

  const generatePrompt = useMutation({
    mutationFn: (trackId: string) =>
      api(`/api/projects/${projectId}/tracks/prompt`, {
        method: "POST",
        json: { trackIds: [trackId] },
      }),
    onSuccess: invalidate,
  });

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

  const busy = (state: string) => state === "queued" || state === "generating";
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn"
          disabled={build.isPending}
          onClick={() => build.mutate()}
        >
          {t.buildTracks}
        </button>
      </div>
      {tracks.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
      {tracks.map((track) => (
        <div key={track.id} className="panel flex gap-3 p-3">
          <MediaPreview
            projectId={projectId}
            src={track.storyboardImagePath}
            kind="image"
            ratio={ratio}
            state={track.state}
            className="w-20 shrink-0"
          />
          <div className="min-w-0 flex-1 space-y-2">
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
                className="btn-ghost"
                disabled={generatePrompt.isPending || busy(track.state)}
                onClick={() => generatePrompt.mutate(track.id)}
              >
                {t.generatePrompt}
              </button>
              <button
                type="button"
                className="btn"
                disabled={generate.isPending || busy(track.state) || !track.prompt}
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
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {(candidatesByTrack.get(track.id) ?? []).map((candidate) => (
                    <div key={candidate.id} className="space-y-1">
                      <MediaPreview
                        projectId={projectId}
                        src={candidate.filePath}
                        kind="video"
                        ratio={ratio}
                        state={candidate.state}
                        className="w-full"
                      />
                      <div className="flex items-center gap-1.5">
                        <StateChip state={candidate.state} />
                        {track.selectedCandidateId === candidate.id ? (
                          <span className="chip bg-emerald-900 text-emerald-300">{t.selected}</span>
                        ) : (
                          candidate.state === "succeeded" && (
                            <button
                              type="button"
                              className="btn-ghost px-2 py-0.5 text-xs"
                              onClick={() =>
                                select.mutate({ trackId: track.id, candidateId: candidate.id })
                              }
                            >
                              {t.selected}
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ── shared bits ────────────────────────────────────────────────────────── */

function buildAssetMentionCatalog(
  assets: Asset[],
  derivedAssets: DerivedAsset[],
): AssetMentionCatalogItem[] {
  const catalog: AssetMentionCatalogItem[] = [];
  const baseById = new Map(assets.map((asset) => [asset.id, asset]));
  for (const asset of assets) {
    catalog.push({ assetId: asset.id, assetKind: "asset", name: asset.name, type: asset.type });
  }
  for (const derived of derivedAssets) {
    catalog.push({
      assetId: derived.id,
      assetKind: "derived_asset",
      name: derived.name,
      type: baseById.get(derived.baseAssetId)?.type ?? derived.kind,
    });
  }
  return catalog;
}

function AssetMentionText({
  text,
  catalog,
}: {
  text: string;
  catalog: AssetMentionCatalogItem[];
}) {
  const parts = renderAssetMentionParts(text, catalog);
  if (parts.length === 0) return text;
  return (
    <>
      {parts.map((part, index) =>
        part.type === "mention" ? (
          <mark
            key={`${part.assetKind}:${part.assetId}:${index}`}
            className="rounded bg-accent/25 px-1 py-0.5 text-accent"
            title={part.assetId}
          >
            {part.text}
          </mark>
        ) : (
          <span key={`text:${part.text}`}>{part.text}</span>
        ),
      )}
    </>
  );
}

function AssetRefChips({
  links,
  catalog,
}: {
  links: StoryboardAssetLink[];
  catalog: AssetMentionCatalogItem[];
}) {
  const { t } = useI18n();
  if (links.length === 0) {
    return <span className="chip bg-red-950 text-red-300">{t.assets}: 0</span>;
  }
  return (
    <div className="flex max-w-72 flex-wrap gap-1">
      {[...links]
        .sort((a, b) => a.order - b.order)
        .map((link) => {
          const kind = link.assetKind === "derived_asset" ? "derived_asset" : "asset";
          const label = resolveAssetLabel(link.assetId, kind, catalog);
          return (
            <span
              key={`${kind}:${link.assetId}`}
              className="chip max-w-28 bg-zinc-800 text-zinc-300"
              title={link.assetId}
            >
              <span className="truncate">{label?.name ?? link.assetId}</span>
            </span>
          );
        })}
    </div>
  );
}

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
      className="btn shrink-0 whitespace-nowrap"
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

function shotSizeLabel(value?: string) {
  const labels: Record<string, string> = {
    extreme_wide: "远景",
    wide: "全景",
    full: "全身",
    medium: "中景",
    medium_close: "中近景",
    close_up: "特写",
    extreme_close_up: "大特写",
  };
  return value ? (labels[value] ?? value) : "";
}

function cameraMovementLabel(value?: string) {
  const labels: Record<string, string> = {
    static: "固定",
    pan_left: "左摇",
    pan_right: "右摇",
    tilt_up: "上摇",
    tilt_down: "下摇",
    push_in: "缓推",
    pull_out: "拉远",
    tracking: "跟拍",
    handheld: "手持",
    crane: "升降",
    orbit: "环绕",
    zoom_in: "变焦推近",
    zoom_out: "变焦拉远",
  };
  return value ? (labels[value] ?? value) : "";
}
