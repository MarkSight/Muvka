"use client";

import { AdaptiveMediaRail } from "@/components/AdaptiveMediaRail";
import { MediaLightbox as SharedMediaLightbox } from "@/components/MediaLightbox";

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
import { useViewportTier } from "@/components/home/viewportModel";
import { mediaGridMinColumn } from "@/components/mediaPreviewLayout";
import { EmptyState } from "@/components/workflow/EmptyState";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { projectSummariesQueryOptions } from "@/lib/client/projects";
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
import { isActiveGenerationState } from "@markartland/shared/enums";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Plus, X } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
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

export default function AssetsPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const ratio = useProjectRatio(projectId);
  // §7.4: the grid's minimum column width is derived per collection ratio and
  // viewport tier by `mediaGridMinColumn` (the single numeric owner) — the page
  // never hardcodes the §7.4 table. The project ratio is the collection ratio
  // here because every card in the grid already previews at that ratio
  // (`assetPreviewRatio`), which is §7.3's "one viewport ratio per collection".
  const viewportTier = useViewportTier();
  const gridColumn = mediaGridMinColumn(ratio, viewportTier);
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [keyword, setKeyword] = useState("");
  const [episodeFilter, setEpisodeFilter] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const projectType = project.data?.project.projectType ?? "comic_drama";
  const visibleTypes = useMemo(() => {
    if (projectType === "game_promo") {
      return TYPES;
    }
    return TYPES.filter(
      (type) => type !== "gameplay_clip" && type !== "card_art" && type !== "ui_capture",
    );
  }, [projectType]);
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
    mutationFn: (input: { candidateId: string; assetId: string }) =>
      api(`/api/projects/${projectId}/media-candidates/${input.candidateId}`, { method: "PATCH" }),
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
  const searchParams = useSearchParams();
  const requestedId = searchParams.get("objectId");
  const requestedKind = searchParams.get("objectKind");
  const appliedTarget = useRef<string | null>(null);
  const scrolledTarget = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedId || !data.data || appliedTarget.current === `${requestedKind}:${requestedId}`)
      return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    const asset = data.data.assets.find((item) => item.id === baseId);
    if (!asset) return;
    appliedTarget.current = `${requestedKind}:${requestedId}`;
    const nextType = TYPES.find((type) => type === asset.type);
    if (nextType) setTypeFilter(nextType);
    setEpisodeFilter("");
    setKeyword("");
    setTagFilter([]);
  }, [requestedId, requestedKind, data.data]);
  useEffect(() => {
    const target = `${requestedKind}:${requestedId}`;
    if (!requestedId || scrolledTarget.current === target) return;
    const baseId =
      requestedKind === "derived_asset"
        ? data.data?.derivedAssets?.find((item) => item.id === requestedId)?.baseAssetId
        : requestedId;
    if (data.data?.assets.find((asset) => asset.id === baseId)?.type !== typeFilter) return;
    const element = document.getElementById(`asset-${baseId}`);
    if (element) {
      element.scrollIntoView({ block: "nearest" });
      scrolledTarget.current = target;
    }
  }, [requestedId, requestedKind, typeFilter, data.data]);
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
        <h1 className="text-20 font-medium text-fg-heading">{t.assets}</h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className={`btn-ghost btn-sm ${showImport ? "bg-chip text-fg-heading" : ""}`}
            onClick={() => setShowImport((prev) => !prev)}
          >
            <Download size={14} />
            {t.importFromProject}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setCreateOpen(true)}>
            <Plus size={14} />
            {t.newAsset}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1 border-b border-line">
        {visibleTypes.map((type) => (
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

      {showImport && (
        <ImportRow projectId={projectId} ratio={ratio} onClose={() => setShowImport(false)} />
      )}

      {/* Unified filter & batch actions toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="input h-8 w-auto"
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
            className="input h-8 w-52"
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

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={selectableUngeneratedCount === 0}
            onClick={selectAllUngenerated}
          >
            {t.selectAllUngenerated}
            {selectableUngeneratedCount > 0 ? ` (${selectableUngeneratedCount})` : ""}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={batchState.disabled}
            onClick={generateSelected}
          >
            {batchState.busy && <Loader2 size={12} className="animate-spin" />}
            {batchState.label}
          </button>
          {selected.size > 0 && (
            <>
              <span className="text-12 text-fg-subtle">
                {selected.size} {t.selectedCount}
              </span>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setSelected(clearSelection())}
              >
                {t.clearSelection}
              </button>
            </>
          )}
        </div>
      </div>

      {operationMessage && (
        <div
          role="alert"
          className="rounded-xl border border-status-danger-border bg-status-danger-soft p-3 text-14 text-status-danger-fg"
        >
          {operationMessage}
        </div>
      )}

      {data.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : (
        <div className="space-y-4">
          {gridSections.map((section) => (
            <div key={section.key} className="space-y-2">
              {section.label && (
                <h2 className="text-14 font-medium text-fg-muted">{section.label}</h2>
              )}
              <div
                className="grid gap-4"
                style={{
                  // §7.4: 最小列宽只有一个 owner —— `mediaGridMinColumn(ratio, tier)`。
                  // 页面不写死表值；`--asset-grid-min` 由该函数按集合比例与视口档位解析，
                  // 16:9 / 21:9 在 mobile 档返回 singleColumn（表值「100%（单列）」）。
                  ["--asset-grid-min" as string]: `${gridColumn.minPx}px`,
                  gridTemplateColumns: gridColumn.singleColumn
                    ? "minmax(0, 1fr)"
                    : "repeat(auto-fill, minmax(var(--asset-grid-min), 1fr))",
                }}
              >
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
                    onSelectCandidate={(candidateId) =>
                      selectCandidate.mutate({ candidateId, assetId: asset.id })
                    }
                    candidatePending={
                      selectCandidate.isPending && selectCandidate.variables?.assetId === asset.id
                    }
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
}: { projectId: string; preview: AssetPreviewItem; onClose: () => void }) {
  return (
    <SharedMediaLightbox
      projectId={projectId}
      src={preview.media.src}
      kind={preview.media.kind}
      ratio={preview.ratio}
      title={preview.name}
      prompt={preview.prompt}
      onClose={onClose}
    />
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
function ImportRow({
  projectId,
  ratio,
  onClose,
}: {
  projectId: string;
  ratio: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [sourceProjectId, setSourceProjectId] = useState("");
  const [importTypeFilter, setImportTypeFilter] = useState<AssetType | "all">("all");
  const [importNameFilter, setImportNameFilter] = useState("");
  const [selectedImportIds, setSelectedImportIds] = useState<Set<string>>(new Set());

  // D-007/D-016: the cross-project importer reads the shared project summaries
  // owner — no page-local `["projects"]` key can drift from the home shelf.
  const projects = useQuery(projectSummariesQueryOptions());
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
    <section className="panel space-y-3 p-4" aria-label={t.importFromProject}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-14 font-medium text-fg-heading">{t.importFromProject}</h2>
          <p className="text-12 text-fg-subtle">{t.importSelectAssetsHint}</p>
        </div>
        <div className="flex items-center gap-2">
          <select
            className="input min-w-44"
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
          {onClose && (
            <button
              type="button"
              className="btn-ghost btn-xs text-fg-muted"
              onClick={onClose}
              aria-label={t.close}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {sourceProjectId !== "" && (
        <>
          <div className="grid gap-2 md:grid-cols-[10rem_minmax(0,1fr)_auto]">
            <select
              className="input"
              value={importTypeFilter}
              onChange={(event) => setImportTypeFilter(event.target.value as AssetType | "all")}
              aria-label={t.importTypeAria}
            >
              <option value="all">{t.importAllTypes}</option>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
            <input
              className="input"
              value={importNameFilter}
              onChange={(event) => setImportNameFilter(event.target.value)}
              placeholder={t.importNameFilterPlaceholder}
              aria-label={t.importNameFilterAria}
            />
            <button
              type="button"
              className="btn"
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
                  className={`group cursor-pointer rounded-xl border p-2 transition-colors ${
                    selectedImportIds.has(asset.id)
                      ? "border-accent bg-accent-soft"
                      : "border-line hover:border-line-strong"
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
                      frame="card"
                      className="w-full"
                    />
                    <input
                      type="checkbox"
                      className="absolute left-2 top-2"
                      checked={selectedImportIds.has(asset.id)}
                      onChange={() => toggleImportAsset(asset.id)}
                      aria-label={asset.name}
                    />
                  </div>
                  <p className="mt-1 truncate text-12 text-fg">{asset.name}</p>
                  <p className="truncate text-10 text-fg-subtle">{asset.type}</p>
                </label>
              );
            })}
            {filteredSourceAssets.length === 0 && (
              <p className="col-span-full text-12 text-fg-subtle">{t.empty}</p>
            )}
          </div>
        </>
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
    <div
      id={`asset-${asset.id}`}
      className="panel result-surface result-structured flex min-w-0 items-stretch gap-3 overflow-hidden rounded-xl p-4"
    >
      {media.kind !== "audio" && (
        <AdaptiveMediaRail
          projectId={projectId}
          src={media.src}
          kind={media.kind}
          ratio={ratio}
          state={asset.generationState}
          alt={asset.name}
          onClick={media.src ? () => onOpenPreview() : undefined}
        />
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
              <h3 className="truncate font-medium text-fg-heading">{asset.name}</h3>
            </div>
          }
          headerMeta={
            <div className="flex items-center gap-1.5">
              <StateChip state={asset.generationState} />
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={onOpenReference}
                aria-label={`${t.assetReferences}: ${asset.name}`}
              >
                {t.assetReferences}
                {referenceCount > 0 && (
                  <span className="chip ml-1 bg-chip text-fg">{referenceCount}</span>
                )}
              </button>
            </div>
          }
        />
        <AssetTagPanel
          mode="edit"
          tags={asset.tags ?? []}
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
