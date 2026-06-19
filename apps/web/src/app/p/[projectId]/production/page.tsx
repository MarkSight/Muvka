"use client";

import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeWorkspaceEditor } from "@/components/EpisodeWorkspaceEditor";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import { type MediaKind, MediaPreview, useProjectRatio } from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { useAgentSurfaceOverrides } from "@/components/agent/AgentSurfaceContext";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { type TaskLike, isEquivalentTaskActive, taskButtonState } from "@/lib/client/taskButtons";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import {
  type PreconditionKey,
  type ReadinessCounts,
  readinessFromCounts,
  unmetPreconditions,
} from "@/lib/scenarios/productionPipeline";
import {
  type AssetMentionCatalogItem,
  renderAssetMentionParts,
  resolveAssetLabel,
} from "@markartland/shared/assetMentions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { useParams } from "next/navigation";
import { type ReactNode, useEffect, useMemo, useState } from "react";

/** What the enlarged-preview overlay shows: the media plus its prompt. */
interface PreviewItem {
  kind: MediaKind;
  src: string;
  title?: string;
  prompt?: string;
}

function isActiveTask(task: TaskLike): boolean {
  return task.state === "pending" || task.state === "running";
}

function isActiveGenerationState(state: string): boolean {
  return state === "queued" || state === "generating";
}

function isStoryboardImageTaskActive(tasks: TaskLike[], storyboardId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "storyboard_image_generation",
    relatedObject: { kind: "storyboard", id: storyboardId },
  });
}

function isTtsTaskActive(tasks: TaskLike[], storyboardId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "tts_generation",
    relatedObject: { kind: "storyboard", id: storyboardId },
  });
}

function isVideoPromptTaskActive(tasks: TaskLike[], trackId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "video_prompt_generation",
    relatedObject: { kind: "video_track", id: trackId },
  });
}

