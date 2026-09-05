"use client";

import { AssetCardProcessing } from "@/components/AssetCardProcessing";
import {
  AssetDerivedRows,
  type DerivedAssetPreviewItem,
  type DerivedTemplateKind,
} from "@/components/AssetDerivedRows";
import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import {
  type MediaKind,
  MediaPreview,
  resolveMediaSrc,
  useProjectRatio,
} from "@/components/MediaPreview";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import {
  AssetReferencePanel,
  useAssetReferenceResult,
} from "@/components/assets/AssetReferencePanel";
import { AssetTagPanel } from "@/components/assets/AssetTagPanel";
import { CreateAssetDialog } from "@/components/assets/CreateAssetDialog";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import {
  addManySelection,
  clearSelection,
  readyIds,
  toggleSelection,
} from "@/lib/client/selection";
import {
  type TaskLike,
  isActiveTask,
  isEquivalentTaskActive,
  taskButtonState,
} from "@/lib/client/taskButtons";
import {
  type TaskSubmissionResponse,
  failureMessage,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useI18n } from "@/lib/i18n/provider";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Plus, X } from "lucide-react";
import { useParams } from "next/navigation";
import { type CSSProperties, useMemo, useState } from "react";
import { type EpisodeAssetLink, splitEpisodeAssetIds } from "./assetDefaultVisibilityModel";

interface Asset {
  id: string;
  type: string;
  name: string;
  description: string;
  prompt: string;
  generationState: string;
  errorReason: string | null;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  filePath: string | null;
  sheetKind: string | null;
  tags: string[];
  projectDefaultVisible: boolean;
}

interface DerivedAsset {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  prompt: string;
  usageScenario: string;
  generationState: string;
  generatedImagePath: string | null;
  tags: string[];
}

interface ProjectRow {
  id: string;
  name: string;
}

interface AssetPreviewItem {
  name: string;
  prompt: string;
  media: { kind: MediaKind; src: string | null };
  ratio: string;
}

/** Which media field/kind an asset type previews with. */
function assetMedia(asset: Asset): { kind: MediaKind; src: string | null } {
  if (asset.type === "clip" || asset.type === "gameplay_clip") {
    return { kind: "video", src: asset.filePath };
  }
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath };
  return { kind: "image", src: asset.generatedImagePath ?? asset.referenceImagePath };
}

function assetPreviewRatio(asset: Pick<Asset, "type">, projectRatio: string): string {
  if (asset.type === "clip" || asset.type === "gameplay_clip") return projectRatio;
  return assetSheetAspectForType(asset.type);
}

function assetPreviewFrameStyle(width = "13.333rem"): CSSProperties {
  return {
    width,
  } as CSSProperties;
}

function assetLightboxPreview(asset: Asset, projectRatio: string): AssetPreviewItem {
  return {
    name: asset.name,
    prompt: asset.prompt,
    media: assetMedia(asset),
    ratio: assetPreviewRatio(asset, projectRatio),
  };
}

function candidateLightboxPreview(
  candidate: MediaCandidate,
  name: string,
  kind: MediaKind,
  ratio: string,
): AssetPreviewItem {
  return {
    name,
    prompt: "",
    media: { kind, src: candidate.filePath },
    ratio,
  };
}

/** An asset still needs generating when it has no generated/result media yet. */
function isUngenerated(asset: Asset): boolean {
  return asset.generatedImagePath == null && asset.filePath == null;
}

function fromDerivedPreviewItem(item: DerivedAssetPreviewItem): AssetPreviewItem {
  return {
    name: item.title,
    prompt: item.prompt,
    media: { kind: item.kind, src: item.src },
    ratio: item.ratio,
  };
}

function isActiveGenerationState(state: string): boolean {
  return state === "queued" || state === "generating";
}

function isAssetImageTaskActive(tasks: TaskLike[], assetId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: assetId },
  });
}

const TYPES = [
  "character",
  "scene",
  "prop",
  "clip",
  "audio",
  "gameplay_clip",
  "card_art",
  "ui_capture",
] as const;
type AssetType = (typeof TYPES)[number];

