"use client";

import { AdaptiveMediaRail } from "@/components/AdaptiveMediaRail";
import { MediaLightbox as SharedMediaLightbox } from "@/components/MediaLightbox";

import { AssetCardProcessing } from "@/components/AssetCardProcessing";
import { AssetDerivedRows, type DerivedAssetPreviewItem } from "@/components/AssetDerivedRows";
import { AssetMentionText } from "@/components/AssetMentionText";
import { BlockingEditor } from "@/components/BlockingEditor";
import { type CameraPreset, CameraPresetControl } from "@/components/CameraPresetControl";
import { CandidateBackfillPicker } from "@/components/CandidateBackfillPicker";
import { useConfirm } from "@/components/ConfirmDialog";
import { ContinuityPanel } from "@/components/ContinuityPanel";
import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import type { EpisodeSummary } from "@/components/EpisodeScriptsPanel";
import { EpisodeSelect } from "@/components/EpisodeSelect";
import { EpisodeWorkspaceEditor } from "@/components/EpisodeWorkspaceEditor";
import type { GenerationBarModelOption, GenerationCapabilities } from "@/components/GenerationBar";
import { KeyframeEditor, type KeyframeValue } from "@/components/KeyframeEditor";
import { LipsyncEntry } from "@/components/LipsyncEntry";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import {
  type MediaKind,
  MediaPreview,
  resolveMediaSrc,
  useProjectRatio,
} from "@/components/MediaPreview";
import { MotionRegionBrush } from "@/components/MotionRegionBrush";
import { PromptBasisPreviewPanel } from "@/components/PromptBasisPreview";
import { PromptEnhancePanel } from "@/components/PromptEnhancePanel";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { TrackReferenceMentionChips } from "@/components/TrackReferenceMentionChips";
import { ChannelVariantMatrix } from "@/components/ad/ChannelVariantMatrix";
import { DeliveryChecklist } from "@/components/ad/DeliveryChecklist";
import { useAgentSurfaceOverrides } from "@/components/agent/AgentSurfaceContext";
import { EpisodeRevisionHistory } from "@/components/production/EpisodeRevisionHistory";
import { ProductionRunWorkspace } from "@/components/production/ProductionRunWorkspace";
import { ReviewAnnotations } from "@/components/production/ReviewAnnotations";
import { VisualContinuityPanel } from "@/components/production/VisualContinuityPanel";
import { TrackModeSelector } from "@/components/workflow/TrackModeSelector";
import { WorkspaceAuxiliary } from "@/components/workflow/WorkspaceSupport";
import { useBatchedExpand } from "@/components/workflow/useBatchedExpand";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api } from "@/lib/api";
import {
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { confirmRegenerate, promptGenerationMode } from "@/lib/client/promptGeneration";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import { readyIds, useSelection } from "@/lib/client/selection";
import { formatStoryboardStreamItem } from "@/lib/client/storyboardStreamPreview";
import {
  type TaskLike,
  isActiveTask,
  isEquivalentTaskActive,
  latestObjectPromptFailure,
  promptButtonLabel,
  taskButtonState,
} from "@/lib/client/taskButtons";
import {
  type TaskSubmissionResponse,
  failureMessage,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { trackPreviewMedia } from "@/lib/client/trackPreviewMedia";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { mergeCameraDirectives } from "@/lib/server/promptBlockingProjection";
import { downloadableTrackIds } from "@/lib/server/trackArchiveSelection";
import type { PromptDependencyManifest } from "@markartland/shared";
import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { assetSheetAspectForType } from "@markartland/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Download, Loader2, X } from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useEffect, useMemo, useState } from "react";
import {
  invalidateEpisodeTrackGeneration,
  retryContinuityConfirmationFailures,
} from "./continuityPanelActions";

/** What the enlarged-preview overlay shows: the media plus its prompt. */
interface PreviewItem {
  kind: MediaKind;
  src: string;
  ratio?: string;
  title?: string;
  prompt?: string;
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
  return (
    isEquivalentTaskActive(tasks, {
      type: "prompt_generation",
      relatedObject: { kind: "video_track", id: trackId },
    }) ||
    isEquivalentTaskActive(tasks, {
      type: "video_prompt_generation",
      relatedObject: { kind: "video_track", id: trackId },
    })
  );
}

function isObjectPromptTaskActive(
  tasks: TaskLike[],
  kind: "asset" | "derived_asset" | "storyboard",
  id: string,
): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "prompt_generation",
    relatedObject: { kind, id },
  });
}

function isVideoTaskActive(tasks: TaskLike[], trackId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "video_generation",
    relatedObject: { kind: "video_track", id: trackId },
  });
}

function isAssetImageTaskActive(tasks: TaskLike[], assetId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: assetId },
  });
}

/**
 * The production area. Production state is scoped to one script episode
 * (ScriptEpisode 1:1 production workspace set), so an episode must be
 * selected before any workspace is shown.
 */
export default function ProductionPage() {
  return (
    <Suspense fallback={null}>
      <ProductionPageBody />
    </Suspense>
  );
}