function isVideoTaskActive(tasks: TaskLike[], trackId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "video_generation",
    relatedObject: { kind: "video_track", id: trackId },
  });
}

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
  useAgentSurfaceOverrides(
    useMemo(
      () => ({
        stage: "production",
        activeTab: active,
        ...(episodeId ? { scriptEpisodeId: episodeId } : {}),
      }),
      [active, episodeId],
    ),
  );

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

      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : rows.length === 0 ? (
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

          <ProductionPreconditions projectId={projectId} stageId={active} />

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

/** dict keys for each tracked precondition (single mapping point for the UI). */
const PRECONDITION_LABEL_KEYS: Record<PreconditionKey, keyof Dict> = {
  scriptContent: "precScriptContent",
  characterBios: "precCharacterBios",
  worldbuilding: "precWorldbuilding",
  assets: "precAssets",
};

/**
 * Surfaces the production-pipeline preconditions (previously skill-only prose)
 * so users can see what blocks the current stage instead of hitting an
 * invisible gate. Driven by the shared productionPipeline manifest + readiness
 * from /overview; renders nothing when the stage is ready.
 */
function ProductionPreconditions({ projectId, stageId }: { projectId: string; stageId: string }) {
  const { t } = useI18n();
  const overview = useQuery({
    queryKey: ["overview", projectId],
    queryFn: () => api<{ counts: ReadinessCounts }>(`/api/projects/${projectId}/overview`),
  });
  const counts = overview.data?.counts;
  if (!counts) return null;
  const unmet = unmetPreconditions(stageId, readinessFromCounts(counts));
  if (unmet.length === 0) return null;
  return (
    <div className="panel flex items-start gap-2 border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
      <div className="space-y-1.5">
        <p className="font-medium text-amber-200">{t.preconditionsTitle}</p>
        <p className="text-zinc-300">{t.preconditionsHint}</p>
        <ul className="flex flex-wrap gap-2">
          {unmet.map((key) => (
            <li
              key={key}
              className="rounded border border-amber-500/40 px-2 py-0.5 text-xs text-amber-100"
            >
              {t[PRECONDITION_LABEL_KEYS[key]]}
            </li>
          ))}
        </ul>
      </div>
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
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[]; mediaCandidates: MediaCandidate[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId, episodeId] }),
  });

  const assets = data.data?.assets ?? [];
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const derivedByBase = new Map<string, DerivedAsset[]>();
  for (const d of data.data?.derivedAssets ?? []) {
    derivedByBase.set(d.baseAssetId, [...(derivedByBase.get(d.baseAssetId) ?? []), d]);
  }
  const candidatesByTarget = groupMediaCandidates(data.data?.mediaCandidates ?? []);

  if (assets.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;
  return (
    <div className="grid grid-cols-2 gap-3">
      {assets.map((asset) => (
        <div key={asset.id} className="panel result-surface flex gap-3 p-3">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="truncate font-medium text-white">{asset.name}</h3>
              <div className="flex shrink-0 items-center gap-2">
                <span className="chip bg-zinc-800 text-zinc-400">{asset.type}</span>
                <StateChip state={asset.generationState} />
              </div>
            </div>
            {asset.description && <p className="result-content text-xs">{asset.description}</p>}
            {assetMedia(asset).kind === "audio" && (
              <MediaPreview
                projectId={projectId}
                src={asset.filePath}
                kind="audio"
                ratio={ratio}
                state={asset.generationState}
              />
            )}
            {assetMedia(asset).kind === "image" &&
              (candidatesByTarget.get(`asset:${asset.id}:image`) ?? []).length > 0 && (
                <MediaCandidateStrip
                  projectId={projectId}
                  candidates={candidatesByTarget.get(`asset:${asset.id}:image`) ?? []}
                  kind="image"
                  ratio={ratio}
                  onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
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
                    className="flex flex-wrap items-center gap-2 py-1 text-xs text-zinc-300"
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
                    {(candidatesByTarget.get(`derived_asset:${derived.id}:image`) ?? []).length >
                      0 && (
                      <div className="basis-full pl-12">
                        <MediaCandidateStrip
                          projectId={projectId}
                          candidates={
                            candidatesByTarget.get(`derived_asset:${derived.id}:image`) ?? []
                          }
                          kind="image"
                          ratio={ratio}
                          onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
                        />
                      </div>
                    )}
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
              onClick={
                assetMedia(asset).src
                  ? () =>
                      setPreview({
                        kind: assetMedia(asset).kind,
                        src: assetMedia(asset).src as string,
                        title: asset.name,
                        prompt: asset.description,
                      })
                  : undefined
              }
            />
          )}
        </div>
      ))}
      {preview && (
        <MediaLightbox
          projectId={projectId}
          ratio={ratio}
          item={preview}
          onClose={() => setPreview(null)}
        />
      )}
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
  audioPath: string | null;
  audioState: string;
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
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const assetsQ = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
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
  const [preview, setPreview] = useState<PreviewItem | null>(null);

  if (data.isLoading) {
    return (
      <div className="overflow-hidden border border-edge bg-panel">
        <div className="max-h-[calc(100vh-220px)] overflow-auto">
          <table className="compact-table w-full min-w-[1120px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-zinc-950 text-zinc-400">
              <tr className="border-b border-edge">
                <th className="w-20 px-3 py-2 font-medium">{t.storyboardPanel}</th>
                <th className="w-20 px-3 py-2 font-medium">{t.storyboardScene}</th>
                <th className="w-16 px-3 py-2 font-medium">{t.duration}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.shotSize}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.cameraMovement}</th>
                <th className="px-3 py-2 font-medium">{t.visualPrompt}</th>
                <th className="w-64 px-3 py-2 font-medium">{t.dialogue}</th>
                <th className="w-20 px-3 py-2 font-medium">{t.assets}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.status}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={9} className="p-0">
                  <LoadingPanel label={t.loading} className="min-h-40 border-0" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (rows.length === 0) return <p className="text-sm text-zinc-500">{t.empty}</p>;

  return (
    <>
      <div className="overflow-hidden border border-edge bg-panel">
        <div className="max-h-[calc(100vh-220px)] overflow-auto">
          <table className="compact-table w-full min-w-[1120px] border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 bg-zinc-950 text-zinc-400">
              <tr className="border-b border-edge">
                <th className="w-20 px-3 py-2 font-medium">{t.storyboardPanel}</th>
                <th className="w-20 px-3 py-2 font-medium">{t.storyboardScene}</th>
                <th className="w-16 px-3 py-2 font-medium">{t.duration}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.shotSize}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.cameraMovement}</th>
                <th className="px-3 py-2 font-medium">{t.visualPrompt}</th>
                <th className="w-64 px-3 py-2 font-medium">{t.dialogue}</th>
                <th className="w-20 px-3 py-2 font-medium">{t.assets}</th>
                <th className="w-24 px-3 py-2 font-medium">{t.status}</th>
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
                      onClick={
                        row.imagePath
                          ? () =>
                              setPreview({
                                kind: "image",
                                src: row.imagePath as string,
                                title: `${row.sceneNo}-${row.order + 1}`,
                                prompt: row.visualPrompt,
                              })
                          : undefined
                      }
                    />
                  </td>
                  <td className="px-3 py-2">
                    <span className="chip bg-zinc-800 text-zinc-300">
                      {row.sceneNo}-{row.order + 1}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-zinc-400">{row.durationSec}s</td>
                  <td className="px-3 py-2 text-zinc-400">
                    {shotSizeLabel(row.videoDesc?.shotSize, t)}
                  </td>
                  <td className="px-3 py-2 text-zinc-400">
                    {cameraMovementLabel(row.videoDesc?.cameraMovement, t)}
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
      {preview && (
        <MediaLightbox
          projectId={projectId}
          ratio={ratio}
          item={preview}
          onClose={() => setPreview(null)}
        />
      )}
    </>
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
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-storyboards", projectId, episodeId],
    queryFn: () =>
      api<{
        storyboards: StoryboardRow[];
        storyboardAssets: StoryboardAssetLink[];
        mediaCandidates: MediaCandidate[];
      }>(`/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["episode-storyboards", projectId, episodeId] });
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: invalidate,
  });
  const generateImages = useMutation({
    mutationFn: (storyboardIds: string[]) =>
      api(`/api/projects/${projectId}/storyboards/generate`, {
        method: "POST",
        json: { storyboardIds },
      }),
    onSuccess: invalidate,
  });
  const generateAudio = useMutation({
    mutationFn: (storyboardIds: string[]) =>
      api(`/api/projects/${projectId}/storyboards/tts`, {
        method: "POST",
        json: { storyboardIds },
      }),
    onSuccess: invalidate,
  });

  const rows = data.data?.storyboards ?? [];
  const { selected, toggle, setSelected } = useRowSelection(rows.map((r) => r.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const assetsQ = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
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
  const candidatesByTarget = groupMediaCandidates(data.data?.mediaCandidates ?? []);
  const taskRows = tasks.data?.tasks ?? [];

  // "Ungenerated" = no image yet; this is what the batch shortcut targets.
  const ungenerated = rows
    .filter((r) => !r.imagePath && !isStoryboardImageTaskActive(taskRows, r.id))
    .map((r) => r.id);
  const selectedIds = rows.filter((r) => selected.has(r.id)).map((r) => r.id);
  const selectedImageIds = selectedIds.filter((id) => !isStoryboardImageTaskActive(taskRows, id));
  const selectedAudioIds = selectedIds.filter((id) => !isTtsTaskActive(taskRows, id));
  const audioBatchState = taskButtonState({
    label: t.generateAudio,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: selectedAudioIds.length === 0,
    active: selectedIds.length > 0 && selectedAudioIds.length === 0,
    submitting: generateAudio.isPending,
  });

  return (
    <div className="space-y-3">
      <BatchToolbar
        count={selectedImageIds.length}
        ungeneratedCount={ungenerated.length}
        busy={generateImages.isPending || generateAudio.isPending}
        onSelectUngenerated={() => setSelected(new Set(ungenerated))}
        onClear={() => setSelected(new Set())}
        onGenerate={() => generateImages.mutate(selectedImageIds)}
        extra={
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={audioBatchState.disabled}
            onClick={() => generateAudio.mutate(selectedAudioIds)}
          >
            {audioBatchState.busy && <Loader2 size={12} className="animate-spin" />}
            {audioBatchState.label}
          </button>
        }
      />
      {data.isLoading && <LoadingPanel label={t.loading} />}
      {!data.isLoading && rows.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
      {!data.isLoading && (
        <div className="panel result-surface result-structured divide-y divide-edge">
          {rows.map((row) => {
            const imageActive =
              isActiveGenerationState(row.generationState) ||
              isStoryboardImageTaskActive(taskRows, row.id);
            const audioActive =
              isActiveGenerationState(row.audioState) || isTtsTaskActive(taskRows, row.id);
            const imageState = taskButtonState({
              label: row.imagePath ? t.repaint : t.generateImage,
              activeLabel: t.generating,
              submittingLabel: t.generating,
              active: imageActive,
              submitting: generateImages.isPending,
            });
            const audioState = taskButtonState({
              label: t.generateAudio,
              activeLabel: t.generating,
              submittingLabel: t.generating,
              disabled: !row.subtitle?.trim(),
              active: audioActive,
              submitting: generateAudio.isPending,
            });
            return (
              <div
                key={row.id}
                className="grid grid-cols-[auto_3.5rem_1fr] gap-3 px-3 py-3 text-sm"
              >
                <input
                  type="checkbox"
                  className="mt-1 h-4 w-4 shrink-0 accent-accent"
                  checked={selected.has(row.id)}
                  onChange={() => toggle(row.id)}
                  aria-label={`${row.sceneNo}-${row.order + 1}`}
                />
                <MediaPreview
                  projectId={projectId}
                  src={row.imagePath}
                  kind="image"
                  ratio={ratio}
                  state={row.generationState}
                  className="w-14"
                  onClick={
                    row.imagePath
                      ? () =>
                          setPreview({
                            kind: "image",
                            src: row.imagePath as string,
                            title: `${row.sceneNo}-${row.order + 1}`,
                            prompt: row.visualPrompt,
                          })
                      : undefined
                  }
                />
                <div className="min-w-0 space-y-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="chip bg-zinc-800 text-zinc-400">
                      {row.sceneNo}-{row.order + 1}
                    </span>
                    <span className="flex-1 truncate text-zinc-300" title={row.visualPrompt}>
                      <AssetMentionText
                        text={row.visualPrompt || row.subtitle || t.empty}
                        catalog={assetCatalog}
                      />
                    </span>
                    <AssetRefChips
                      links={linksByStoryboard.get(row.id) ?? []}
                      catalog={assetCatalog}
                    />
                    <span className="text-xs text-zinc-500">
                      {t.duration}: {row.durationSec}s
                    </span>
                    <StateChip state={row.generationState} />
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        className="btn-ghost bg-surface px-2 py-1 text-xs"
                        disabled={imageState.disabled}
                        onClick={() => generateImages.mutate([row.id])}
                      >
                        {imageState.busy && <Loader2 size={12} className="animate-spin" />}
                        {imageState.label}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost bg-surface px-2 py-1 text-xs"
                        disabled={audioState.disabled}
                        title={row.subtitle?.trim() ? undefined : t.empty}
                        onClick={() => generateAudio.mutate([row.id])}
                      >
                        {audioState.busy && <Loader2 size={12} className="animate-spin" />}
                        {audioState.label}
                      </button>
                    </div>
                  </div>
                  {(candidatesByTarget.get(`storyboard:${row.id}:image`) ?? []).length > 0 && (
                    <MediaCandidateStrip
                      projectId={projectId}
                      candidates={candidatesByTarget.get(`storyboard:${row.id}:image`) ?? []}
                      kind="image"
                      ratio={ratio}
                      size="sm"
                      onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
                      onPreview={(candidate) =>
                        setPreview({
                          kind: "image",
                          src: candidate.filePath as string,
                          title: `${row.sceneNo}-${row.order + 1}`,
                          prompt: row.visualPrompt,
                        })
                      }
                    />
                  )}
                  {((candidatesByTarget.get(`storyboard:${row.id}:audio`) ?? []).length > 0 ||
                    row.audioPath) && (
                    <MediaCandidateStrip
                      projectId={projectId}
                      candidates={candidatesByTarget.get(`storyboard:${row.id}:audio`) ?? []}
                      kind="audio"
                      ratio={ratio}
                      onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {preview && (
        <MediaLightbox
          projectId={projectId}
          ratio={ratio}
          item={preview}
          onClose={() => setPreview(null)}
        />
      )}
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
  createdAt?: number;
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
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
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
    mutationFn: (trackIds: string[]) =>
      api(`/api/projects/${projectId}/tracks/prompt`, {
        method: "POST",
        json: { trackIds },
      }),
    onSuccess: invalidate,
  });

  const generate = useMutation({
    mutationFn: (trackIds: string[]) =>
      api(`/api/projects/${projectId}/tracks/generate`, {
        method: "POST",
        json: { trackIds },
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
  const { selected, toggle, setSelected } = useRowSelection(tracks.map((tr) => tr.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const candidatesByTrack = new Map<string, Candidate[]>();
  for (const c of data.data?.candidates ?? []) {
    candidatesByTrack.set(c.trackId, [...(candidatesByTrack.get(c.trackId) ?? []), c]);
  }
  const memberCount = new Map<string, number>();
  for (const link of data.data?.trackStoryboards ?? []) {
    memberCount.set(link.videoTrackId, (memberCount.get(link.videoTrackId) ?? 0) + 1);
  }

  const taskRows = tasks.data?.tasks ?? [];
  const busy = (state: string) => state === "queued" || state === "generating";
  const trackBusy = (tr: Track) =>
    busy(tr.state) ||
    isVideoPromptTaskActive(taskRows, tr.id) ||
    isVideoTaskActive(taskRows, tr.id);
  const promptUngenerated = tracks.filter((tr) => !tr.prompt && !trackBusy(tr)).map((tr) => tr.id);
  const videoUngenerated = tracks
    .filter((tr) => tr.prompt && !tr.selectedCandidateId && !trackBusy(tr))
    .map((tr) => tr.id);
  const selectedIds = tracks.filter((tr) => selected.has(tr.id)).map((tr) => tr.id);
  const selectedPromptIds = tracks
    .filter((tr) => selected.has(tr.id) && !trackBusy(tr))
    .map((tr) => tr.id);
  const selectedVideoIds = tracks
    .filter((tr) => selected.has(tr.id) && tr.prompt && !trackBusy(tr))
    .map((tr) => tr.id);
  const buildState = taskButtonState({
    label: t.buildTracks,
    submittingLabel: t.generating,
    submitting: build.isPending,
  });
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-white">{t.videoTracks}</h2>
        <button
          type="button"
          className="btn ml-auto"
          disabled={buildState.disabled}
          onClick={() => build.mutate()}
        >
          {buildState.busy && <Loader2 size={13} className="animate-spin" />}
          {buildState.label}
        </button>
      </div>
      {tracks.length > 0 && (
        <VideoTrackBatchToolbar
          count={selectedIds.length}
          promptActionCount={selectedPromptIds.length}
          videoActionCount={selectedVideoIds.length}
          promptUngeneratedCount={promptUngenerated.length}
          videoUngeneratedCount={videoUngenerated.length}
          promptBusy={generatePrompt.isPending}
          videoBusy={generate.isPending}
          onSelectPromptUngenerated={() => setSelected(new Set(promptUngenerated))}
          onSelectVideoUngenerated={() => setSelected(new Set(videoUngenerated))}
          onClear={() => setSelected(new Set())}
          onGeneratePrompts={() => generatePrompt.mutate(selectedPromptIds)}
          onGenerateVideos={() => generate.mutate(selectedVideoIds)}
        />
      )}
      {data.isLoading && <LoadingPanel label={t.loading} />}
      {!data.isLoading && tracks.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
      {!data.isLoading &&
        tracks.map((track) => {
          const trackCands = candidatesByTrack.get(track.id) ?? [];
          // The chosen take (or a sole finished one) is the track's real result;
          // show it inline as the main preview so it stays visible even when the
          // single-candidate strip is hidden.
          const resultVideo =
            trackCands.find((c) => c.id === track.selectedCandidateId) ??
            (trackCands.length === 1 && trackCands[0]?.state === "succeeded"
              ? trackCands[0]
              : undefined);
          const promptActive =
            isActiveGenerationState(track.state) || isVideoPromptTaskActive(taskRows, track.id);
          const videoActive =
            isActiveGenerationState(track.state) || isVideoTaskActive(taskRows, track.id);
          const promptState = taskButtonState({
            label: t.generatePrompt,
            activeLabel: t.generating,
            submittingLabel: t.generating,
            active: promptActive,
            submitting: generatePrompt.isPending,
          });
          const videoState = taskButtonState({
            label: track.selectedCandidateId ? t.regenerate : t.generateVideo,
            activeLabel: t.generating,
            submittingLabel: t.generating,
            disabled: !track.prompt,
            active: videoActive,
            submitting: generate.isPending,
          });
          return (
            <div key={track.id} className="panel result-surface result-structured flex gap-3 p-3">
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 shrink-0 accent-accent"
                checked={selected.has(track.id)}
                onChange={() => toggle(track.id)}
                aria-label={`#${track.order + 1}`}
              />
              <MediaPreview
                projectId={projectId}
                src={resultVideo?.filePath ?? track.storyboardImagePath}
                kind={resultVideo?.filePath ? "video" : "image"}
                ratio={ratio}
                state={track.state}
                className="w-20 shrink-0"
                onClick={
                  resultVideo?.filePath || track.storyboardImagePath
                    ? () =>
                        setPreview({
                          kind: resultVideo?.filePath ? "video" : "image",
                          src: (resultVideo?.filePath ?? track.storyboardImagePath) as string,
                          title: `#${track.order + 1}`,
                          prompt: track.prompt,
                        })
                    : undefined
                }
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
                    disabled={promptState.disabled}
                    onClick={() => generatePrompt.mutate([track.id])}
                  >
                    {promptState.busy && <Loader2 size={12} className="animate-spin" />}
                    {promptState.label}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={videoState.disabled}
                    onClick={() => generate.mutate([track.id])}
                  >
                    {videoState.busy && <Loader2 size={12} className="animate-spin" />}
                    {videoState.label}
                  </button>
                </div>
                {track.prompt && (
                  <p
                    className="line-clamp-2 font-mono text-[11px] text-zinc-500"
                    title={track.prompt}
                  >
                    {track.prompt}
                  </p>
                )}
                {track.failureReason && (
                  <p className="text-xs text-red-400">{track.failureReason}</p>
                )}
                {trackCands.length > 1 && (
                  <div className="border-t border-edge pt-2">
                    <MediaCandidateStrip
                      projectId={projectId}
                      candidates={trackCands.map((candidate) => ({
                        ...candidate,
                        selected: track.selectedCandidateId === candidate.id,
                      }))}
                      kind="video"
                      ratio={ratio}
                      size="sm"
                      onSelect={(candidateId) => select.mutate({ trackId: track.id, candidateId })}
                      onPreview={(candidate) =>
                        setPreview({
                          kind: "video",
                          src: candidate.filePath as string,
                          title: `#${track.order + 1}`,
                          prompt: track.prompt,
                        })
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          );
        })}
      {preview && (
        <MediaLightbox
          projectId={projectId}
          ratio={ratio}
          item={preview}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
}

/* ── shared bits ────────────────────────────────────────────────────────── */

function VideoTrackBatchToolbar({
  count,
  promptActionCount,
  videoActionCount,
  promptUngeneratedCount,
  videoUngeneratedCount,
  promptBusy,
  videoBusy,
  onSelectPromptUngenerated,
  onSelectVideoUngenerated,
  onClear,
  onGeneratePrompts,
  onGenerateVideos,
}: {
  count: number;
  promptActionCount: number;
  videoActionCount: number;
  promptUngeneratedCount: number;
  videoUngeneratedCount: number;
  promptBusy: boolean;
  videoBusy: boolean;
  onSelectPromptUngenerated: () => void;
  onSelectVideoUngenerated: () => void;
  onClear: () => void;
  onGeneratePrompts: () => void;
  onGenerateVideos: () => void;
}) {
  const { t } = useI18n();
  const promptState = taskButtonState({
    label: `${t.generateSelectedPrompts}${promptActionCount > 0 ? ` (${promptActionCount})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: promptActionCount === 0,
    submitting: promptBusy,
  });
  const videoState = taskButtonState({
    label: `${t.generateSelectedVideos}${videoActionCount > 0 ? ` (${videoActionCount})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: videoActionCount === 0,
    submitting: videoBusy,
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={promptUngeneratedCount === 0}
        onClick={onSelectPromptUngenerated}
      >
        {t.selectAllPromptUngenerated}
        {promptUngeneratedCount > 0 ? ` (${promptUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={videoUngeneratedCount === 0}
        onClick={onSelectVideoUngenerated}
      >
        {t.selectAllVideoUngenerated}
        {videoUngeneratedCount > 0 ? ` (${videoUngeneratedCount})` : ""}
      </button>
      <button type="button" className="btn-ghost text-xs" disabled={count === 0} onClick={onClear}>
        {t.clearSelection}
      </button>
      <span className="ml-auto text-xs text-zinc-500">
        {count} {t.selectedCount}
      </span>
      <button
        type="button"
        className="btn-ghost bg-surface text-xs"
        disabled={promptState.disabled}
        onClick={onGeneratePrompts}
      >
        {promptState.busy && <Loader2 size={12} className="animate-spin" />}
        {promptState.label}
      </button>
      <button
        type="button"
        className="btn text-xs"
        disabled={videoState.disabled}
        onClick={onGenerateVideos}
      >
        {videoState.busy && <Loader2 size={12} className="animate-spin" />}
        {videoState.label}
      </button>
    </div>
  );
}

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
  let textOffset = 0;
  return (
    <>
      {parts.map((part) => {
        const partOffset = textOffset;
        textOffset += part.text.length;
        return part.type === "mention" ? (
          <mark
            key={`${part.assetKind}:${part.assetId}:${partOffset}`}
            className="rounded bg-accent/25 px-1 py-0.5 text-accent"
            title={part.assetId}
          >
            {part.text}
          </mark>
        ) : (
          <span key={`text:${partOffset}`}>{part.text}</span>
        );
      })}
    </>
  );
}

function groupMediaCandidates(candidates: MediaCandidate[]) {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}

/**
 * Tracks a set of selected row ids, pruning ids that disappear when the
 * underlying rows change (e.g. after a refetch).
 */
function useRowSelection(allIds: string[]) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const key = allIds.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` encodes allIds
  useEffect(() => {
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => allIds.includes(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [key]);
  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return { selected, toggle, setSelected };
}

/** Batch action bar: select-all-ungenerated / clear / generate the selection. */
function BatchToolbar({
  count,
  ungeneratedCount,
  busy,
  onSelectUngenerated,
  onClear,
  onGenerate,
  extra,
}: {
  count: number;
  ungeneratedCount: number;
  busy: boolean;
  onSelectUngenerated: () => void;
  onClear: () => void;
  onGenerate: () => void;
  extra?: ReactNode;
}) {
  const { t } = useI18n();
  const generateState = taskButtonState({
    label: `${t.generateSelected}${count > 0 ? ` (${count})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: count === 0,
    submitting: busy,
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={ungeneratedCount === 0}
        onClick={onSelectUngenerated}
      >
        {t.selectAllUngenerated}
        {ungeneratedCount > 0 ? ` (${ungeneratedCount})` : ""}
      </button>
      <button type="button" className="btn-ghost text-xs" disabled={count === 0} onClick={onClear}>
        {t.clearSelection}
      </button>
      <span className="ml-auto text-xs text-zinc-500">
        {count} {t.selectedCount}
      </span>
      {extra}
      <button
        type="button"
        className="btn text-xs"
        disabled={generateState.disabled}
        onClick={onGenerate}
      >
        {generateState.busy && <Loader2 size={12} className="animate-spin" />}
        {generateState.label}
      </button>
    </div>
  );
}

/** Enlarged-preview overlay: the full image/video with its prompt below. */
function MediaLightbox({
  projectId,
  ratio,
  item,
  onClose,
}: {
  projectId: string;
  ratio: string;
  item: PreviewItem;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/70"
        onClick={onClose}
        aria-label={t.close}
      />
      <div className="panel result-surface result-structured relative z-10 flex max-h-[90vh] w-auto max-w-3xl flex-col gap-3 p-4">
        <button
          type="button"
          className="absolute right-3 top-3 text-zinc-400 hover:text-white"
          onClick={onClose}
          aria-label={t.close}
        >
          <X size={16} />
        </button>
        {item.title && <h3 className="truncate pr-6 font-medium text-white">{item.title}</h3>}
        <MediaPreview
          projectId={projectId}
          src={item.src}
          kind={item.kind}
          ratio={ratio}
          state="succeeded"
          fit="contain"
          className="max-h-[70vh] max-w-[60vw]"
        />
        {item.prompt && (
          <p className="max-w-2xl whitespace-pre-wrap font-mono text-xs text-zinc-400">
            {item.prompt}
          </p>
        )}
      </div>
    </div>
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
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const extract = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episode.id}/extract`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
      queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId, episode.id] });
    },
  });
  const active =
    isActiveGenerationState(episode.extractState) ||
    isEquivalentTaskActive(tasks.data?.tasks ?? [], {
      type: "asset_extraction",
      relatedObject: { kind: "script_episode", id: episode.id },
    });
  const state = taskButtonState({
    label: t.extractAssets,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active,
    submitting: extract.isPending,
  });
  return (
    <button
      type="button"
      className="btn shrink-0 whitespace-nowrap"
      disabled={state.disabled}
      onClick={() => extract.mutate()}
    >
      {state.busy && <Loader2 size={13} className="animate-spin" />}
      {state.label}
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

function shotSizeLabel(value: string | undefined, t: Dict) {
  const labels: Record<string, keyof Dict> = {
    extreme_wide: "shotSize_extreme_wide",
    wide: "shotSize_wide",
    full: "shotSize_full",
    medium: "shotSize_medium",
    medium_close: "shotSize_medium_close",
    close_up: "shotSize_close_up",
    extreme_close_up: "shotSize_extreme_close_up",
  };
  const key = value ? labels[value] : undefined;
  return key ? t[key] : (value ?? "");
}

function cameraMovementLabel(value: string | undefined, t: Dict) {
  const labels: Record<string, keyof Dict> = {
    static: "cameraMovement_static",
    pan_left: "cameraMovement_pan_left",
    pan_right: "cameraMovement_pan_right",
    tilt_up: "cameraMovement_tilt_up",
    tilt_down: "cameraMovement_tilt_down",
    push_in: "cameraMovement_push_in",
    pull_out: "cameraMovement_pull_out",
    tracking: "cameraMovement_tracking",
    handheld: "cameraMovement_handheld",
    crane: "cameraMovement_crane",
    orbit: "cameraMovement_orbit",
    zoom_in: "cameraMovement_zoom_in",
    zoom_out: "cameraMovement_zoom_out",
  };
  const key = value ? labels[value] : undefined;
  return key ? t[key] : (value ?? "");
}