/** 网格缩略图密度像素预算（D-021）：最小卡片宽度与每行数量上限。 */
const ASSET_GRID_MIN_CARD_WIDTH = 144;
const ASSET_GRID_MAX_PER_ROW = 6;

/** auto-fill 自适应列数，并用 max-width 卡住每行上限。 */
const assetGridStyle: CSSProperties = {
  gridTemplateColumns: `repeat(auto-fill, minmax(${ASSET_GRID_MIN_CARD_WIDTH}px, 1fr))`,
  maxWidth: `calc(${ASSET_GRID_MAX_PER_ROW} * ${ASSET_GRID_MIN_CARD_WIDTH}px + ${
    ASSET_GRID_MAX_PER_ROW - 1
  } * 0.75rem)`,
};

export default function AssetsPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const ratio = useProjectRatio(projectId);
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");
  const [episodeFilter, setEpisodeFilter] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<AssetPreviewItem | null>(null);
  const [reference, setReference] = useState<{ assetId: string; assetKind: "asset" } | null>(null);

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
  });
  const data = useQuery({
    queryKey: ["assets", projectId, episodeFilter ?? "all"],
    queryFn: () =>
      api<{
        assets: Asset[];
        derivedAssets: DerivedAsset[];
        mediaCandidates: MediaCandidate[];
        links: EpisodeAssetLink[];
      }>(
        episodeFilter
          ? `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeFilter}&projectLibrary=1`
          : `/api/projects/${projectId}/assets`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const generate = useMutation({
    mutationFn: (assetIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json: { assetIds },
      }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const deriveTemplate = useMutation({
    mutationFn: async ({
      assetId,
      kind,
    }: {
      assetId: string;
      kind: DerivedTemplateKind;
    }) => {
      const endpoint =
        kind === "pose"
          ? `/api/projects/${projectId}/assets/${assetId}/derive-three-view`
          : kind === "expression_grid"
            ? `/api/projects/${projectId}/assets/${assetId}/derive-expression-grid`
            : `/api/projects/${projectId}/assets/${assetId}/derive-costume-prop-sheet`;
      const result = await api<{ taskSubmission: TaskSubmissionResponse }>(endpoint, {
        method: "POST",
      });
      return result.taskSubmission;
    },
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [["assets", projectId]]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const updateAssetTags = useMutation({
    mutationFn: ({ assetId, tags }: { assetId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/${assetId}`, { method: "PATCH", json: { tags } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });
  const updateDerivedTags = useMutation({
    mutationFn: ({ derivedId, tags }: { derivedId: string; tags: string[] }) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedId}`, {
        method: "PATCH",
        json: { tags },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const typeLabels: Record<AssetType, string> = {
    character: t.characters,
    scene: t.scenes,
    prop: t.props,
    clip: t.clips,
    audio: t.audio,
    gameplay_clip: t.gameplayClips,
    card_art: t.cardArt,
    ui_capture: t.uiCaptures,
  };

  const availableTags = useMemo(() => {
    const set = new Set<string>();
    for (const asset of data.data?.assets ?? []) {
      for (const tag of asset.tags ?? []) set.add(tag);
    }
    for (const derived of data.data?.derivedAssets ?? []) {
      for (const tag of derived.tags ?? []) set.add(tag);
    }
    return [...set].sort();
  }, [data.data?.assets, data.data?.derivedAssets]);

  const filtered = useMemo(() => {
    const pool = data.data?.assets.filter((a) => a.type === typeFilter) ?? [];
    const tagSet = new Set(tagFilter);
    const kw = keyword.trim().toLowerCase();
    return pool.filter(
      (a) =>
        (tagSet.size === 0 || (a.tags ?? []).some((tag) => tagSet.has(tag))) &&
        (kw === "" ||
          a.name.toLowerCase().includes(kw) ||
          a.description.toLowerCase().includes(kw)),
    );
  }, [data.data?.assets, typeFilter, tagFilter, keyword]);
  const derivedByBase = useMemo(() => {
    const map = new Map<string, DerivedAsset[]>();
    for (const d of data.data?.derivedAssets ?? []) {
      map.set(d.baseAssetId, [...(map.get(d.baseAssetId) ?? []), d]);
    }
    return map;
  }, [data.data?.derivedAssets]);
  const candidatesByTarget = useMemo(
    () => groupMediaCandidates(data.data?.mediaCandidates ?? []),
    [data.data?.mediaCandidates],
  );

  /** Episode-scoped view: split the project-library union into the
   *  "used in this episode" (explicit mounts) and "project library"
   *  (default-visible) groups. No episode selected → single undivided grid. */
  const gridSections = useMemo(() => {
    if (!episodeFilter) {
      return [{ key: "all", label: null as string | null, assets: filtered }];
    }
    const byId = new Map(filtered.map((asset) => [asset.id, asset]));
    const pick = (ids: string[]) =>
      ids.map((id) => byId.get(id)).filter((asset): asset is Asset => Boolean(asset));
    const groups = splitEpisodeAssetIds(
      data.data?.links ?? [],
      (data.data?.assets ?? []).map((asset) => asset.id),
      (data.data?.derivedAssets ?? []).map((derived) => derived.id),
    );
    const sections: { key: string; label: string | null; assets: Asset[] }[] = [];
    const used = pick(groups.used.assets);
    const library = pick(groups.library.assets);
    if (used.length > 0) sections.push({ key: "used", label: t.usedInEpisode, assets: used });
    if (library.length > 0)
      sections.push({ key: "library", label: t.projectLibrary, assets: library });
    return sections;
  }, [episodeFilter, filtered, data.data?.assets, data.data?.derivedAssets, data.data?.links, t]);

  function toggle(id: string) {
    setSelected((prev) => toggleSelection(prev, id));
  }
  function selectAllUngenerated() {
    setSelected((prev) =>
      addManySelection(
        prev,
        filtered
          .filter((a) => isUngenerated(a) && !isAssetImageTaskActive(tasks.data?.tasks ?? [], a.id))
          .map((a) => a.id),
      ),
    );
  }
  function generateSelected() {
    const ids = readyIds(
      filtered,
      selected,
      (asset) => asset.id,
      (asset) => !isAssetImageTaskActive(tasks.data?.tasks ?? [], asset.id),
    );
    if (ids.length === 0) return;
    generate.mutate(ids);
    setSelected(clearSelection());
  }
  const taskRows = tasks.data?.tasks ?? [];
  const selectableUngeneratedCount = filtered.filter(
    (asset) => isUngenerated(asset) && !isAssetImageTaskActive(taskRows, asset.id),
  ).length;
  const selectedReadyCount = [...selected].filter(
    (id) => !isAssetImageTaskActive(taskRows, id),
  ).length;
  const batchState = taskButtonState({
    label: `${t.generateSelected}${selected.size > 0 ? ` (${selected.size})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: selectedReadyCount === 0,
    active: selected.size > 0 && selectedReadyCount === 0,
    submitting: generate.isPending,
  });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-white">{t.assets}</h1>
        <button type="button" className="btn" onClick={() => setCreateOpen(true)}>
          <Plus size={14} />
          {t.newAsset}
        </button>
      </div>

      <div className="flex items-center gap-1 border-b border-edge">
        {TYPES.map((type) => (
          <button
            type="button"
            key={type}
            className={`tab ${typeFilter === type ? "tab-active" : ""}`}
            onClick={() => setTypeFilter(type)}
          >
            {typeLabels[type]}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          className="input h-8 px-2 py-1 text-sm"
          value={episodeFilter ?? ""}
          onChange={(event) => setEpisodeFilter(event.target.value || null)}
          aria-label={t.allEpisodes}
        >
          <option value="">{t.allEpisodes}</option>
          {(episodes.data?.episodes ?? []).map((ep) => (
            <option key={ep.id} value={ep.id}>
              EP{ep.episode} · {ep.name}
            </option>
          ))}
        </select>
        <input
          className="input h-8 w-52 px-2 py-1 text-sm"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          placeholder={t.searchAssets}
          aria-label={t.searchAssets}
        />
        {availableTags.length > 0 && (
          <AssetTagPanel
            mode="filter"
            tags={availableTags}
            selected={tagFilter}
            onToggle={(tag) =>
              setTagFilter((prev) =>
                prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag],
              )
            }
            onClear={() => setTagFilter([])}
          />
        )}
      </div>

      <ImportRow projectId={projectId} ratio={ratio} />
      <PromoUploadRow projectId={projectId} />

      {operationMessage && (
        <div className="panel border-red-500/40 bg-red-950/30 p-3 text-sm text-red-200">
          {operationMessage}
        </div>
      )}

      {/* Batch controls */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={selectableUngeneratedCount === 0}
          onClick={selectAllUngenerated}
        >
          {t.selectAllUngenerated}
          {selectableUngeneratedCount > 0 ? ` (${selectableUngeneratedCount})` : ""}
        </button>
        <button
          type="button"
          className="btn text-xs"
          disabled={batchState.disabled}
          onClick={generateSelected}
        >
          {batchState.busy && <Loader2 size={12} className="animate-spin" />}
          {batchState.label}
        </button>
        {selected.size > 0 && (
          <>
            <span className="text-xs text-zinc-500">
              {selected.size} {t.selectedCount}
            </span>
            <button
              type="button"
              className="btn-ghost text-xs"
              onClick={() => setSelected(clearSelection())}
            >
              {t.clearSelection}
            </button>
          </>
        )}
      </div>

      {data.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : (
        <div className="space-y-4">
          {gridSections.map((section) => (
            <div key={section.key} className="space-y-2">
              {section.label && (
                <h2 className="text-sm font-medium text-zinc-400">{section.label}</h2>
              )}
              <div className="grid gap-3" style={assetGridStyle}>
                {section.assets.map((asset) => (
                  <AssetCard
                    key={asset.id}
                    projectId={projectId}
                    asset={asset}
                    ratio={ratio}
                    derived={derivedByBase.get(asset.id) ?? []}
                    assetCandidates={candidatesByTarget.get(`asset:${asset.id}:image`) ?? []}
                    derivedCandidatesById={candidatesByTarget}
                    selected={selected.has(asset.id)}
                    onToggle={() => toggle(asset.id)}
                    onSelectCandidate={(candidateId) => selectCandidate.mutate(candidateId)}
                    candidatePending={selectCandidate.isPending}
                    onOpenPreview={(item) => setPreview(item ?? assetLightboxPreview(asset, ratio))}
                    active={isAssetImageTaskActive(taskRows, asset.id)}
                    onDeriveTemplate={(kind) => deriveTemplate.mutate({ assetId: asset.id, kind })}
                    derivePendingKind={
                      deriveTemplate.isPending && deriveTemplate.variables?.assetId === asset.id
                        ? deriveTemplate.variables.kind
                        : null
                    }
                    onOpenReference={() => setReference({ assetId: asset.id, assetKind: "asset" })}
                    onUpdateTags={(tags) => updateAssetTags.mutate({ assetId: asset.id, tags })}
                    onUpdateDerivedTags={(derivedId, tags) =>
                      updateDerivedTags.mutate({ derivedId, tags })
                    }
                  />
                ))}
                {section.assets.length === 0 && <p className="text-sm text-zinc-500">{t.empty}</p>}
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="col-span-2">
              <EmptyState
                spec={{
                  variant: "template_gallery",
                  iconKey: "plus",
                  titleKey: "workflowEmptyAssetsTitle",
                  bodyKey: "workflowEmptyAssetsBody",
                  primaryCta: {
                    labelKey: "workflowEmptyAssetsCta",
                    onClick: () => setCreateOpen(true),
                  },
                }}
              />
            </div>
          )}
        </div>
      )}

      {preview && (
        <AssetLightbox projectId={projectId} preview={preview} onClose={() => setPreview(null)} />
      )}
      {reference && (
        <AssetReferencePanel
          projectId={projectId}
          assetId={reference.assetId}
          assetKind={reference.assetKind}
          onClose={() => setReference(null)}
        />
      )}
      {createOpen && (
        <CreateAssetDialog
          projectId={projectId}
          defaultType={typeFilter}
          onClose={() => setCreateOpen(false)}
        />
      )}
    </div>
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

/** Enlarged preview overlay: the full image/video with its prompt below. */
function AssetLightbox({
  projectId,
  preview,
  onClose,
}: {
  projectId: string;
  preview: AssetPreviewItem;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { media, ratio } = preview;
  const previewSrc = media.kind === "image" ? resolveMediaSrc(projectId, media.src) : null;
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
        <h3 className="truncate pr-6 font-medium text-white">{preview.name}</h3>
        {previewSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={previewSrc}
            alt={preview.name}
            className="max-h-[72vh] max-w-[82vw] rounded-md border border-edge object-contain"
          />
        ) : (
          media.src && (
            <MediaPreview
              projectId={projectId}
              src={media.src}
              kind={media.kind}
              ratio={ratio}
              state="succeeded"
              alt={preview.name}
              fit="contain"
              className="max-h-[65vh] max-w-[60vw]"
            />
          )
        )}
        {preview.prompt && (
          <p className="max-w-2xl whitespace-pre-wrap font-mono text-xs text-zinc-400">
            <span className="font-sans text-zinc-300">{t.assetPromptLabel}</span>
            {preview.prompt}
          </p>
        )}
      </div>
    </div>
  );
}

function filterCrossProjectAssets(
  assets: Asset[],
  typeFilter: AssetType | "all",
  nameFilter: string,
): Asset[] {
  const normalizedName = nameFilter.trim().toLocaleLowerCase();
  return assets.filter(
    (asset) =>
      (typeFilter === "all" || asset.type === typeFilter) &&
      (normalizedName === "" || asset.name.toLocaleLowerCase().includes(normalizedName)),
  );
}

/** Cross-project importer: filter source assets, select thumbnails, then reuse assets/import. */
function ImportRow({ projectId, ratio }: { projectId: string; ratio: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [sourceProjectId, setSourceProjectId] = useState("");
  const [importTypeFilter, setImportTypeFilter] = useState<AssetType | "all">("all");
  const [importNameFilter, setImportNameFilter] = useState("");
  const [selectedImportIds, setSelectedImportIds] = useState<Set<string>>(new Set());

  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => api<{ projects: ProjectRow[] }>("/api/projects"),
  });
  const others = (projects.data?.projects ?? []).filter((p) => p.id !== projectId);

  const sourceAssets = useQuery({
    queryKey: ["assets", sourceProjectId],
    queryFn: () => api<{ assets: Asset[] }>(`/api/projects/${sourceProjectId}/assets`),
    enabled: sourceProjectId !== "",
  });
  const filteredSourceAssets = useMemo(
    () =>
      filterCrossProjectAssets(sourceAssets.data?.assets ?? [], importTypeFilter, importNameFilter),
    [sourceAssets.data?.assets, importTypeFilter, importNameFilter],
  );

  const importMut = useMutation({
    mutationFn: (assetIds: string[]) =>
      Promise.all(
        assetIds.map((assetId) =>
          api(`/api/projects/${projectId}/assets/import`, {
            method: "POST",
            json: { sourceProjectId, sourceAssetId: assetId },
          }),
        ),
      ),
    onSuccess: () => {
      setSelectedImportIds(new Set());
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  function toggleImportAsset(assetId: string) {
    setSelectedImportIds((current) => {
      const next = new Set(current);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }

  function importSelectedAssets() {
    const assetIds = [...selectedImportIds];
    if (sourceProjectId === "" || assetIds.length === 0) return;
    importMut.mutate(assetIds);
  }

  return (
    <section className="panel space-y-3 p-3" aria-label="cross-project-import">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-white">{t.importFromProject}</h2>
          <p className="text-xs text-zinc-500">Select assets from another project</p>
        </div>
        <select
          className="input min-h-8 min-w-44 py-1 text-xs"
          value={sourceProjectId}
          onChange={(e) => {
            setSourceProjectId(e.target.value);
            setSelectedImportIds(new Set());
            setImportTypeFilter("all");
            setImportNameFilter("");
          }}
          aria-label={t.chooseProject}
        >
          <option value="">{others.length === 0 ? t.noOtherProjects : t.chooseProject}</option>
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {sourceProjectId !== "" && (
        <>
          <div className="grid gap-2 md:grid-cols-[10rem_minmax(0,1fr)_auto]">
            <select
              className="input min-h-8 py-1 text-xs"
              value={importTypeFilter}
              onChange={(event) => setImportTypeFilter(event.target.value as AssetType | "all")}
              aria-label="Asset type"
            >
              <option value="all">All types</option>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
            <input
              className="input min-h-8 py-1 text-xs"
              value={importNameFilter}
              onChange={(event) => setImportNameFilter(event.target.value)}
              placeholder="Filter by name"
              aria-label="Asset name"
            />
            <button
              type="button"
              className="btn min-h-8 px-3 text-xs"
              disabled={selectedImportIds.size === 0 || importMut.isPending}
              onClick={importSelectedAssets}
            >
              {importMut.isPending ? t.generating : t.importAction}
              {selectedImportIds.size > 0 ? ` (${selectedImportIds.size})` : ""}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {filteredSourceAssets.map((asset) => {
              const media = assetMedia(asset);
              return (
                <label
                  key={asset.id}
                  className={`group cursor-pointer rounded-md border p-2 ${
                    selectedImportIds.has(asset.id) ? "border-accent bg-accent/10" : "border-edge"
                  }`}
                >
                  <div className="relative">
                    <MediaPreview
                      projectId={sourceProjectId}
                      src={media.src}
                      kind={media.kind}
                      ratio={assetPreviewRatio(asset, ratio)}
                      state={asset.generationState}
                      alt={asset.name}
                      className="h-28 w-full"
                    />
                    <input
                      type="checkbox"
                      className="absolute left-2 top-2"
                      checked={selectedImportIds.has(asset.id)}
                      onChange={() => toggleImportAsset(asset.id)}
                      aria-label={asset.name}
                    />
                  </div>
                  <p className="mt-1 truncate text-xs text-zinc-300">{asset.name}</p>
                  <p className="truncate text-[10px] text-zinc-500">{asset.type}</p>
                </label>
              );
            })}
            {filteredSourceAssets.length === 0 && (
              <p className="col-span-full text-xs text-zinc-500">{t.empty}</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

type PromoUploadType = "character" | "scene" | "prop";

function PromoUploadRow({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [type, setType] = useState<PromoUploadType>("character");
  const [sheetKind, setSheetKind] = useState<"single" | "three_view">("single");
  const [created, setCreated] = useState<Array<{ id: string; name: string }>>([]);
  const [rejected, setRejected] = useState<Array<{ name: string; reason: string }>>([]);

  const uploadMut = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      for (const file of files) form.append("files", file, file.name);
      form.set("type", type);
      form.set("sheetKind", sheetKind);
      const response = await fetch(`/api/projects/${projectId}/assets/upload`, {
        method: "POST",
        body: form,
      });
      const result = (await response.json()) as {
        created?: Array<{ id: string; name: string }>;
        rejected?: Array<{ name: string; reason: string }>;
        error?: string;
      };
      if (!response.ok) throw new Error(result.error ?? `upload_failed_${response.status}`);
      return result;
    },
    onSuccess: (result) => {
      setCreated(result.created ?? []);
      setRejected(result.rejected ?? []);
      setFiles([]);
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  function acceptFiles(next: FileList | null) {
    if (!next) return;
    setFiles(Array.from(next));
    setCreated([]);
    setRejected([]);
  }

  const labels = t as Record<string, string | undefined>;
  const uploadLabel = labels.uploadReferenceImages ?? "Upload reference images";
  const dropLabel = labels.dropReferenceImages ?? "Drop files here or choose files";
  const threeViewLabel = labels.threeView ?? "This is a three-view sheet";
  const createdLabel = labels.created ?? "Created";
  const rejectedLabel = labels.rejected ?? "Rejected";

  return (
    <section className="panel space-y-3 p-3" aria-label={uploadLabel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-white">{uploadLabel}</h2>
        <div className="flex items-center gap-2">
          <select
            className="input min-h-8 py-1 text-xs"
            value={type}
            onChange={(event) => setType(event.target.value as PromoUploadType)}
            aria-label={labels.assetType ?? "Asset type"}
          >
            <option value="character">{t.characters}</option>
            <option value="scene">{t.scenes}</option>
            <option value="prop">{t.props}</option>
          </select>
          <label className="flex items-center gap-1 text-xs text-zinc-400">
            <input
              type="checkbox"
              checked={sheetKind === "three_view"}
              onChange={(event) => setSheetKind(event.target.checked ? "three_view" : "single")}
            />
            {threeViewLabel}
          </label>
        </div>
      </div>
      <label
        className="flex min-h-20 cursor-pointer items-center justify-center rounded-md border border-dashed border-edge px-3 py-4 text-center text-xs text-zinc-400 hover:border-accent"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          acceptFiles(event.dataTransfer.files);
        }}
      >
        <input
          className="sr-only"
          type="file"
          name="files"
          multiple
          accept="image/png,image/jpeg,image/webp"
          onChange={(event) => acceptFiles(event.target.files)}
        />
        {files.length > 0 ? `${files.length} ${dropLabel}` : dropLabel}
      </label>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-zinc-500">
          {files.map((file) => file.name).join(", ") || t.empty}
        </span>
        <button
          type="button"
          className="btn"
          disabled={uploadMut.isPending || files.length === 0}
          onClick={() => uploadMut.mutate()}
        >
          {uploadMut.isPending ? t.generating : t.importAction}
        </button>
      </div>
      {(created.length > 0 || rejected.length > 0) && (
        <div className="grid gap-2 text-xs md:grid-cols-2">
          <div className="rounded-md border border-emerald-500/20 bg-emerald-950/20 p-2">
            <p className="mb-1 font-medium text-emerald-300">{createdLabel}</p>
            {created.map((item) => (
              <p key={item.id} className="text-zinc-300">
                {item.name}
              </p>
            ))}
          </div>
          <div className="rounded-md border border-red-500/20 bg-red-950/20 p-2">
            <p className="mb-1 font-medium text-red-300">{rejectedLabel}</p>
            {rejected.map((item) => (
              <p key={`${item.name}:${item.reason}`} className="text-zinc-300">
                {item.name}: {item.reason}
              </p>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function AssetCard({
  projectId,
  asset,
  ratio: projectRatio,
  derived,
  assetCandidates,
  derivedCandidatesById,
  selected,
  onToggle,
  onSelectCandidate,
  candidatePending,
  onOpenPreview,
  active,
  onDeriveTemplate,
  derivePendingKind,
  onOpenReference,
  onUpdateTags,
  onUpdateDerivedTags,
}: {
  projectId: string;
  asset: Asset;
  ratio: string;
  derived: DerivedAsset[];
  assetCandidates: MediaCandidate[];
  derivedCandidatesById: Map<string, MediaCandidate[]>;
  selected: boolean;
  onToggle: () => void;
  onSelectCandidate: (candidateId: string) => void;
  candidatePending: boolean;
  onOpenPreview: (preview?: AssetPreviewItem) => void;
  active: boolean;
  onDeriveTemplate: (kind: DerivedTemplateKind) => void;
  derivePendingKind: string | null;
  onOpenReference: () => void;
  onUpdateTags: (tags: string[]) => void;
  onUpdateDerivedTags: (derivedId: string, tags: string[]) => void;
}) {
  const { t } = useI18n();
  const media = assetMedia(asset);
  // Base asset and its derived assets share the visual asset image aspect.
  const ratio = assetPreviewRatio(asset, projectRatio);

  const taskActive = active || isActiveGenerationState(asset.generationState);
  const referenceQuery = useAssetReferenceResult(projectId, asset.id, "asset");
  const referenceCount = referenceQuery.data?.found
    ? referenceQuery.data.byEpisode.reduce((n, group) => n + group.items.length, 0)
    : 0;

  return (
    <div className="panel result-surface result-structured flex min-w-0 items-stretch gap-3 overflow-hidden p-3">
      {media.kind !== "audio" && (
        <div
          className="asset-preview-rail min-h-16 max-w-[42%] shrink-0 self-stretch overflow-hidden"
          style={assetPreviewFrameStyle()}
        >
          <MediaPreview
            projectId={projectId}
            src={media.src}
            kind={media.kind}
            ratio={ratio}
            state={asset.generationState}
            alt={asset.name}
            className="h-full min-h-16 w-full"
            onClick={media.src ? () => onOpenPreview() : undefined}
          />
        </div>
      )}
      <div className="min-w-0 flex-1 space-y-2">
        <AssetCardProcessing
          projectId={projectId}
          asset={asset}
          active={taskActive}
          headerLeading={
            <div className="flex min-w-0 items-center gap-2">
              <input
                type="checkbox"
                className="shrink-0"
                checked={selected}
                onChange={onToggle}
                aria-label={asset.name}
              />
              <h3 className="truncate font-medium text-white">{asset.name}</h3>
            </div>
          }
          headerMeta={
            <div className="flex items-center gap-1.5">
              <StateChip state={asset.generationState} />
              <button
                type="button"
                className="btn-ghost px-2 py-1 text-[11px]"
                onClick={onOpenReference}
                aria-label={`${t.assetReferences}: ${asset.name}`}
              >
                {t.assetReferences}
                {referenceCount > 0 && (
                  <span className="chip ml-1 bg-zinc-800 text-zinc-300">{referenceCount}</span>
                )}
              </button>
            </div>
          }
        />
        <AssetTagPanel
          mode="edit"
          tags={asset.tags ?? []}
          onToggle={() => {}}
          onAdd={(tag) => onUpdateTags([...(asset.tags ?? []), tag])}
          onRemove={(tag) => onUpdateTags((asset.tags ?? []).filter((x) => x !== tag))}
        />
        {media.kind === "image" && assetCandidates.length > 0 && (
          <MediaCandidateStrip
            projectId={projectId}
            candidates={assetCandidates}
            kind="image"
            ratio={ratio}
            onSelect={(candidateId) => {
              if (!candidatePending) onSelectCandidate(candidateId);
            }}
            onPreview={(candidate) =>
              onOpenPreview(candidateLightboxPreview(candidate, asset.name, "image", ratio))
            }
          />
        )}
        {media.kind === "audio" && (
          <MediaPreview
            projectId={projectId}
            src={asset.filePath}
            kind="audio"
            ratio={ratio}
            state={asset.generationState}
          />
        )}
        <AssetDerivedRows
          projectId={projectId}
          derived={derived}
          candidatesById={derivedCandidatesById}
          ratio={ratio}
          onSelectCandidate={onSelectCandidate}
          onOpenPreview={(item) => onOpenPreview(fromDerivedPreviewItem(item))}
          baseAsset={asset}
          onDeriveTemplate={onDeriveTemplate}
          derivePendingKind={derivePendingKind}
          renderActions={(d) => (
            <AssetTagPanel
              mode="edit"
              tags={d.tags ?? []}
              onToggle={() => {}}
              onAdd={(tag) => onUpdateDerivedTags(d.id, [...(d.tags ?? []), tag])}
              onRemove={(tag) =>
                onUpdateDerivedTags(
                  d.id,
                  (d.tags ?? []).filter((x) => x !== tag),
                )
              }
            />
          )}
        />
      </div>
    </div>
  );
}