function ProductionPageBody() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const [episodeId, setEpisodeId] = useState<string | null>(null);
  const [active, setActive] = useState(searchParams?.get("tab") ?? "asset_list");

  // Sync active tab to URL search params.
  useEffect(() => {
    const current = searchParams?.get("tab");
    if (active !== current) {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      params.set("tab", active);
      window.history.replaceState(null, "", `?${params.toString()}`);
    }
  }, [active, searchParams]);
  const { confirm, dialog: revisionConfirmDialog } = useConfirm();
  const workflowAnchor = useWorkflowAnchor(projectId);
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

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const isAdSeries = project.data?.project.projectType === "ad_series";

  const episodes = useQuery({
    queryKey: ["episodes", projectId],
    queryFn: () => api<{ episodes: EpisodeSummary[] }>(`/api/projects/${projectId}/episodes`),
    refetchInterval: activeOnlyQueryRefetchInterval<{ episodes: EpisodeSummary[] }>(
      8000,
      (data) => data?.episodes,
    ),
  });
  const workflowTodo = useQuery({
    queryKey: ["workflowTodo", projectId],
    queryFn: () =>
      api<{ kinds: { kind: string; count: number; suppressedByTrackMode: boolean }[] }>(
        `/api/projects/${projectId}/workflow/todo`,
      ),
    staleTime: 15_000,
  });
  const rows = episodes.data?.episodes ?? [];

  useEffect(() => {
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  // Deep-link target from the reverse-lookup panel: ?scriptEpisodeId=&focus=kind:id
  // (kind ∈ storyboard | videoTrack | episode). Read-only; scrolls to and briefly
  // highlights the referenced row once its tab has rendered.
  const focusEpisode = searchParams.get("scriptEpisodeId");
  const focusRaw = searchParams.get("focus");
  useEffect(() => {
    if (!focusEpisode || !rows.some((ep) => ep.id === focusEpisode)) return;
    setEpisodeId(focusEpisode);
  }, [focusEpisode, rows]);
  const focusTarget = useMemo(() => {
    if (!focusRaw) return null;
    const sep = focusRaw.indexOf(":");
    if (sep <= 0) return null;
    const kind = focusRaw.slice(0, sep);
    const id = focusRaw.slice(sep + 1);
    if (kind !== "storyboard" && kind !== "videoTrack" && kind !== "episode") return null;
    return { kind, id };
  }, [focusRaw]);
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget.kind === "storyboard") setActive("storyboard_table");
    else if (focusTarget.kind === "videoTrack") setActive("video_tracks");
    else setActive("asset_list");
  }, [focusTarget]);
  useEffect(() => {
    if (!focusTarget) return;
    const id = focusTarget.id;
    // The target row only exists once the focus tab has mounted and its data
    // loaded, so poll for the element instead of guessing a delay.
    let tries = 0;
    const interval = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-focus-id="${CSS.escape(id)}"]`);
      if (el) {
        window.clearInterval(interval);
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        // §2.3 focus ring: the locator flash consumes the registered focus-ring token
        // instead of a raw hex literal, so it tracks the theme.
        el.style.boxShadow = "0 0 0 2px var(--mal-focus-ring)";
        el.style.transition = "box-shadow var(--motion-enter) var(--motion-ease-out)";
        window.setTimeout(() => {
          el.style.boxShadow = "";
        }, 2600);
        return;
      }
      if (++tries >= 10) window.clearInterval(interval);
    }, 150);
    return () => window.clearInterval(interval);
  }, [focusTarget]);

  const selected = rows.find((ep) => ep.id === episodeId);
  const pendingStoryboardTodo = workflowTodo.data?.kinds.find(
    (item) => item.kind === "script_episode_storyboards_missing",
  );

  // Ordered by the production pipeline: assets feed storyboard images, which
  // project into video tracks. The shooting plan is a free-form notes workspace
  // and sits last. Ad series adds channel variants and delivery tabs.
  const tabs = [
    { kind: "asset_list", label: t.assetList },
    { kind: "storyboard_table", label: t.storyboardTable },
    { kind: "video_tracks", label: t.videoTracks },
    { kind: "shooting_plan", label: t.shootingPlan },
    ...(isAdSeries
      ? [
          { kind: "channel_variants", label: t.adChannelVariants },
          { kind: "delivery", label: t.adDelivery },
        ]
      : []),
  ];

  // Detect any in-flight shooting_plan or storyboard streams. When the agent is
  // generating a plan for an EP that doesn't exist yet (key is "ep#N") or whose
  // DB row was just skeleton-created, we surface the streaming output as an
  // "incoming" read-only preview — so the user sees live progress regardless of
  // which tab is active or whether the EP has been fully persisted.
  const allShootingPlanStreams = useGenerationStreamsByPrefix("shooting_plan:");
  const allStoryboardStreams = useGenerationStreamsByPrefix("storyboard:");
  const knownEpisodeIds = new Set(rows.map((ep) => ep.id));

  // Incoming = actively streaming AND not yet matched to a known EP id.
  // (Keys keyed by real id will be picked up by EpisodeWorkspaceEditor once the
  // user selects that EP; keys with ep#N / surface have no direct owner yet.)
  const incomingShootingPlans = useMemo(
    () =>
      allShootingPlanStreams.filter(
        (s) => isStreaming(s) && !knownEpisodeIds.has(s.key.replace("shooting_plan:", "")),
      ),
    [allShootingPlanStreams, knownEpisodeIds],
  );
  const incomingStoryboards = useMemo(
    () =>
      allStoryboardStreams.filter(
        (s) => isStreaming(s) && !knownEpisodeIds.has(s.key.replace("storyboard:", "")),
      ),
    [allStoryboardStreams, knownEpisodeIds],
  );

  const unifiedPlanId = searchParams.get("planId");
  const unifiedRunId = searchParams.get("runId");
  if (unifiedPlanId || unifiedRunId) {
    return (
      <ProductionRunWorkspace
        projectId={projectId}
        planId={unifiedPlanId ?? undefined}
        runId={unifiedRunId ?? undefined}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="shrink-0 whitespace-nowrap text-lg font-medium text-fg-heading">
          {t.production}
        </h1>
        {rows.length > 0 && (
          <EpisodeSelect
            value={episodeId ?? ""}
            onChange={(nextEpisodeId) => {
              setEpisodeId(nextEpisodeId);
              workflowAnchor.setAnchor({
                stageId: "production",
                objectKind: "script_episode",
                objectId: nextEpisodeId,
                episodeId: nextEpisodeId,
                subTab: active,
              });
            }}
            ariaLabel={t.selectEpisode}
            episodes={rows}
          />
        )}
        {selected && (
          <TrackModeSelector
            projectId={projectId}
            episodeId={selected.id}
            hasPendingStoryboardTodo={(pendingStoryboardTodo?.count ?? 0) > 0}
            pendingCount={pendingStoryboardTodo?.count ?? 0}
          />
        )}
      </div>

      {/* Incoming streaming previews — shown regardless of which tab/EP is active.
          These appear when the agent is generating a shooting plan or storyboard
          for an EP that hasn't been fully persisted yet. */}
      {incomingShootingPlans.map((s) => (
        <div key={s.key} className="panel result-surface space-y-1 p-3">
          <p className="text-xs font-medium text-fg-muted">{t.shootingPlan}</p>
          <StreamingTextView text={s.text} className="text-sm" plain />
        </div>
      ))}
      {incomingStoryboards.map((s) => (
        <div key={s.key} className="panel result-surface space-y-1 p-3">
          <p className="text-xs font-medium text-fg-muted">{t.storyboardTable}</p>
          <StreamingItemList
            items={s.items}
            renderItem={(item, index) => {
              const preview = formatStoryboardStreamItem(item, index);
              return (
                <div className="flex gap-2">
                  <span className="shrink-0 text-fg-subtle">{preview.title}</span>
                  <span className="min-w-0 text-fg">{preview.body}</span>
                </div>
              );
            }}
          />
        </div>
      ))}

      {episodes.isLoading ? (
        <LoadingPanel label={t.loading} />
      ) : rows.length === 0 &&
        incomingShootingPlans.length === 0 &&
        incomingStoryboards.length === 0 ? (
        <div className="panel space-y-2 p-4">
          <p className="text-sm text-fg-muted">{t.productionNeedsEpisode}</p>
          <p className="text-sm text-fg-subtle">{t.noEpisodes}</p>
        </div>
      ) : !episodeId ? null : (
        <>
          <div className="flex items-center gap-1 border-b border-line">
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

          <WorkspaceAuxiliary>
            <ContinuityPanel key={episodeId} projectId={projectId} episodeId={episodeId} />
          </WorkspaceAuxiliary>

          {active === "shooting_plan" && (
            <EpisodeWorkspaceEditor
              projectId={projectId}
              episodeId={episodeId}
              kind={active}
              episodeNumber={selected?.episode}
            />
          )}
          {active === "storyboard_table" && (
            <EpisodeStoryboardTable
              projectId={projectId}
              episodeId={episodeId}
              episodeNumber={selected?.episode}
              onFocusStoryboard={(storyboardId) =>
                workflowAnchor.setAnchor({
                  stageId: "production",
                  objectKind: "storyboard",
                  objectId: storyboardId,
                  episodeId,
                  subTab: "storyboard_table",
                })
              }
            />
          )}
          {active === "asset_list" && (
            <EpisodeAssetsPanel projectId={projectId} episodeId={episodeId} episode={selected} />
          )}
          {active === "video_tracks" && (
            <EpisodeTracksPanel projectId={projectId} episodeId={episodeId} />
          )}
          {active === "channel_variants" && <ChannelVariantMatrix projectId={projectId} />}
          {active === "delivery" && <DeliveryChecklist projectId={projectId} />}
          <WorkspaceAuxiliary panel="context">
            <EpisodeRevisionHistory
              key={episodeId}
              projectId={projectId}
              episodeId={episodeId}
              labels={{
                title: t.episodeRevisionHistory,
                retention: (limit) => t.episodeRevisionRetention.replace("{limit}", String(limit)),
                savePointName: t.episodeRevisionSavePointName,
                createSavePoint: t.episodeRevisionCreateSavePoint,
                loading: t.loading,
                loadFailed: t.episodeRevisionLoadFailed,
                automaticSnapshot: (version) =>
                  t.episodeRevisionAutomaticSnapshot.replace("{version}", String(version)),
                restore: t.restore,
                diffSummary: (changed, opaque) =>
                  t.episodeRevisionDiffSummary
                    .replace("{changed}", String(changed))
                    .replace("{opaque}", String(opaque)),
                restoreFailed: t.episodeRevisionRestoreFailed,
                nextPage: t.nextPage,
                previousPage: t.previousPage,
              }}
              onConfirmRestore={() =>
                confirm({
                  title: t.episodeRevisionRestoreTitle,
                  message: t.episodeRevisionRestoreConfirm,
                  confirmLabel: t.restore,
                  destructive: true,
                })
              }
            />
          </WorkspaceAuxiliary>
          {revisionConfirmDialog}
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

/** Which media field/kind an asset type previews with. */
function assetMedia(asset: Asset): { kind: MediaKind; src: string | null } {
  if (asset.type === "clip") return { kind: "video", src: asset.filePath };
  if (asset.type === "audio") return { kind: "audio", src: asset.filePath };
  return { kind: "image", src: asset.generatedImagePath ?? asset.referenceImagePath };
}

function assetPreviewRatio(asset: Pick<Asset, "type">, projectRatio: string): string {
  if (asset.type === "clip") return projectRatio;
  return assetSheetAspectForType(asset.type);
}

function assetPreviewItem(asset: Asset, projectRatio: string): PreviewItem | null {
  const media = assetMedia(asset);
  if (!media.src) return null;
  return {
    kind: media.kind,
    src: media.src,
    ratio: assetPreviewRatio(asset, projectRatio),
    title: asset.name,
    prompt: asset.prompt,
  };
}

function candidatePreviewItem(
  candidate: MediaCandidate,
  title: string,
  kind: MediaKind,
  ratio: string,
  prompt = "",
): PreviewItem | null {
  if (!candidate.filePath) return null;
  return {
    kind,
    src: candidate.filePath,
    ratio,
    title,
    prompt,
  };
}

function fromDerivedPreviewItem(item: DerivedAssetPreviewItem): PreviewItem {
  return {
    kind: item.kind,
    src: item.src,
    ratio: item.ratio,
    title: item.title,
    prompt: item.prompt,
  };
}

/** An asset still needs generating when it has no generated/result media yet. */
function isUngeneratedAsset(asset: Asset): boolean {
  return asset.generatedImagePath == null && asset.filePath == null;
}

/** Assets (and their derived versions) used by the selected episode. */
function EpisodeAssetsPanel({
  projectId,
  episodeId,
  episode,
}: {
  projectId: string;
  episodeId: string;
  episode?: EpisodeSummary;
}) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const data = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[]; mediaCandidates: MediaCandidate[] }>(
        `/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const invalidate = invalidateQuery(queryClient, ["episode-assets", projectId, episodeId]);
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generate = useMutation({
    mutationFn: (assetIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        // Always author a fresh prompt before dispatch (see the 2026-09-05
        // prompt authoring design note) — this button does not distinguish
        // first-time from overwrite, so both now go through the merged
        // regenerate-then-dispatch flow.
        json: { assetIds, promptMode: "regenerate" },
      }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-assets", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generatePrompt = useMutation({
    mutationFn: (input: {
      kind: "asset" | "derived_asset";
      id: string;
      hasPrompt: boolean;
    }) =>
      api(`/api/projects/${projectId}/prompts/generate`, {
        method: "POST",
        json: {
          target: { kind: input.kind, id: input.id },
          mode: promptGenerationMode(input.hasPrompt),
        },
      }),
    onSuccess: () => {
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-assets", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const runPrompt = async (kind: "asset" | "derived_asset", id: string, hasPrompt: boolean) => {
    if (!(await confirmRegenerate(hasPrompt, () => confirm(t.regenerateConfirm)))) return;
    generatePrompt.mutate({ kind, id, hasPrompt });
  };

  // Asset extraction streams its rows here (key is project-scoped, since the
  // worker dedupes assets across the project, not per episode).
  const extractStream = useGenerationStream(`assets:${projectId}`);
  const assets = data.data?.assets ?? [];
  const { selected, toggle, replaceAll, clear } = useSelection(assets.map((a) => a.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const derivedByBase = new Map<string, DerivedAsset[]>();
  for (const d of data.data?.derivedAssets ?? []) {
    derivedByBase.set(d.baseAssetId, [...(derivedByBase.get(d.baseAssetId) ?? []), d]);
  }
  const candidatesByTarget = groupMediaCandidates(data.data?.mediaCandidates ?? []);
  const taskRows = tasks.data?.tasks ?? [];

  // "Ungenerated" = an image/clip/audio asset with no result media and no active
  // image task; this is what the batch shortcut targets.
  const ungenerated = assets
    .filter((a) => isUngeneratedAsset(a) && !isAssetImageTaskActive(taskRows, a.id))
    .map((a) => a.id);
  const selectedIds = readyIds(
    assets,
    selected,
    (asset) => asset.id,
    (asset) => !isAssetImageTaskActive(taskRows, asset.id),
  );
  const selectedReady = assets.filter((a) => selectedIds.includes(a.id));

  // First-time generation runs straight through; an overwrite (any target
  // already has a result) is gated behind a confirm.
  const runGenerate = async (ids: string[], overwrites: boolean) => {
    if (ids.length === 0) return;
    if (overwrites && !(await confirm(t.regenerateConfirm))) return;
    generate.mutate(ids);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {episode && (
          <ExtractAssetsButton
            projectId={projectId}
            episode={episode}
            disabled={assets.length > 0}
            disabledHint={t.extractDisabledHint}
          />
        )}
        {assets.length > 0 && (data.data?.derivedAssets ?? []).length === 0 && (
          <CreativeDocumentGenerateButton
            projectId={projectId}
            target="derived_assets"
            episodeId={episodeId}
            label={t.analyzeDerivedAssets}
          />
        )}
        {assets.length > 0 && (
          <>
            <button
              type="button"
              className="btn-ghost text-xs"
              disabled={ungenerated.length === 0}
              onClick={() => replaceAll(ungenerated)}
            >
              {t.selectAllUngenerated}
              {ungenerated.length > 0 ? ` (${ungenerated.length})` : ""}
            </button>
            <button
              type="button"
              className="btn-ghost text-xs"
              disabled={selected.size === 0}
              onClick={clear}
            >
              {t.clearSelection}
            </button>
            <span className="text-xs text-fg-subtle">
              {selected.size} {t.selectedCount}
            </span>
            <button
              type="button"
              className="btn text-xs"
              disabled={selectedIds.length === 0 || generate.isPending}
              onClick={() =>
                runGenerate(
                  selectedIds,
                  selectedReady.some((a) => !isUngeneratedAsset(a)),
                )
              }
            >
              {generate.isPending && <Loader2 size={12} className="animate-spin" />}
              {t.generateSelected}
              {selectedIds.length > 0 ? ` (${selectedIds.length})` : ""}
            </button>
          </>
        )}
      </div>

      {operationMessage && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      {/* T-E06-F03-036: which references the last request actually sent, which
          subjects each carrier covers, the gate state and the stale reasons for
          the assets currently on screen. */}
      <VisualContinuityPanel
        projectId={projectId}
        kind="asset"
        targetIds={assets.map((asset) => asset.id)}
      />
      {(data.data?.derivedAssets ?? []).length > 0 && (
        <VisualContinuityPanel
          projectId={projectId}
          kind="derived_asset"
          targetIds={(data.data?.derivedAssets ?? []).map((derived) => derived.id)}
        />
      )}

      {isStreaming(extractStream) && (
        <div className="panel result-surface p-3">
          <StreamingItemList
            items={extractStream?.items ?? []}
            renderItem={(item) => {
              const row = item as { type?: string; name?: string; description?: string };
              return (
                <div>
                  {row.type && <span className="text-fg-subtle">[{row.type}] </span>}
                  <span className="text-fg">{row.name}</span>
                  {row.description && <span className="text-fg-subtle"> — {row.description}</span>}
                </div>
              );
            }}
          />
        </div>
      )}

      {assets.length === 0 && !isStreaming(extractStream) ? (
        <p className="text-sm text-fg-subtle">{t.empty}</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2 2xl:grid-cols-3">
          {assets.map((asset) => {
            const media = assetMedia(asset);
            const active =
              isActiveGenerationState(asset.generationState) ||
              isAssetImageTaskActive(taskRows, asset.id);
            const assetRatio = assetPreviewRatio(asset, ratio);
            return (
              <div
                key={asset.id}
                data-focus-id={asset.id}
                className="panel result-surface result-structured flex min-w-0 items-stretch gap-3 p-3"
              >
                {media.kind !== "audio" && (
                  <AdaptiveMediaRail
                    projectId={projectId}
                    src={media.src}
                    kind={media.kind}
                    ratio={assetRatio}
                    state={asset.generationState}
                    alt={asset.name}
                    onClick={
                      media.src
                        ? () => {
                            const item = assetPreviewItem(asset, ratio);
                            if (item) setPreview(item);
                          }
                        : undefined
                    }
                  />
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  <AssetCardProcessing
                    projectId={projectId}
                    asset={asset}
                    active={active}
                    headerLeading={
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          className="h-4 w-4 shrink-0 accent-accent"
                          checked={selected.has(asset.id)}
                          onChange={() => toggle(asset.id)}
                          aria-label={asset.name}
                        />
                        <h3 className="truncate font-medium text-fg-heading">{asset.name}</h3>
                      </div>
                    }
                    headerMeta={
                      <>
                        <span className="chip bg-chip text-fg-muted">{asset.type}</span>
                        <StateChip state={asset.generationState} />
                      </>
                    }
                  />
                  {media.kind === "audio" && (
                    <MediaPreview
                      projectId={projectId}
                      src={asset.filePath}
                      kind="audio"
                      ratio={assetRatio}
                      state={asset.generationState}
                    />
                  )}
                  {media.kind === "image" &&
                    (candidatesByTarget.get(`asset:${asset.id}:image`) ?? []).length > 0 && (
                      <MediaCandidateStrip
                        projectId={projectId}
                        candidates={candidatesByTarget.get(`asset:${asset.id}:image`) ?? []}
                        kind="image"
                        ratio={assetRatio}
                        onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
                        onPreview={(candidate) => {
                          const item = candidatePreviewItem(
                            candidate,
                            asset.name,
                            "image",
                            assetRatio,
                            asset.prompt,
                          );
                          if (item) setPreview(item);
                        }}
                      />
                    )}
                  <AssetDerivedRows
                    projectId={projectId}
                    derived={derivedByBase.get(asset.id) ?? []}
                    candidatesById={candidatesByTarget}
                    ratio={assetRatio}
                    onSelectCandidate={(candidateId) => selectCandidate.mutate(candidateId)}
                    onOpenPreview={(item) => setPreview(fromDerivedPreviewItem(item))}
                    renderActions={(derived) => (
                      <>
                        <button
                          type="button"
                          className="btn-ghost w-full justify-center bg-surface px-2 py-1 text-xs"
                          disabled={
                            isObjectPromptTaskActive(taskRows, "derived_asset", derived.id) ||
                            generatePrompt.isPending
                          }
                          onClick={() =>
                            runPrompt("derived_asset", derived.id, Boolean(derived.prompt.trim()))
                          }
                        >
                          {isObjectPromptTaskActive(taskRows, "derived_asset", derived.id) ||
                          generatePrompt.isPending ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : null}
                          {promptButtonLabel(t, Boolean(derived.prompt.trim()))}
                        </button>
                        {latestObjectPromptFailure(taskRows, {
                          kind: "derived_asset",
                          id: derived.id,
                        }) && (
                          <span className="block text-xs text-status-danger-fg">
                            {latestObjectPromptFailure(taskRows, {
                              kind: "derived_asset",
                              id: derived.id,
                            })}
                          </span>
                        )}
                      </>
                    )}
                  />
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
      {dialog}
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

/**
 * The episode's storyboard shots as a structured table with inline
 * operations: batch selection, per-row image/repaint + audio generation,
 * and media-candidate pickers. One surface for both reviewing the shot
 * breakdown and producing it.
 */
function EpisodeStoryboardTable({
  projectId,
  episodeId,
  episodeNumber,
  onFocusStoryboard,
}: {
  projectId: string;
  episodeId: string;
  /** Human-readable episode number for ep#N stream-key fallback. */
  episodeNumber?: number;
  onFocusStoryboard?: (storyboardId: string) => void;
}) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-storyboard-table", projectId, episodeId],
    queryFn: () =>
      api<{
        storyboards: StoryboardRow[];
        storyboardAssets: StoryboardAssetLink[];
        mediaCandidates: MediaCandidate[];
      }>(`/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`),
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
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const { confirm, dialog } = useConfirm();
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const invalidate = invalidateQuery(queryClient, [
    "episode-storyboard-table",
    projectId,
    episodeId,
  ]);
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generateImages = useMutation({
    mutationFn: (storyboardIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/storyboards/generate`, {
        method: "POST",
        // Always author a fresh prompt before dispatch (see the 2026-09-05
        // prompt authoring design note) — same reasoning as the asset
        // panel's `generate` mutation above.
        json: { storyboardIds, promptMode: "regenerate" },
      }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-storyboard-table", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generateAudio = useMutation({
    mutationFn: (storyboardIds: string[]) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/storyboards/tts`, {
        method: "POST",
        json: { storyboardIds },
      }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-storyboard-table", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generatePrompt = useMutation({
    mutationFn: (row: StoryboardRow) =>
      api(`/api/projects/${projectId}/prompts/generate`, {
        method: "POST",
        json: {
          target: { kind: "storyboard", id: row.id },
          mode: promptGenerationMode(!!row.visualPrompt.trim()),
        },
      }),
    onSuccess: () => {
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-storyboard-table", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const runPrompt = async (row: StoryboardRow) => {
    if (!(await confirmRegenerate(!!row.visualPrompt.trim(), () => confirm(t.regenerateConfirm))))
      return;
    generatePrompt.mutate(row);
  };

  // D-025: which row's deterministic-basis preview is expanded, if any. Only
  // one at a time — fetched lazily so browsing the table never fires N basis
  // requests.
  const [previewStoryboardId, setPreviewStoryboardId] = useState<string | null>(null);
  const basisPreviewQ = useQuery({
    queryKey: ["prompt-basis-preview", projectId, "storyboard", previewStoryboardId],
    queryFn: () =>
      api<{ manifest: PromptDependencyManifest }>(
        `/api/projects/${projectId}/prompts/preview?kind=storyboard&id=${previewStoryboardId}`,
      ),
    enabled: !!previewStoryboardId,
  });
  const requirementLabels = {
    required: t.promptBasisPreviewRequirementRequired,
    conditional: t.promptBasisPreviewRequirementConditional,
    optional: t.promptBasisPreviewRequirementOptional,
    forbidden: t.promptBasisPreviewRequirementForbidden,
  };

  const rows = data.data?.storyboards ?? [];
  const { selected, toggle, replaceAll, clear } = useSelection(rows.map((r) => r.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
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
  const storyboardStream = useGenerationStream(`storyboard:${episodeId}`);
  // Fallback: if the bridge minted the key with ep#N before resolving the real
  // id, also subscribe to that key so live rows are visible immediately.
  const storyboardStreamByNum = useGenerationStream(
    episodeNumber != null ? `storyboard:ep#${episodeNumber}` : null,
  );
  const activeStoryboardStream =
    isStreaming(storyboardStream) || storyboardStream ? storyboardStream : storyboardStreamByNum;
  const storyboardStreamPreview = isStreaming(activeStoryboardStream) ? (
    <div className="panel result-surface p-3">
      <StreamingItemList
        items={activeStoryboardStream?.items ?? []}
        renderItem={(item, index) => {
          const preview = formatStoryboardStreamItem(item, index);
          return (
            <div className="flex gap-2">
              <span className="shrink-0 text-fg-subtle">{preview.title}</span>
              <span className="min-w-0 text-fg">{preview.body}</span>
            </div>
          );
        }}
      />
    </div>
  ) : null;

  const byId = new Map(rows.map((r) => [r.id, r]));
  // Image and audio are two independent jobs, so each gets its own
  // "ungenerated" set. Image = no frame yet; audio = has a dialogue line but no
  // clip yet. Active rows are excluded so the shortcut never re-queues a run.
  const imageUngenerated = rows
    .filter((r) => !r.imagePath && !isStoryboardImageTaskActive(taskRows, r.id))
    .map((r) => r.id);
  const audioUngenerated = rows
    .filter((r) => r.subtitle?.trim() && !r.audioPath && !isTtsTaskActive(taskRows, r.id))
    .map((r) => r.id);
  const selectedRows = rows.filter((r) => selected.has(r.id));
  const selectedImageIds = selectedRows
    .filter((r) => !isStoryboardImageTaskActive(taskRows, r.id))
    .map((r) => r.id);
  const selectedAudioIds = selectedRows
    .filter((r) => r.subtitle?.trim() && !isTtsTaskActive(taskRows, r.id))
    .map((r) => r.id);
  const allSelected = rows.length > 0 && selected.size === rows.length;

  // First-time generation runs straight through; an overwrite (any selected row
  // already has that media) is gated behind a confirm.
  const runImages = async (ids: string[]) => {
    if (ids.length === 0) return false;
    const overwrites = ids.some((id) => byId.get(id)?.imagePath);
    if (overwrites && !(await confirm(t.regenerateConfirm))) return false;
    generateImages.mutate(ids);
    return true;
  };
  const runAudio = async (ids: string[]) => {
    if (ids.length === 0) return false;
    const overwrites = ids.some((id) => byId.get(id)?.audioPath);
    if (overwrites && !(await confirm(t.regenerateConfirm))) return false;
    generateAudio.mutate(ids);
    return true;
  };

  const columnCount = 11;
  const columns = (
    <colgroup>
      <col className="w-9" />
      <col className="w-[5.25rem]" />
      <col className="w-[4.25rem]" />
      <col className="w-14" />
      <col className="w-[4.5rem]" />
      <col className="w-[5.25rem]" />
      <col />
      <col className="w-[11.875rem]" />
      <col className="w-[8.125rem]" />
      <col className="w-24" />
      <col className="w-[17.875rem]" />
    </colgroup>
  );
  const header = (
    <thead className="sticky top-0 z-10 bg-panel text-fg-muted">
      <tr className="border-b border-line">
        <th className="px-2 py-2">
          <input
            type="checkbox"
            className="h-4 w-4 accent-accent"
            checked={allSelected}
            onChange={() => (allSelected ? clear() : replaceAll(rows.map((r) => r.id)))}
            aria-label={t.selectAllRows}
          />
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.storyboardPanel}
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.storyboardScene}
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.duration}
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.shotSize}
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.cameraMovement}
        </th>
        <th className="px-2 py-2 font-medium">{t.visualPrompt}</th>
        <th className="px-2 py-2 font-medium">{t.dialogue}</th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.assets}
        </th>
        <th className="truncate overflow-hidden whitespace-nowrap px-2 py-2 font-medium">
          {t.status}
        </th>
        <th className="px-2 py-2 font-medium" />
      </tr>
    </thead>
  );

  if (data.isLoading) {
    return (
      <div className="min-h-0 flex-1 overflow-hidden border border-line bg-panel">
        <div className="h-full overflow-auto">
          <table className="compact-table w-full min-w-[1380px] table-fixed border-collapse text-left text-xs">
            {columns}
            {header}
            <tbody>
              <tr>
                <td colSpan={columnCount} className="p-0">
                  <LoadingPanel label={t.loading} className="min-h-40 border-0" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="space-y-3">
        {storyboardStreamPreview}
        {!storyboardStreamPreview && (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-fg-subtle">{t.empty}</p>
            <CreativeDocumentGenerateButton
              projectId={projectId}
              episodeId={episodeId}
              target="storyboard_table"
            />
          </div>
        )}
        {dialog}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {storyboardStreamPreview}
      {operationMessage && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {operationMessage}
        </div>
      )}
      <StoryboardBatchToolbar
        key={`${selectedImageIds.join(",")}|${selectedAudioIds.join(",")}`}
        selectedCount={selected.size}
        imageActionCount={selectedImageIds.length}
        audioActionCount={selectedAudioIds.length}
        imageUngeneratedCount={imageUngenerated.length}
        audioUngeneratedCount={audioUngenerated.length}
        imageBusy={generateImages.isPending}
        audioBusy={generateAudio.isPending}
        onSelectImageUngenerated={() => replaceAll(imageUngenerated)}
        onSelectAudioUngenerated={() => replaceAll(audioUngenerated)}
        onClear={clear}
        onGenerateImages={(batchSize) => runImages(selectedImageIds.slice(0, batchSize))}
        onGenerateAudio={(batchSize) => runAudio(selectedAudioIds.slice(0, batchSize))}
      />
      {/* T-E06-F03-036: per-row reference coverage, gate state and stale reasons
          for the shots currently on screen. */}
      <VisualContinuityPanel
        projectId={projectId}
        kind="storyboard"
        targetIds={rows.map((row) => row.id)}
      />
      <div className="min-h-0 flex-1 overflow-hidden border border-line bg-panel">
        <div className="h-full overflow-auto">
          <table className="compact-table w-full min-w-[1380px] table-fixed border-collapse text-left text-xs">
            {columns}
            {header}
            <tbody className="divide-y divide-edge">
              {rows.map((row) => {
                const links = linksByStoryboard.get(row.id) ?? [];
                const imageCandidates = candidatesByTarget.get(`storyboard:${row.id}:image`) ?? [];
                const audioCandidates = candidatesByTarget.get(`storyboard:${row.id}:audio`) ?? [];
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
                const promptState = taskButtonState({
                  label: promptButtonLabel(t, Boolean(row.visualPrompt.trim())),
                  activeLabel: t.generating,
                  active: isObjectPromptTaskActive(taskRows, "storyboard", row.id),
                  submitting: generatePrompt.isPending,
                });
                const hasStrip =
                  imageCandidates.length > 0 ||
                  audioCandidates.length > 0 ||
                  Boolean(row.audioPath);
                return (
                  <Fragment key={row.id}>
                    <tr className="align-top text-fg" data-focus-id={row.id}>
                      <td className="px-2 py-2">
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 accent-accent"
                          checked={selected.has(row.id)}
                          onChange={() => toggle(row.id)}
                          aria-label={`${row.sceneNo}-${row.order + 1}`}
                        />
                      </td>
                      <td className="px-2 py-2">
                        {/* §7.3 F1 comparison cell: 72px 1:1 viewport, `contain` + letterbox
                            (MediaPreview's own default fit), 8px inner radius.
                            The dense storyboard table shares one square viewport
                            so thumbnails of different ratios align edge-to-edge. */}
                        <MediaPreview
                          projectId={projectId}
                          src={row.imagePath}
                          kind="image"
                          ratio={ratio}
                          viewport="square"
                          frame="compact"
                          state={row.generationState}
                          className="w-[4.5rem]"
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
                      <td className="px-2 py-2">
                        <button
                          type="button"
                          className="chip bg-chip text-fg hover:bg-hover-panel"
                          onClick={() => onFocusStoryboard?.(row.id)}
                        >
                          {row.sceneNo}-{row.order + 1}
                        </button>
                      </td>
                      <td className="px-2 py-2 text-fg-muted tabular-nums">{row.durationSec}s</td>
                      <td className="px-2 py-2 text-fg-muted">
                        {shotSizeLabel(row.videoDesc?.shotSize, t)}
                      </td>
                      <td className="px-2 py-2 text-fg-muted">
                        {cameraMovementLabel(row.videoDesc?.cameraMovement, t)}
                      </td>
                      <td className="px-2 py-2 leading-5">
                        <AssetMentionText
                          text={row.visualPrompt || row.videoDesc?.characterAction || t.empty}
                          catalog={assetCatalog}
                        />
                      </td>
                      <td className="px-2 py-2 leading-5 text-fg-muted">
                        {row.subtitle || t.empty}
                      </td>
                      <td className="px-2 py-2">
                        <AssetRefChips links={links} catalog={assetCatalog} />
                      </td>
                      <td className="px-2 py-2">
                        <StateChip state={row.generationState} />
                        {latestObjectPromptFailure(taskRows, {
                          kind: "storyboard",
                          id: row.id,
                        }) && (
                          <p className="mt-1 text-11 text-status-danger-fg">
                            {latestObjectPromptFailure(taskRows, {
                              kind: "storyboard",
                              id: row.id,
                            })}
                          </p>
                        )}
                      </td>
                      <td className="px-2 py-2">
                        <div className="space-y-2">
                          <div className="flex flex-nowrap items-center gap-1.5 whitespace-nowrap">
                            <button
                              type="button"
                              className="btn-ghost shrink-0 whitespace-nowrap bg-surface px-2 py-1 text-xs"
                              disabled={promptState.disabled}
                              onClick={() => runPrompt(row)}
                            >
                              {promptState.busy && <Loader2 size={12} className="animate-spin" />}
                              {promptState.label}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost shrink-0 whitespace-nowrap bg-surface px-2 py-1 text-xs"
                              onClick={() =>
                                setPreviewStoryboardId(
                                  previewStoryboardId === row.id ? null : row.id,
                                )
                              }
                            >
                              {t.promptBasisPreviewButton}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost shrink-0 whitespace-nowrap bg-surface px-2 py-1 text-xs"
                              disabled={imageState.disabled}
                              onClick={() => runImages([row.id])}
                            >
                              {imageState.busy && <Loader2 size={12} className="animate-spin" />}
                              {imageState.label}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost shrink-0 whitespace-nowrap bg-surface px-2 py-1 text-xs"
                              disabled={audioState.disabled}
                              title={row.subtitle?.trim() ? undefined : t.empty}
                              onClick={() => runAudio([row.id])}
                            >
                              {audioState.busy && <Loader2 size={12} className="animate-spin" />}
                              {audioState.label}
                            </button>
                          </div>
                          <ReviewAnnotations
                            projectId={projectId}
                            targetKind="storyboard"
                            targetId={row.id}
                            labels={reviewAnnotationLabels(t)}
                          />
                        </div>
                      </td>
                    </tr>
                    {hasStrip && (
                      <tr className="bg-hover text-fg">
                        <td />
                        <td colSpan={columnCount - 1} className="min-w-0 px-3 pb-3">
                          <div className="space-y-2">
                            {imageCandidates.length > 0 && (
                              <MediaCandidateStrip
                                projectId={projectId}
                                candidates={imageCandidates}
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
                            {(audioCandidates.length > 0 || row.audioPath) && (
                              <MediaCandidateStrip
                                projectId={projectId}
                                candidates={audioCandidates}
                                kind="audio"
                                ratio={ratio}
                                onSelect={(candidateId) => selectCandidate.mutate(candidateId)}
                              />
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                    {previewStoryboardId === row.id && (
                      <tr className="bg-hover text-fg">
                        <td />
                        <td colSpan={columnCount - 1} className="px-3 pb-3">
                          {basisPreviewQ.isLoading ? (
                            <p className="text-xs text-fg-subtle">{t.loading}</p>
                          ) : basisPreviewQ.data ? (
                            <PromptBasisPreviewPanel
                              manifest={basisPreviewQ.data.manifest}
                              labels={{
                                title: t.promptBasisPreviewTitle,
                                close: t.promptBasisPreviewClose,
                                empty: t.promptBasisPreviewEmpty,
                                rawToggle: t.promptBasisPreviewRawToggle,
                                requirement: requirementLabels,
                              }}
                              onClose={() => setPreviewStoryboardId(null)}
                            />
                          ) : (
                            <p className="text-xs text-status-danger-fg">
                              {t.promptBasisPreviewLoadFailed}
                            </p>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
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
      {dialog}
    </div>
  );
}

/* ── episode video tracks ───────────────────────────────────────────────── */

interface Track {
  id: string;
  order: number;
  prompt: string;
  durationSec: number;
  model: string | null;
  state: string;
  selectedCandidateId: string | null;
  failureReason: string | null;
  storyboardImagePath: string | null;
  /** When the source storyboard was last updated (for stale-video detection). */
  storyboardUpdatedAt: number | null;
  storyboardId: string | null;
  storyboardVideoDesc?: {
    cameraMovement?: CameraPreset;
    cameraIntensity?: "low" | "medium" | "high";
    motionRegions?: import("@markartland/shared").MotionRegion[];
  };
  storyboardBlocking?: import("@markartland/shared").StoryboardBlocking;
  lastFrameImagePath?: string | null;
}

interface Candidate {
  id: string;
  trackId: string;
  filePath: string | null;
  state: string;
  createdAt?: number;
  sourceCandidateId?: string | null;
}

interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
  order: number;
}

interface TrackReference {
  videoTrackId: string;
  sourceKind: string;
  sourceId: string;
  role: string;
  order: number;
  holdSec?: number | null;
  segmentNote?: string | null;
}

/** The selected episode's video tracks, candidates, and selections. */
function EpisodeTracksPanel({ projectId, episodeId }: { projectId: string; episodeId: string }) {
  const { t } = useI18n();
  const ratio = useProjectRatio(projectId);
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-tracks", projectId, episodeId],
    queryFn: () =>
      api<{
        tracks: Track[];
        candidates: Candidate[];
        trackStoryboards: TrackStoryboardLink[];
        trackReferences: TrackReference[];
      }>(`/api/projects/${projectId}/tracks?scriptEpisodeId=${episodeId}`),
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
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const { confirm, dialog } = useConfirm();
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const invalidate = invalidateQuery(queryClient, ["episode-tracks", projectId, episodeId]);

  // E06: declared capabilities (negative prompt / translation / reference
  // strength) + the video model list for the enhance-on generation bar. `id` is
  // only used for kind validation on the route; a stable placeholder is fine.
  const capabilitiesQ = useQuery({
    queryKey: ["generation-capabilities", projectId, "video_track"],
    queryFn: () =>
      api<
        GenerationCapabilities & {
          videoModels: GenerationBarModelOption[];
        }
      >(`/api/projects/${projectId}/generation-capabilities?kind=video_track&id=episode`),
    staleTime: 60_000,
  });
  const [enhancedTrackId, setEnhancedTrackId] = useState<string | null>(null);
  const commitPrompt = useMutation({
    mutationFn: (input: { trackId: string; text: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}`, {
        method: "PATCH",
        json: { prompt: input.text },
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const generatePrompt = useMutation({
    mutationFn: (trackIds: string[]) =>
      trackIds.length === 1
        ? api<TaskSubmissionResponse>(`/api/projects/${projectId}/prompts/generate`, {
            method: "POST",
            json: {
              target: { kind: "video_track", id: trackIds[0] },
              mode: promptGenerationMode(!!trackById.get(trackIds[0] ?? "")?.prompt.trim()),
            },
          })
        : api<TaskSubmissionResponse>(`/api/projects/${projectId}/tracks/prompt`, {
            method: "POST",
            json: { trackIds },
          }),
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-tracks", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const generate = useMutation({
    mutationFn: ({ trackIds, confirmed }: { trackIds: string[]; confirmed: boolean }) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/tracks/generate`, {
        method: "POST",
        json: { trackIds, confirmed },
      }),
    onSuccess: async (response, request) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures
          ? summary.failures.map((failure) => failureMessage(failure, t)).join("\n")
          : null,
      );
      invalidateEpisodeTrackGeneration(queryClient, projectId, episodeId);
      await retryContinuityConfirmationFailures(
        response,
        request,
        confirm,
        t.errContinuityRequiresConfirmation,
        (retryRequest) => generate.mutate(retryRequest),
      );
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const select = useMutation({
    mutationFn: (input: { trackId: string; candidateId: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}`, {
        method: "PATCH",
        json: { selectedCandidateId: input.candidateId },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
      queryClient.invalidateQueries({ queryKey: ["continuity-audit", projectId, episodeId] });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const trackQueryKey = ["episode-tracks", projectId, episodeId] as const;
  // D-010: blocking edits reuse this file's existing optimistic-mutation idiom
  // (react-query onMutate/onError), the same pattern every other storyboard/track
  // edit below already uses — not the separate, still-unadopted-anywhere
  // useOptimisticAction hook, to avoid mixing two competing async abstractions.
  const editStoryboard = useMutation({
    mutationFn: (input: {
      storyboardId: string;
      cameraMovement?: CameraPreset;
      cameraIntensity?: "low" | "medium" | "high";
      motionRegions?: import("@markartland/shared").MotionRegion[];
      blocking?: import("@markartland/shared").StoryboardBlocking;
    }) =>
      api(`/api/projects/${projectId}/storyboards/${input.storyboardId}`, {
        method: "PATCH",
        json: input,
      }),
    onMutate: async (input) => {
      if (input.blocking === undefined) return undefined;
      await queryClient.cancelQueries({ queryKey: trackQueryKey });
      const previous = queryClient.getQueryData<typeof data.data>(trackQueryKey);
      if (previous) {
        queryClient.setQueryData(trackQueryKey, {
          ...previous,
          tracks: previous.tracks.map((track) =>
            track.storyboardId === input.storyboardId
              ? { ...track, storyboardBlocking: input.blocking }
              : track,
          ),
        });
      }
      return { previous };
    },
    onSuccess: () => invalidate(),
    onError: (error, _input, context) => {
      if (context?.previous) queryClient.setQueryData(trackQueryKey, context.previous);
      setOperationMessage(taskSubmissionErrorMessage(error, t));
    },
  });
  const backfill = useMutation({
    mutationFn: (input: { trackId: string; sourceCandidateId: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}/candidates/backfill`, {
        method: "POST",
        json: { sourceCandidateId: input.sourceCandidateId },
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const replaceKeyframes = useMutation({
    mutationFn: (input: { trackId: string; keyframes: KeyframeValue[] }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}/keyframes`, {
        method: "PUT",
        json: { keyframes: input.keyframes },
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const lipsync = useMutation({
    mutationFn: (input: {
      trackId: string;
      audioAssetId: string;
      expectedSelectedCandidateId: string | null;
    }) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/tracks/${input.trackId}/lipsync`, {
        method: "POST",
        json: input,
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const tracks = useMemo(() => data.data?.tracks ?? [], [data.data?.tracks]);
  const assetCatalog = buildAssetMentionCatalog(
    assetsQ.data?.assets ?? [],
    assetsQ.data?.derivedAssets ?? [],
  );
  const { selected, toggle, replaceAll, clear } = useSelection(tracks.map((tr) => tr.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  // Per-track lipsync audio pick. Lives here (not inside LipsyncEntry) so a
  // selection survives the advanced-config section collapsing and reopening.
  const [lipsyncAudioByTrack, setLipsyncAudioByTrack] = useState<Record<string, string>>({});
  const [keyframeDrafts, setKeyframeDrafts] = useState<Record<string, KeyframeValue[]>>({});
  const candidatesByTrack = new Map<string, Candidate[]>();
  for (const c of data.data?.candidates ?? []) {
    candidatesByTrack.set(c.trackId, [...(candidatesByTrack.get(c.trackId) ?? []), c]);
  }
  const memberCount = new Map<string, number>();
  for (const link of data.data?.trackStoryboards ?? []) {
    memberCount.set(link.videoTrackId, (memberCount.get(link.videoTrackId) ?? 0) + 1);
  }
  const storyboardIdsByTrack = new Map<string, string[]>();
  for (const link of data.data?.trackStoryboards ?? []) {
    storyboardIdsByTrack.set(link.videoTrackId, [
      ...(storyboardIdsByTrack.get(link.videoTrackId) ?? []),
      link.storyboardId,
    ]);
  }
  const refsByTrack = new Map<string, TrackReference[]>();
  for (const ref of data.data?.trackReferences ?? []) {
    refsByTrack.set(ref.videoTrackId, [...(refsByTrack.get(ref.videoTrackId) ?? []), ref]);
  }

  const taskRows = tasks.data?.tasks ?? [];
  const trackBusy = (tr: Track) =>
    isActiveGenerationState(tr.state) ||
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
  const trackById = useMemo(() => new Map(tracks.map((tr) => [tr.id, tr])), [tracks]);
  // D-012: with a selection, the batch download is that selection; without
  // one it is the whole episode. Either way only tracks that really have a
  // finished take are counted, so the button's number is what lands on disk.
  const downloadScopeTracks =
    selectedIds.length > 0 ? tracks.filter((tr) => selected.has(tr.id)) : tracks;
  const downloadIds = downloadableTrackIds(downloadScopeTracks, data.data?.candidates ?? []);
  const runDownload = () => {
    if (downloadIds.length === 0 || !episodeId) return;
    const query = new URLSearchParams({ scriptEpisodeId: episodeId });
    if (selectedIds.length > 0) query.set("trackIds", downloadIds.join(","));
    const anchor = document.createElement("a");
    anchor.href = `/api/projects/${projectId}/tracks/archive?${query.toString()}`;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  };
  const runPrompt = async (ids: string[]) => {
    if (ids.length === 0) return;
    const hasExisting = ids.some((id) => trackById.get(id)?.prompt.trim());
    if (!(await confirmRegenerate(hasExisting, () => confirm(t.regenerateConfirm)))) return;
    generatePrompt.mutate(ids);
  };

  // First-time video generation runs straight through; regenerating over an
  // already-chosen take is gated behind a confirm.
  const runVideos = async (ids: string[]) => {
    if (ids.length === 0) return;
    const overwrites = ids.some((id) => trackById.get(id)?.selectedCandidateId);
    if (overwrites && !(await confirm(t.regenerateConfirm))) return;
    generate.mutate({ trackIds: ids, confirmed: false });
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-fg-heading">{t.videoTracks}</h2>
      </div>
      {tracks.length > 0 && (
        <VideoTrackBatchToolbar
          count={selectedIds.length}
          promptActionCount={selectedPromptIds.length}
          videoActionCount={selectedVideoIds.length}
          promptUngeneratedCount={promptUngenerated.length}
          videoUngeneratedCount={videoUngenerated.length}
          downloadCount={downloadIds.length}
          downloadScopeIsSelection={selectedIds.length > 0}
          promptBusy={generatePrompt.isPending}
          videoBusy={generate.isPending}
          onSelectPromptUngenerated={() => replaceAll(promptUngenerated)}
          onSelectVideoUngenerated={() => replaceAll(videoUngenerated)}
          onClear={clear}
          onGeneratePrompts={() => runPrompt(selectedPromptIds)}
          onGenerateVideos={() => runVideos(selectedVideoIds)}
          onDownloadVideos={runDownload}
        />
      )}
      {operationMessage && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-sm text-status-danger-fg">
          {operationMessage}
        </div>
      )}
      {/* T-E06-F03-036: per-track required subjects, actual carriers (reference
          or validated keyframe), reductions, gate state and stale reasons. */}
      <VisualContinuityPanel
        projectId={projectId}
        kind="video_track"
        targetIds={tracks.map((track) => track.id)}
      />
      {data.isLoading && <LoadingPanel label={t.loading} />}
      {!data.isLoading && tracks.length === 0 && (
        <p className="text-sm text-fg-subtle">{t.tracksAppearFromStoryboards}</p>
      )}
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
          // D-004/D-005: the slot reports the state of whatever it is actually
          // showing, and a failed track with no take shows no picture at all.
          const previewMedia = trackPreviewMedia({
            trackState: track.state,
            storyboardImagePath: track.storyboardImagePath,
            result: resultVideo ?? null,
          });
          const promptActive =
            isActiveGenerationState(track.state) || isVideoPromptTaskActive(taskRows, track.id);
          const videoActive =
            isActiveGenerationState(track.state) || isVideoTaskActive(taskRows, track.id);
          const promptState = taskButtonState({
            label: promptButtonLabel(t, Boolean(track.prompt.trim())),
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
          // The chosen take is stale when the source storyboard image was
          // repainted after the take was produced — regenerate to refresh.
          const videoStale =
            !!resultVideo &&
            track.storyboardUpdatedAt != null &&
            resultVideo.createdAt != null &&
            track.storyboardUpdatedAt > resultVideo.createdAt;
          const persistedKeyframes = (refsByTrack.get(track.id) ?? [])
            .filter((ref) => ref.role === "keyframe")
            .map((ref) => ({
              sourceKind: ref.sourceKind as KeyframeValue["sourceKind"],
              sourceId: ref.sourceId,
              holdSec: ref.holdSec ?? 1,
              segmentNote: ref.segmentNote ?? "",
            }));
          const keyframeDraft = keyframeDrafts[track.id] ?? persistedKeyframes;
          return (
            <div
              key={track.id}
              data-focus-id={track.id}
              className="panel result-surface result-structured flex gap-3 p-3"
            >
              <input
                type="checkbox"
                className="mt-1 h-4 w-4 shrink-0 accent-accent"
                checked={selected.has(track.id)}
                onChange={() => toggle(track.id)}
                aria-label={`#${track.order + 1}`}
              />
              <MediaPreview
                projectId={projectId}
                src={previewMedia.src}
                kind={previewMedia.kind}
                ratio={ratio}
                state={previewMedia.state}
                className="w-24 shrink-0"
                onClick={
                  previewMedia.src
                    ? () =>
                        setPreview({
                          kind: previewMedia.kind,
                          src: previewMedia.src as string,
                          title: `#${track.order + 1}`,
                          prompt: track.prompt,
                        })
                    : undefined
                }
              />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="chip bg-chip text-fg-muted tabular-nums">
                    #{track.order + 1}
                  </span>
                  <TrackSourceChips
                    storyboardIds={storyboardIdsByTrack.get(track.id) ?? []}
                    memberCount={memberCount.get(track.id) ?? 0}
                    model={track.model}
                    durationSec={track.durationSec}
                    t={t}
                  />
                  <span className="ml-auto">
                    <StateChip state={track.state} />
                  </span>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={promptState.disabled}
                    onClick={() => runPrompt([track.id])}
                  >
                    {promptState.busy && <Loader2 size={12} className="animate-spin" />}
                    {promptState.label}
                  </button>
                  {track.prompt && (
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() =>
                        setEnhancedTrackId(enhancedTrackId === track.id ? null : track.id)
                      }
                    >
                      {t.genBarEnhanceLabel}
                    </button>
                  )}
                  {videoStale && (
                    <span className="text-xs text-status-warning-fg" title={t.sourceImageUpdated}>
                      {t.sourceImageUpdated}
                    </span>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={videoState.disabled}
                    onClick={() => runVideos([track.id])}
                  >
                    {videoState.busy && <Loader2 size={12} className="animate-spin" />}
                    {videoState.label}
                  </button>
                </div>
                {track.prompt && (
                  <p
                    className="max-h-24 overflow-auto whitespace-pre-wrap rounded-lg border border-line/70 bg-surface/60 px-2 py-1.5 font-mono text-11 leading-5 text-fg-muted"
                    title={track.prompt}
                  >
                    <span className="font-sans font-medium text-fg">{t.assetPromptLabel}</span>
                    <AssetMentionText text={track.prompt} catalog={assetCatalog} />
                  </p>
                )}
                {enhancedTrackId === track.id && track.prompt && (
                  <PromptEnhancePanel
                    projectId={projectId}
                    target={{ kind: "video_track", id: track.id }}
                    value={track.prompt}
                    models={capabilitiesQ.data?.videoModels ?? []}
                    defaultModelRef={track.model ?? capabilitiesQ.data?.videoModels?.[0]?.ref ?? ""}
                    capabilities={capabilitiesQ.data ?? null}
                    commitPrompt={async (text) => {
                      await commitPrompt.mutateAsync({ trackId: track.id, text });
                    }}
                    invalidateKeys={[["episode-tracks", projectId, episodeId]]}
                  />
                )}
                <TrackReferenceMentionChips
                  refs={refsByTrack.get(track.id) ?? []}
                  catalog={assetCatalog}
                  t={t}
                />
                <CollapsibleConfigSection
                  label={t.trackAdvancedConfig}
                  configuredCount={trackAdvancedConfiguredCount({
                    cameraMovement: track.storyboardVideoDesc?.cameraMovement,
                    motionRegions: track.storyboardVideoDesc?.motionRegions,
                    keyframes: persistedKeyframes,
                    lipsyncAudio: lipsyncAudioByTrack[track.id] ?? null,
                    blocking: track.storyboardBlocking,
                  })}
                >
                  <CameraPresetControl
                    movement={track.storyboardVideoDesc?.cameraMovement ?? "static"}
                    intensity={track.storyboardVideoDesc?.cameraIntensity ?? "medium"}
                    onChange={(value) =>
                      track.storyboardId &&
                      editStoryboard.mutate({
                        storyboardId: track.storyboardId,
                        cameraMovement: value.movement,
                        cameraIntensity: value.intensity,
                      })
                    }
                  />
                  <MotionRegionBrush
                    regions={track.storyboardVideoDesc?.motionRegions ?? []}
                    onChange={(motionRegions) =>
                      track.storyboardId &&
                      editStoryboard.mutate({ storyboardId: track.storyboardId, motionRegions })
                    }
                  />
                  <KeyframeEditor
                    keyframes={keyframeDraft}
                    onChange={(keyframes) =>
                      setKeyframeDrafts((current) => ({ ...current, [track.id]: keyframes }))
                    }
                    onSave={() =>
                      replaceKeyframes.mutate({ trackId: track.id, keyframes: keyframeDraft })
                    }
                    modelSupportsMultiKeyframe={true}
                  />
                  <CandidateBackfillPicker
                    candidates={data.data?.candidates ?? []}
                    currentTrackId={track.id}
                    onPick={(sourceCandidateId) =>
                      backfill.mutate({ trackId: track.id, sourceCandidateId })
                    }
                  />
                  <LipsyncEntry
                    characterAssetTypes={(assetsQ.data?.assets ?? []).map((asset) => asset.type)}
                    availableLipsyncModels={track.model ? [track.model] : []}
                    audioAssets={(assetsQ.data?.assets ?? [])
                      .filter((asset) => asset.type === "audio")
                      .map((asset) => ({ id: asset.id, name: asset.name }))}
                    audioAssetId={lipsyncAudioByTrack[track.id] ?? null}
                    selectedCandidateId={track.selectedCandidateId}
                    onAudioChange={(audioAssetId) =>
                      setLipsyncAudioByTrack((current) => ({
                        ...current,
                        [track.id]: audioAssetId,
                      }))
                    }
                    onSubmit={(audioAssetId, expectedSelectedCandidateId) =>
                      lipsync.mutate({
                        trackId: track.id,
                        audioAssetId,
                        expectedSelectedCandidateId,
                      })
                    }
                    pending={lipsync.isPending}
                  />
                  <div className="space-y-2 lg:col-span-2">
                    {"version" in (track.storyboardBlocking ?? {}) &&
                      mergeCameraDirectives(
                        (
                          track.storyboardBlocking as {
                            camera: Parameters<typeof mergeCameraDirectives>[0];
                          }
                        ).camera,
                        track.storyboardVideoDesc?.cameraMovement ?? "static",
                        track.storyboardVideoDesc?.cameraIntensity ?? "medium",
                      ).conflict && (
                        <p className="text-xs text-status-warning-fg">{t.blockingCameraConflict}</p>
                      )}
                    <BlockingEditor
                      value={track.storyboardBlocking ?? {}}
                      onChange={(next) =>
                        track.storyboardId &&
                        editStoryboard.mutate({ storyboardId: track.storyboardId, blocking: next })
                      }
                    />
                  </div>
                </CollapsibleConfigSection>
                {track.failureReason && (
                  <p className="text-xs text-status-danger-fg">{track.failureReason}</p>
                )}
                {latestObjectPromptFailure(taskRows, {
                  kind: "video_track",
                  id: track.id,
                }) && (
                  <p className="text-xs text-status-danger-fg">
                    {latestObjectPromptFailure(taskRows, {
                      kind: "video_track",
                      id: track.id,
                    })}
                  </p>
                )}
                {trackCands.length > 1 && (
                  <div className="border-t border-line pt-2">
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
                <ReviewAnnotations
                  projectId={projectId}
                  targetKind="video_track"
                  targetId={track.id}
                  labels={reviewAnnotationLabels(t)}
                />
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
      {dialog}
    </div>
  );
}

/* ── shared bits ────────────────────────────────────────────────────────── */

function reviewAnnotationLabels(t: Dict) {
  return {
    title: t.reviewAnnotations,
    loading: t.reviewAnnotationsLoading,
    loadFailed: t.reviewAnnotationsLoadFailed,
    empty: t.reviewAnnotationsEmpty,
    placeholder: t.reviewAnnotationsPlaceholder,
    inputLabel: t.reviewAnnotationsInputLabel,
    add: t.reviewAnnotationsAdd,
    resolve: t.reviewAnnotationsResolve,
    reopen: t.reviewAnnotationsReopen,
    saveFailed: t.reviewAnnotationsSaveFailed,
    statusFailed: t.reviewAnnotationsStatusFailed,
  };
}

/**
 * Collapsed-by-default home for a track's directing config. The operation row
 * (prompt / generate / candidate strip) stays the card's primary surface;
 * config editors live one click away instead of permanently on screen.
 */
function CollapsibleConfigSection({
  label,
  configuredCount,
  children,
}: {
  label: string;
  configuredCount: number;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-line pt-2" data-testid="track-advanced-config">
      <button
        type="button"
        className="btn-ghost text-xs"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {label}
        {configuredCount > 0 ? ` (${configuredCount})` : ""}
      </button>
      {open && <div className="mt-2 grid gap-3 lg:grid-cols-2">{children}</div>}
    </div>
  );
}

/** How many of the advanced config editors hold a non-default value. */
function trackAdvancedConfiguredCount(input: {
  cameraMovement?: CameraPreset;
  motionRegions?: unknown[];
  keyframes: unknown[];
  lipsyncAudio: string | null;
  blocking?: object;
}): number {
  let count = 0;
  if (input.cameraMovement && input.cameraMovement !== "static") count += 1;
  if (input.motionRegions && input.motionRegions.length > 0) count += 1;
  if (input.keyframes.length > 0) count += 1;
  if (input.lipsyncAudio) count += 1;
  if (input.blocking && "version" in input.blocking) count += 1;
  return count;
}

function VideoTrackBatchToolbar({
  count,
  promptActionCount,
  videoActionCount,
  promptUngeneratedCount,
  videoUngeneratedCount,
  downloadCount,
  downloadScopeIsSelection,
  promptBusy,
  videoBusy,
  onSelectPromptUngenerated,
  onSelectVideoUngenerated,
  onClear,
  onGeneratePrompts,
  onGenerateVideos,
  onDownloadVideos,
}: {
  count: number;
  promptActionCount: number;
  videoActionCount: number;
  promptUngeneratedCount: number;
  videoUngeneratedCount: number;
  /** how many of the tracks in scope actually have a finished take to package */
  downloadCount: number;
  /** true when the scope is the current selection, false when it is the whole episode */
  downloadScopeIsSelection: boolean;
  promptBusy: boolean;
  videoBusy: boolean;
  onSelectPromptUngenerated: () => void;
  onSelectVideoUngenerated: () => void;
  onClear: () => void;
  onGeneratePrompts: () => void;
  onGenerateVideos: () => void;
  onDownloadVideos: () => void;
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
      <button
        type="button"
        data-testid="download-selected-videos"
        className="btn-ghost text-xs"
        disabled={downloadCount === 0}
        title={downloadScopeIsSelection ? t.downloadVideosSelected : t.downloadVideosAll}
        onClick={onDownloadVideos}
      >
        <Download size={12} />
        {t.downloadVideos}
        {downloadCount > 0 ? ` (${downloadCount})` : ""}
      </button>
      <span className="ml-auto text-xs text-fg-subtle tabular-nums">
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

function TrackSourceChips({
  storyboardIds,
  memberCount,
  model,
  durationSec,
  t,
}: {
  storyboardIds: string[];
  memberCount: number;
  model: string | null;
  durationSec: number;
  t: Dict;
}) {
  const sourceLabel =
    storyboardIds.length > 0
      ? storyboardIds.length === 1
        ? `${t.trackSource}: 1`
        : `${t.trackSource}: 1-${storyboardIds.length}`
      : `${t.storyboardPanel}: ${memberCount}`;
  return (
    <>
      <span className="chip bg-chip text-fg-muted">{sourceLabel}</span>
      <span className="chip bg-chip text-fg-muted tabular-nums">
        {t.duration}: {durationSec}s
      </span>
      {model && <span className="chip bg-chip text-fg-muted">{model}</span>}
    </>
  );
}

/**
 * Storyboard batch bar. Image and audio are separate jobs, so each has its own
 * "select ungenerated" shortcut + count and its own generate action; the two
 * never share a selection meaning.
 */
function StoryboardBatchToolbar({
  selectedCount,
  imageActionCount,
  audioActionCount,
  imageUngeneratedCount,
  audioUngeneratedCount,
  imageBusy,
  audioBusy,
  onSelectImageUngenerated,
  onSelectAudioUngenerated,
  onClear,
  onGenerateImages,
  onGenerateAudio,
}: {
  selectedCount: number;
  imageActionCount: number;
  audioActionCount: number;
  imageUngeneratedCount: number;
  audioUngeneratedCount: number;
  imageBusy: boolean;
  audioBusy: boolean;
  onSelectImageUngenerated: () => void;
  onSelectAudioUngenerated: () => void;
  onClear: () => void;
  onGenerateImages: (batchSize: number) => Promise<boolean>;
  onGenerateAudio: (batchSize: number) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [imageAlreadyDone, setImageAlreadyDone] = useState(0);
  const [audioAlreadyDone, setAudioAlreadyDone] = useState(0);
  const imageBatch = useBatchedExpand({
    total: imageActionCount,
    alreadyDone: imageAlreadyDone,
    expandNext: async (batchSize) => {
      const accepted = await onGenerateImages(batchSize);
      if (accepted !== false) setImageAlreadyDone((done) => done + batchSize);
    },
  });
  const audioBatch = useBatchedExpand({
    total: audioActionCount,
    alreadyDone: audioAlreadyDone,
    expandNext: async (batchSize) => {
      const accepted = await onGenerateAudio(batchSize);
      if (accepted !== false) setAudioAlreadyDone((done) => done + batchSize);
    },
  });
  const imageState = taskButtonState({
    label: `${t.generateSelectedImages}${imageActionCount > 0 ? ` (${imageActionCount})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: imageActionCount === 0,
    submitting: imageBusy,
  });
  const audioState = taskButtonState({
    label: `${t.generateSelectedAudio}${audioActionCount > 0 ? ` (${audioActionCount})` : ""}`,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    disabled: audioActionCount === 0,
    submitting: audioBusy,
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={imageUngeneratedCount === 0}
        onClick={onSelectImageUngenerated}
      >
        {t.selectUngeneratedImages}
        {imageUngeneratedCount > 0 ? ` (${imageUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={audioUngeneratedCount === 0}
        onClick={onSelectAudioUngenerated}
      >
        {t.selectUngeneratedAudio}
        {audioUngeneratedCount > 0 ? ` (${audioUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-xs"
        disabled={selectedCount === 0}
        onClick={onClear}
      >
        {t.clearSelection}
      </button>
      <span className="ml-auto text-xs text-fg-subtle tabular-nums">
        {selectedCount} {t.selectedCount}
      </span>
      <button
        type="button"
        className="btn-ghost bg-surface text-xs"
        disabled={imageState.disabled}
        onClick={() => void imageBatch.triggerNext()}
      >
        {imageState.busy && <Loader2 size={12} className="animate-spin" />}
        {imageBatch.hasMore ? t.workflowGuideBatchContinue : imageState.label}
      </button>
      <button
        type="button"
        className="btn text-xs"
        disabled={audioState.disabled}
        onClick={() => void audioBatch.triggerNext()}
      >
        {audioState.busy && <Loader2 size={12} className="animate-spin" />}
        {audioBatch.hasMore ? t.workflowGuideBatchContinue : audioState.label}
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

function groupMediaCandidates(candidates: MediaCandidate[]) {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}

/** Enlarged-preview overlay: the full image/video with its prompt below. */
function MediaLightbox({
  projectId,
  ratio,
  item,
  onClose,
}: { projectId: string; ratio: string; item: PreviewItem; onClose: () => void }) {
  return (
    <SharedMediaLightbox
      projectId={projectId}
      src={item.src}
      kind={item.kind}
      ratio={item.ratio ?? ratio}
      title={item.title}
      prompt={item.prompt}
      onClose={onClose}
    />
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
    return (
      <span className="chip bg-status-warning-soft text-status-warning-fg">{t.assets}: 0</span>
    );
  }
  return (
    <div className="flex max-w-72 flex-wrap gap-1">
      {[...links]
        .sort((a, b) => a.order - b.order)
        .map((link) => (
          <AssetMentionText
            key={`${link.assetKind ?? "asset"}:${link.assetId}`}
            text={`@[asset:${link.assetId}]`}
            catalog={catalog}
            className="truncate whitespace-nowrap"
          />
        ))}
    </div>
  );
}

/** Queue asset extraction for the selected episode's script. */
function ExtractAssetsButton({
  projectId,
  episode,
  disabled = false,
  disabledHint,
}: {
  projectId: string;
  episode: EpisodeSummary;
  /** Once assets exist, re-extraction is an explicit agent action — disable. */
  disabled?: boolean;
  disabledHint?: string;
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
      disabled={state.disabled || disabled}
      title={disabled ? disabledHint : undefined}
      onClick={() => extract.mutate()}
    >
      {state.busy && <Loader2 size={13} className="animate-spin" />}
      {state.label}
    </button>
  );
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
