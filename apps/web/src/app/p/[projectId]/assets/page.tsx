"use client";

import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import {
  type MediaKind,
  MediaPreview,
  resolveMediaSrc,
  useProjectRatio,
} from "@/components/MediaPreview";
import { MentionTextarea } from "@/components/MentionTextarea";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { type TaskLike, isEquivalentTaskActive, taskButtonState } from "@/lib/client/taskButtons";
import { useI18n } from "@/lib/i18n/provider";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Eye, Loader2, Pencil, Plus, RefreshCw, X } from "lucide-react";
import { useParams } from "next/navigation";
import { type CSSProperties, useMemo, useState } from "react";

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
  if (asset.type === "clip") return { kind: "video", src: asset.filePath };
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath };
  return { kind: "image", src: asset.generatedImagePath ?? asset.referenceImagePath };
}

/**
 * Assets are the one exception to the project ratio: design sheets need their
 * own canvas (character turnarounds 4:1, props 1:1, scenes 16:9) so the
 * multi-view layout isn't cropped. Generated clips are real video and follow
 * the project ratio; audio has no frame so the value is unused.
 */
function assetPreviewRatio(asset: Pick<Asset, "type">, projectRatio: string): string {
  if (asset.type === "clip") return projectRatio;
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

function derivedLightboxPreview(derived: DerivedAsset, ratio: string): AssetPreviewItem {
  return {
    name: derived.name,
    prompt: [derived.usageScenario, derived.prompt].filter(Boolean).join("\n\n"),
    media: { kind: "image", src: derived.generatedImagePath },
    ratio,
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

function isActiveTask(task: TaskLike): boolean {
  return task.state === "pending" || task.state === "running";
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

const TYPES = ["character", "scene", "prop", "clip", "audio"] as const;
type AssetType = (typeof TYPES)[number];

export default function AssetsPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const ratio = useProjectRatio(projectId);
  const [typeFilter, setTypeFilter] = useState<AssetType>("character");
  const [prompt, setPrompt] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<AssetPreviewItem | null>(null);

  const data = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[]; mediaCandidates: MediaCandidate[] }>(
        `/api/projects/${projectId}/assets`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const create = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/assets`, {
        method: "POST",
        json: { type: typeFilter, name: buildAssetName(typeLabels[typeFilter], prompt), prompt },
      }),
    onSuccess: () => {
      setPrompt("");
      setCreateOpen(false);
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  const generate = useMutation({
    mutationFn: (assetIds: string[]) =>
      api(`/api/projects/${projectId}/assets/generate`, { method: "POST", json: { assetIds } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  // Regenerate = persist the (possibly edited) prompt, then queue generation so
  // the run uses the user's latest prompt.
  const regenerate = useMutation({
    mutationFn: async ({ assetId, prompt: text }: { assetId: string; prompt: string }) => {
      await api(`/api/projects/${projectId}/assets/${assetId}`, {
        method: "PATCH",
        json: { prompt: text },
      });
      await api(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json: { assetIds: [assetId] },
      });
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const typeLabels: Record<AssetType, string> = {
    character: t.characters,
    scene: t.scenes,
    prop: t.props,
    clip: t.clips,
    audio: t.audio,
  };

  const filtered = useMemo(
    () => data.data?.assets.filter((a) => a.type === typeFilter) ?? [],
    [data.data?.assets, typeFilter],
  );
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

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }
  function selectAllUngenerated() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const a of filtered) {
        if (isUngenerated(a) && !isAssetImageTaskActive(tasks.data?.tasks ?? [], a.id)) {
          next.add(a.id);
        }
      }
      return next;
    });
  }
  function generateSelected() {
    const readyIds = [...selected].filter(
      (id) => !isAssetImageTaskActive(tasks.data?.tasks ?? [], id),
    );
    if (readyIds.length === 0) return;
    generate.mutate(readyIds);
    setSelected(new Set());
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

      <ImportRow projectId={projectId} ratio={ratio} />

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
              onClick={() => setSelected(new Set())}
            >
              {t.clearSelection}
            </button>
          </>
        )}
      </div>

      {data.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {filtered.map((asset) => (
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
              onGenerate={() => generate.mutate([asset.id])}
              onRegenerate={(text) => regenerate.mutate({ assetId: asset.id, prompt: text })}
              onSelectCandidate={(candidateId) => selectCandidate.mutate(candidateId)}
              onOpenPreview={(item) => setPreview(item ?? assetLightboxPreview(asset, ratio))}
              active={isAssetImageTaskActive(taskRows, asset.id)}
              busy={regenerate.isPending || generate.isPending}
            />
          ))}
          {filtered.length === 0 && <p className="col-span-2 text-sm text-zinc-500">{t.empty}</p>}
        </div>
      )}

      {preview && (
        <AssetLightbox projectId={projectId} preview={preview} onClose={() => setPreview(null)} />
      )}
      {createOpen && (
        <CreateAssetDialog
          projectId={projectId}
          typeLabel={typeLabels[typeFilter]}
          prompt={prompt}
          busy={create.isPending}
          onPromptChange={setPrompt}
          onClose={() => setCreateOpen(false)}
          onSave={() => create.mutate()}
        />
      )}
    </div>
  );
}

function buildAssetName(typeLabel: string, prompt: string): string {
  const normalized = prompt.trim().replace(/\s+/g, " ");
  return normalized ? `${typeLabel} - ${normalized.slice(0, 24)}` : typeLabel;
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

function CreateAssetDialog({
  projectId,
  typeLabel,
  prompt,
  busy,
  onPromptChange,
  onClose,
  onSave,
}: {
  projectId: string;
  typeLabel: string;
  prompt: string;
  busy: boolean;
  onPromptChange: (prompt: string) => void;
  onClose: () => void;
  onSave: () => void;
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
      <div className="panel relative z-10 w-full max-w-lg space-y-4 p-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white">{t.newAsset}</h2>
            <p className="text-xs text-zinc-500">{typeLabel}</p>
          </div>
          <button
            type="button"
            className="text-zinc-400 hover:text-white"
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={16} />
          </button>
        </div>
        <MentionTextarea
          projectId={projectId}
          className="input min-h-32 w-full resize-y text-sm"
          placeholder={t.prompt}
          value={prompt}
          onChange={onPromptChange}
        />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="button" className="btn" disabled={!prompt.trim() || busy} onClick={onSave}>
            {t.save}
          </button>
        </div>
      </div>
    </div>
  );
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

/** Compact single-row cross-project importer with a hover preview popover. */
function ImportRow({ projectId, ratio }: { projectId: string; ratio: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [srcProject, setSrcProject] = useState("");
  const [srcAsset, setSrcAsset] = useState("");

  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => api<{ projects: ProjectRow[] }>("/api/projects"),
  });
  const others = (projects.data?.projects ?? []).filter((p) => p.id !== projectId);

  const srcAssets = useQuery({
    queryKey: ["assets", srcProject],
    queryFn: () => api<{ assets: Asset[] }>(`/api/projects/${srcProject}/assets`),
    enabled: srcProject !== "",
  });
  const selectedAsset = srcAssets.data?.assets.find((a) => a.id === srcAsset) ?? null;

  const importMut = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/assets/import`, {
        method: "POST",
        json: { sourceProjectId: srcProject, sourceAssetId: srcAsset },
      }),
    onSuccess: () => {
      setSrcAsset("");
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  return (
    <div className="panel flex min-h-12 items-center gap-2 p-2">
      <span className="shrink-0 text-xs text-zinc-400">{t.importFromProject}</span>
      <div className="grid min-w-0 flex-1 grid-cols-3 items-center gap-2">
        <select
          className="input min-h-8 w-full py-1 text-xs"
          value={srcProject}
          onChange={(e) => {
            setSrcProject(e.target.value);
            setSrcAsset("");
          }}
        >
          <option value="">{others.length === 0 ? t.noOtherProjects : t.chooseProject}</option>
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          className="input min-h-8 min-w-0 w-full py-1 text-xs disabled:opacity-50"
          value={srcAsset}
          disabled={srcProject === ""}
          onChange={(e) => setSrcAsset(e.target.value)}
        >
          <option value="">{t.chooseAsset}</option>
          {(srcAssets.data?.assets ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.type} · {a.name}
            </option>
          ))}
        </select>
        <div className="flex min-w-0 justify-end gap-2">
          {selectedAsset && (
            <div className="group relative shrink-0">
              <span className="flex h-8 cursor-default items-center gap-1 rounded-md border border-edge px-2 text-xs text-zinc-400">
                <Eye size={12} />
                {t.previewLabel}
              </span>
              <div className="panel invisible absolute right-0 top-full z-20 mt-1 w-44 p-2 group-hover:visible">
                <MediaPreview
                  projectId={srcProject}
                  src={assetMedia(selectedAsset).src}
                  kind={assetMedia(selectedAsset).kind}
                  ratio={assetPreviewRatio(selectedAsset, ratio)}
                  state={selectedAsset.generationState}
                  alt={selectedAsset.name}
                />
                <p className="mt-1 truncate text-xs text-zinc-300">{selectedAsset.name}</p>
              </div>
            </div>
          )}
          <button
            type="button"
            className="btn h-8 shrink-0 px-3 text-xs"
            disabled={srcAsset === "" || importMut.isPending}
            onClick={() => importMut.mutate()}
          >
            {t.importAction}
          </button>
        </div>
      </div>
    </div>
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
  onGenerate,
  onRegenerate,
  onSelectCandidate,
  onOpenPreview,
  active,
  busy,
}: {
  projectId: string;
  asset: Asset;
  ratio: string;
  derived: DerivedAsset[];
  assetCandidates: MediaCandidate[];
  derivedCandidatesById: Map<string, MediaCandidate[]>;
  selected: boolean;
  onToggle: () => void;
  onGenerate: () => void;
  onRegenerate: (prompt: string) => void;
  onSelectCandidate: (candidateId: string) => void;
  onOpenPreview: (preview?: AssetPreviewItem) => void;
  active: boolean;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(asset.prompt);
  const media = assetMedia(asset);
  // Base asset and its derived assets share the type's sheet aspect.
  const ratio = assetPreviewRatio(asset, projectRatio);

  function startEdit() {
    setDraft(asset.prompt);
    setEditing(true);
  }
  function saveAndRegenerate() {
    onRegenerate(draft);
    setEditing(false);
  }
  const taskActive = active || isActiveGenerationState(asset.generationState);
  const regenerateState = taskButtonState({
    label: t.regenerate,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: busy,
  });
  const generateState = taskButtonState({
    label: t.generateImage,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active: taskActive,
    submitting: busy,
  });

  return (
    <div className="panel result-surface result-structured flex items-stretch gap-3 p-3">
      {media.kind !== "audio" && (
        <div
          className="asset-preview-rail min-h-16 max-w-[42%] shrink-0 self-stretch"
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
        <div className="flex items-center justify-between gap-2">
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
          <div className="flex shrink-0 items-center gap-1">
            <StateChip state={asset.generationState} />
            <button
              type="button"
              className="btn-ghost px-1.5 py-1 text-xs"
              title={t.editPrompt}
              onClick={editing ? () => setEditing(false) : startEdit}
            >
              <Pencil size={13} />
            </button>
            <button
              type="button"
              className="btn-ghost px-1.5 py-1 text-xs"
              title={regenerateState.label}
              disabled={regenerateState.disabled}
              onClick={() => onRegenerate(asset.prompt)}
            >
              {regenerateState.busy ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <RefreshCw size={13} />
              )}
            </button>
            <button
              type="button"
              className="btn-ghost px-2 py-1 text-xs"
              title={generateState.label}
              disabled={generateState.disabled}
              onClick={onGenerate}
            >
              {generateState.busy ? <Loader2 size={13} className="animate-spin" /> : "▶"}
            </button>
          </div>
        </div>
        {asset.description && (
          <p className="result-content text-xs">
            <span className="font-medium text-zinc-300">{t.assetDescriptionLabel}</span>
            {asset.description}
          </p>
        )}

        {editing ? (
          <div className="space-y-1">
            <MentionTextarea
              projectId={projectId}
              className="input min-h-16 w-full resize-y font-mono text-[11px]"
              value={draft}
              onChange={setDraft}
              placeholder={t.prompt}
            />
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="btn flex items-center gap-1 px-2 py-1 text-xs"
                disabled={regenerateState.disabled}
                onClick={saveAndRegenerate}
              >
                {regenerateState.busy ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Check size={12} />
                )}
                {regenerateState.label}
              </button>
              <button
                type="button"
                className="btn-ghost flex items-center gap-1 px-2 py-1 text-xs"
                onClick={() => setEditing(false)}
              >
                <X size={12} />
                {t.cancel}
              </button>
            </div>
          </div>
        ) : (
          asset.prompt && (
            <p className="line-clamp-4 font-mono text-[11px] text-zinc-500">
              <span className="font-sans font-medium text-zinc-400">{t.assetPromptLabel}</span>
              {asset.prompt}
            </p>
          )
        )}

        {asset.errorReason && <p className="text-xs text-red-400">{asset.errorReason}</p>}
        {media.kind === "image" && assetCandidates.length > 0 && (
          <MediaCandidateStrip
            projectId={projectId}
            candidates={assetCandidates}
            kind="image"
            ratio={ratio}
            onSelect={onSelectCandidate}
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
        {derived.length > 0 && (
          <div className="border-t border-edge pt-2">
            <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">{t.derived}</p>
            {derived.map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center gap-2 py-1 text-xs text-zinc-300"
              >
                <div
                  className="asset-derived-preview-frame h-8 max-w-[45%] shrink-0"
                  style={assetPreviewFrameStyle("8rem")}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={d.generatedImagePath}
                    kind="image"
                    ratio={ratio}
                    state={d.generationState}
                    alt={d.name}
                    className="h-full w-full"
                    onClick={
                      d.generatedImagePath
                        ? () => onOpenPreview(derivedLightboxPreview(d, ratio))
                        : undefined
                    }
                  />
                </div>
                <span className="chip bg-zinc-800 text-zinc-400">{d.kind}</span>
                <span className="truncate">{d.name}</span>
                <span className="ml-auto">
                  <StateChip state={d.generationState} />
                </span>
                {(derivedCandidatesById.get(`derived_asset:${d.id}:image`) ?? []).length > 0 && (
                  <div className="basis-full pl-12">
                    <MediaCandidateStrip
                      projectId={projectId}
                      candidates={derivedCandidatesById.get(`derived_asset:${d.id}:image`) ?? []}
                      kind="image"
                      ratio={ratio}
                      onSelect={onSelectCandidate}
                      onPreview={(candidate) =>
                        onOpenPreview(candidateLightboxPreview(candidate, d.name, "image", ratio))
                      }
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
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
    remote_pending: "bg-cyan-950 text-cyan-300",
    abandoned_pending: "bg-violet-950 text-violet-300",
    expired: "bg-zinc-800 text-zinc-400",
    ignored: "bg-zinc-800 text-zinc-400",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.idle}`}>{label}</span>;
}
