"use client";

/**
 * 制作阶段的 owner 页面：用分镜表、拍摄计划、资产清单、视频轨四个页签推进单个剧本集（script episode）的成片素材，
 * 广告项目另加渠道变体与交付两个页签。
 *
 * 数据通道：每个子面板各自持有查询 key（`project` / `episodes` / `workflowTodo` / `episode-assets` /
 * `episode-storyboard-table` / `episode-tracks` / `tasks`），页面只负责页签、选集与深链；生成中的文本订阅
 * 项目 layout 打开的 SSE 通道，按 `storyboard:` / `shooting_plan:` 前缀找出还没挂到已知集上的流来兜底展示。
 * 流是实时反馈，数据库仍是事实来源。
 * 边界：提示词模板归 `prompt_generation` 任务，这里只用 `promptGenerationMode` 选模式并发起；本文件不写库，
 * 也不做模型与凭证解析。资产清单工具条的图像模型选择（`settings/ModelPicker`，D-001～D-006 见
 * `docs/designs/2026-10-09-资产清单图片模型选择.md`；`comfyImageFamily` 开族折叠，选中产出族
 * ref，服务端按参考数落档）只产出显式模型 ref，经 localStorage
 * （`./productionImageModel`）记住并按请求传给 `/assets/generate` 与单卡处理条；解析仍在服务端。
 * 批量下载、连贯性审计、成片对比各由专门组件负责。
 * 状态：episodes 首次加载给 LoadingPanel；没有任何集且没有 incoming 流时给「先建集」空态；选中集为空则什么都不渲染，
 * 各面板自己处理 loading / 空态 / 错误横幅；任务进行中按钮转圈并禁用。
 * 响应式：镜头和片段按页显示。窄屏分镜将预览排在动作、对白旁边，工具区跟随正文。
 * 深链先定位分页，再滚动到目标卡片；高亮用主题焦点环。
 * 被 `episodeSelectLayout.test.ts`、`productionAssetsPanel.test.ts`、`productionStoryboardPanelLayout.test.ts`、
 * `productionVideoTracksPanel.test.ts`、`productionCameraControl.test.ts`、`productionBlockingIntegration.test.ts`、
 * `continuityPanel.test.tsx`、`visualContinuityPanel.test.tsx`、`resultVisualSystem.test.ts`、
 * `workflowAnchorWiring.test.tsx`、`MediaCandidateStripPreview.test.ts`、`trackPreviewMedia.test.ts`、
 * `promptEntryPolicy.test.ts`、`agentContextContract.test.ts`、`dictionaries.test.ts` 按源码文本扫描：
 * 不得出现固定宽度那几组旧类名（它们在 `episodeSelectLayout.test.ts` 里被否定断言锁定，注释里也不能写原文；
 * 页签行为不折行而横向滚动，是被该测试要求的唯一横向滚动容器）、ASCII 引号包裹的中文文案；`/prompts/generate` 至少 3 处。
 */

import { AdaptiveMediaRail } from "@/components/AdaptiveMediaRail";
import { MediaLightbox as SharedMediaLightbox } from "@/components/MediaLightbox";
import { StoryboardSuggestionBadge } from "@/components/breakdown/StoryboardSuggestionBadge";
import Link from "next/link";

import { AssetCardProcessing } from "@/components/AssetCardProcessing";
import {
  AssetDerivedRows,
  type DerivedAssetPreviewItem,
  type DerivedAssetRow,
  parseLightingBaseline,
  sceneLightingForAssets,
} from "@/components/AssetDerivedRows";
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
import { assetFailureSuppressedByAdoptedResult } from "@/components/assetCardProcessingAction";
import { formatDurationSeconds } from "@/components/home/mediaVersionFormat";
import {
  canManuallyApprove,
  needsAdoption,
  partitionCandidates,
  shouldRenderCandidateStrip,
  splitMissingKeyframeFailures,
} from "@/components/mediaCandidateStripModel";
import { previewAspect } from "@/components/mediaPreviewLayout";
import { AudioStagePanel } from "@/components/production/AudioStagePanel";
import { EpisodeDialogueDubbing } from "@/components/production/EpisodeDialogueDubbing";
import { EpisodeRevisionHistory } from "@/components/production/EpisodeRevisionHistory";
import { PlanFindingsList } from "@/components/production/PlanFindingsList";
import {
  ProductionPagination,
  useProductionFocus,
  useProductionPagination,
} from "@/components/production/ProductionPagination";
import { ProductionRunWorkspace } from "@/components/production/ProductionRunWorkspace";
import {
  NextAction,
  NextCandidate,
  ProductionStep,
  imageStepState,
  nextStepLabel,
} from "@/components/production/ProductionStep";
import { ProductionVideoModelControl } from "@/components/production/ProductionVideoModelControl";
import {
  StoryboardShotEditor,
  type StoryboardShotPatch,
} from "@/components/production/StoryboardShotEditor";
import { ReviewAnnotations } from "@/components/production/ReviewAnnotations";
import { VisualContinuityPanel } from "@/components/production/VisualContinuityPanel";
import { useStoryboardBatch } from "@/components/production/useStoryboardBatch";
import { ModelPicker } from "@/components/settings/ModelPicker";
import {
  pickerValueToStoredTextModel,
  storedTextModelToPickerValue,
} from "@/components/settings/modelPickerState";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { EmptyState } from "@/components/workflow/EmptyState";
import { TrackModeSelector } from "@/components/workflow/TrackModeSelector";
import { WorkspaceAuxiliary } from "@/components/workflow/WorkspaceSupport";
import { useBatchedExpand } from "@/components/workflow/useBatchedExpand";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api, requestJson } from "@/lib/api";
import { assetMedia, assetPreviewRatio, groupMediaCandidates } from "@/lib/client/assetProjection";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import { diagnosticReasonText } from "@/lib/client/diagnosticCodeText";
import { useEpisodeWorkspace } from "@/lib/client/episodeWorkspace";
import {
  isStreaming,
  useGenerationStream,
  useGenerationStreamsByPrefix,
} from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { confirmRegenerate, promptGenerationMode } from "@/lib/client/promptGeneration";
import { invalidateQuery } from "@/lib/client/queryInvalidation";
import {
  type SuggestionField,
  listStoryboardSuggestions,
  resolveStoryboardSuggestions,
  revertStoryboardSuggestion,
  storyboardSuggestionsQueryKey,
} from "@/lib/client/referenceBreakdowns";
import {
  type RetryKind,
  latestVideoFailureReason,
  regenerateCreditsConfirm,
  retryActionLabel,
  retryConfirm,
  retryKindOf,
} from "@/lib/client/retryPolicy";
import { readyIds, useSelection } from "@/lib/client/selection";
import { formatStoryboardStreamItem } from "@/lib/client/storyboardStreamPreview";
import {
  type TaskLike,
  isActiveTask,
  isCreativeDocumentTaskActive,
  isEquivalentTaskActive,
  latestObjectPromptFailure,
  promptButtonLabel,
  taskButtonState,
} from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  type TaskSubmissionFailure,
  type TaskSubmissionResponse,
  failureMessage as failureMessageForLocale,
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { trackPreviewMedia } from "@/lib/client/trackPreviewMedia";
import { planDeclaresNoVariants } from "@/lib/derivedAssetPlan";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { mergeCameraDirectives } from "@/lib/server/promptBlockingProjection";
import type { StoryboardPlanFinding } from "@/lib/server/storyboardPlanValidator";
import { downloadableTrackIds } from "@/lib/server/trackArchiveSelection";
import {
  type ModelParameterValues,
  type PromptDependencyManifest,
  storyboardDialogueLines,
} from "@muvka/shared";
import { type AssetMentionCatalogItem, renderAssetMentionParts } from "@muvka/shared/assetMentions";
import { isActiveGenerationState } from "@muvka/shared/enums";
import { DEFAULT_VIDEO_RATIO } from "@muvka/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AudioLines,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Download,
  FileScan,
  Film,
  ImagePlus,
  Loader2,
  Pencil,
  RefreshCw,
  WandSparkles,
  X,
} from "lucide-react";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useId, useMemo, useState } from "react";
import {
  adoptCandidateWithGateConfirm,
  adoptTrackCandidateWithConfirm,
  canonicalizeBareAssetIds,
  classifyStoryboardAssetLinks,
  durationAdjustmentCount,
  findUnnamedAssetIds,
  formatVisualPromptForDisplay,
  isTrackVideoUngenerated,
  mergeAssetMentionCatalogs,
  promoteStoryboardAssetToImageReference,
  storyboardReferencedExtraAssets,
} from "./candidateAdoption";
import {
  invalidateEpisodeTrackGeneration,
  retryContinuityConfirmationFailures,
} from "./continuityPanelActions";
import {
  readProductionImageModel,
  readProductionVideoModel,
  saveProductionImageModel,
  saveProductionVideoModel,
} from "./productionImageModel";
import { productionModelKindForTab } from "./productionModelSelection";
import "./productionWorkbench.css";

/** 放大预览浮层要显示的内容：媒体本身加它的提示词。 */
interface PreviewItem {
  kind: MediaKind;
  src: string;
  ratio?: string;
  title?: string;
  prompt?: string;
}

/**
 * 该分镜是否有正在跑的图片生成任务；只看任务队列，不看行上的 `generationState`（调用方自行合并两者）。
 *
 * 同一分镜同时只应有一个图片任务，`createOrReuseActive` 负责去重。
 */
function isStoryboardImageTaskActive(tasks: TaskLike[], storyboardId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "storyboard_image_generation",
    relatedObject: { kind: "storyboard", id: storyboardId },
  });
}

/** 该分镜是否有正在跑的配音（TTS）任务。 */
function isTtsTaskActive(tasks: TaskLike[], storyboardId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "tts_generation",
    relatedObject: { kind: "storyboard", id: storyboardId },
  });
}

/**
 * 收集某一类分镜任务（图片 / TTS）正在跑的 storyboard id 集合，判定口径与
 * {@link isStoryboardImageTaskActive} / {@link isTtsTaskActive} 一致。
 *
 * 调用方用它对任务行做一次 O(tasks) 预索引，行级判定退化为 O(1) 查表，
 * 避免每次渲染都逐行 `.some()` 扫全任务列表。
 */
function activeStoryboardTaskIds(tasks: TaskLike[], type: string): Set<string> {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!isActiveTask(task) || task.type !== type) continue;
    const target = task.relatedObject;
    if (target?.kind === "storyboard") ids.add(target.id);
  }
  return ids;
}

/**
 * 该视频轨是否有正在跑的提示词任务，兼容新旧两种 task 类型。
 *
 * `video_prompt_generation` 是已退役的旁路类型，这里仍需要认出来，否则旧任务在跑时按钮会重复提交
 * （新任务一律走 `prompt_generation`）。
 */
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

/** 资产、衍生资产或分镜是否有正在跑的提示词任务（三类共用 `prompt_generation`，靠 `relatedObject` 区分）。 */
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

/** 该视频轨是否有正在跑的成片生成任务。 */
function isVideoTaskActive(tasks: TaskLike[], trackId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "video_generation",
    relatedObject: { kind: "video_track", id: trackId },
  });
}

/** 该资产是否有正在跑的图片生成任务。 */
function isAssetImageTaskActive(tasks: TaskLike[], assetId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: assetId },
  });
}

/** 该衍生资产是否有正在跑的图片生成任务（衍生资产与基础资产的图片任务是两个类型）。 */
function isDerivedAssetImageTaskActive(tasks: TaskLike[], derivedAssetId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "derived_asset_generation",
    relatedObject: { kind: "derived_asset", id: derivedAssetId },
  });
}

/**
 * 制作阶段路由的入口：`useSearchParams` 需要 Suspense 边界，所以真正的页面体在 {@link ProductionPageBody}。
 *
 * `fallback` 给 null：这一层只是等 search params 可读，不做自己的骨架。
 */
export default function ProductionPage() {
  return (
    <Suspense fallback={null}>
      <ProductionPageBody />
    </Suspense>
  );
}

/**
 * 制作阶段页面体：管理选集、页签与深链定位，并按页签挂载对应面板。
 *
 * 生产状态按剧本集隔离，所以未选中集时不渲染任何工作区；`?planId=` / `?runId=` 存在时整个页面让位给
 * 统一生产工作区（{@link ProductionRunWorkspace}）。
 */
function ProductionPageBody() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const searchParams = useSearchParams();
  const [episodeId, setEpisodeId] = useState<string | null>(null);
  const [active, setActive] = useState(searchParams?.get("tab") ?? "asset_list");
  const [imageModel, setImageModel] = useState<string | null>(null);
  const [videoModel, setVideoModel] = useState<string | null>(null);
  const [manualVideoModel, setManualVideoModel] = useState(false);
  const [videoModelParameters, setVideoModelParameters] = useState<ModelParameterValues>({});

  const requestedTab = searchParams.get("tab");
  useEffect(() => {
    setActive(requestedTab ?? "asset_list");
  }, [requestedTab]);

  // 页头模型选择是 viewer 便利：挂载后按项目恢复 image / video 选择，写入失败只影响持久化。
  useEffect(() => {
    setImageModel(readProductionImageModel(window.localStorage, projectId));
    setVideoModel(readProductionVideoModel(window.localStorage, projectId));
    setManualVideoModel(false);
  }, [projectId]);
  const changeImageModel = (next: string | null) => {
    setImageModel(next);
    saveProductionImageModel(window.localStorage, projectId, next);
  };
  const changeVideoModel = (next: string | null) => {
    setVideoModel(next);
    saveProductionVideoModel(window.localStorage, projectId, next);
  };

  const { confirm, dialog: revisionConfirmDialog } = useConfirm();
  const workflowAnchor = useWorkflowAnchor(projectId);
  const goToStep = (tab: string, nextEpisode = episodeId, focus?: string) => {
    if (!nextEpisode) return;
    setActive(tab);
    setEpisodeId(nextEpisode);
    const params = new URLSearchParams(window.location.search);
    params.set("tab", tab);
    params.set("scriptEpisodeId", nextEpisode);
    if (focus) params.set("focus", focus);
    else params.delete("focus");
    window.history.replaceState(null, "", `?${params.toString()}`);
    workflowAnchor.setAnchor({
      stageId: "production",
      objectKind: "script_episode",
      objectId: nextEpisode,
      episodeId: nextEpisode,
      subTab: tab,
    });
  };
  // 告诉 Agent 面板当前在哪个阶段/页签/集，它据此决定可用的工具与上下文。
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
    // 集上的抽取状态要能自己走完，所以有活动状态时每 8000ms 拉一次。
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
    // 待办只用于角标提示，15s 内复用缓存足够。
    staleTime: 15_000,
  });
  const rows = episodes.data?.episodes ?? [];

  // 默认选第一集；用户之后改选集不再覆盖（`episodeId` 已非空）。
  useEffect(() => {
    if (!episodeId && rows.length > 0) setEpisodeId(rows[0]?.id ?? null);
  }, [rows, episodeId]);

  // 反向查找面板给的深链：`?scriptEpisodeId=&focus=kind:id`（kind 为 storyboard、videoTrack 或 episode）。
  // 只读跳转：等目标页签渲染完，再滚到对应行并短暂高亮。
  const focusEpisode = searchParams.get("scriptEpisodeId");
  const focusRaw = searchParams.get("focus");
  const linkedEpisodeId = rows.find((ep) => ep.id === focusEpisode)?.id;
  useEffect(() => {
    if (linkedEpisodeId) setEpisodeId(linkedEpisodeId);
  }, [linkedEpisodeId]);
  const focusTarget = useMemo(() => {
    if (!focusRaw) return null;
    // 只接受 `kind:id` 形式；kind 不在白名单内一律忽略，避免拿到任意选择器。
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
    if (focusTarget?.kind !== "episode") return;
    const id = focusTarget.id;
    // 目标行要等页签挂载并加载完数据才存在，所以轮询找元素而不是猜一个延迟：
    // 150ms 一次、最多 10 次（约 1.5s），找到就停，找不到也不再重试。
    let tries = 0;
    const interval = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(`[data-focus-id="${CSS.escape(id)}"]`);
      if (el) {
        window.clearInterval(interval);
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        // 定位闪烁用 outline 而不是 box-shadow：outline 取注册的焦点环 token，跟随主题；
        // 颜色写死在 CSS 变量里，2600ms 后清掉，不影响元素自身样式。
        el.style.outline = "2px solid var(--mal-focus-ring)";
        el.style.outlineOffset = "2px";
        window.setTimeout(() => {
          el.style.outline = "";
          el.style.outlineOffset = "";
        }, 2600);
        return;
      }
      if (++tries >= 10) window.clearInterval(interval);
    }, 150);
    return () => window.clearInterval(interval);
  }, [focusTarget]);

  const selected = rows.find((ep) => ep.id === episodeId);
  const modelKind = productionModelKindForTab(active);
  const pendingStoryboardTodo = workflowTodo.data?.kinds.find(
    (item) => item.kind === "script_episode_storyboards_missing",
  );

  // 补图放在拍摄计划之后，本集要用的造型在这里确定。
  const tabs = [
    { kind: "asset_list", label: t.assetList },
    { kind: "shooting_plan", label: t.shootingPlan },
    { kind: "material_images", label: t.productionMaterialImages },
    { kind: "storyboard_table", label: t.trackSource },
    { kind: "video_tracks", label: t.videoTracks },
    { kind: "audio", label: t.audio },
    ...(isAdSeries
      ? [
          { kind: "channel_variants", label: t.adChannelVariants },
          { kind: "delivery", label: t.adDelivery },
        ]
      : []),
  ];

  // 找出所有在跑的拍摄计划与分镜流：Agent 为还不存在的集（key 是 `ep#N`）生成、
  // 或集刚建好骨架行时，这些流没有对应页签可挂，就统一当作「incoming」只读预览；
  // 不管当前在哪个页签、集是否已落库，都能看到进度。
  const allShootingPlanStreams = useGenerationStreamsByPrefix("shooting_plan:");
  const allStoryboardStreams = useGenerationStreamsByPrefix("storyboard:");
  const knownEpisodeIds = new Set(rows.map((ep) => ep.id));

  // incoming = 正在流 + key 里的 id 不是任何已存在的集。
  // 以真实集 id 为 key 的流会在用户选中该集后由 EpisodeWorkspaceEditor 接管；
  // `ep#N` 或 surface 之类的 key 没有归属者，只能在这里展示。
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
  // 带统一生产计划的深链直接交给 `ProductionRunWorkspace`，本页的页签编排让位。
  if (unifiedPlanId || unifiedRunId) {
    return (
      <div className="stage-screen production-run-screen">
        <PageToolbar title={t.production} bleed />
        <ProductionRunWorkspace
          projectId={projectId}
          planId={unifiedPlanId ?? undefined}
          runId={unifiedRunId ?? undefined}
        />
      </div>
    );
  }

  return (
    <div className="stage-screen production-screen">
      <PageToolbar title={t.production} bleed className="production-heading">
        {selected && (
          <div className="production-episode-row" data-testid="production-episode-row">
            <EpisodeSelect
              value={selected.id}
              onChange={(nextEpisodeId) => goToStep(active, nextEpisodeId)}
              ariaLabel={t.selectEpisode}
              episodes={rows}
            />
            <details className="production-disclosure production-episode-mode">
              <summary>{t.workflowGuideTrackModeTitle}</summary>
              <TrackModeSelector
                projectId={projectId}
                episodeId={selected.id}
                hasPendingStoryboardTodo={(pendingStoryboardTodo?.count ?? 0) > 0}
                pendingCount={pendingStoryboardTodo?.count ?? 0}
              />
            </details>
            {modelKind && (
              <details
                key={modelKind}
                className="production-disclosure"
                data-testid="production-model-selector"
              >
                <summary>{modelKind === "video" ? t.slot_video : t.slot_image}</summary>
                <div className="production-model-body">
                  {modelKind === "video" ? (
                    <ProductionVideoModelControl
                      projectId={projectId}
                      value={videoModel}
                      manual={manualVideoModel}
                      onManualChange={(manual) => {
                        setManualVideoModel(manual);
                        if (!manual) setVideoModelParameters({});
                      }}
                      onChange={changeVideoModel}
                      parameters={videoModelParameters}
                      onParametersChange={setVideoModelParameters}
                    />
                  ) : (
                    <ModelPicker
                      kind="image"
                      scope="owner"
                      comfyImageFamily
                      ariaLabel={t.slot_image}
                      value={storedTextModelToPickerValue(imageModel)}
                      onChange={(next) => changeImageModel(pickerValueToStoredTextModel(next))}
                    />
                  )}
                </div>
              </details>
            )}
          </div>
        )}
      </PageToolbar>
      {!episodes.isLoading && selected && (
        <nav className="production-flow" aria-label={t.studioProjectStages}>
          <ol className="production-flow-list" data-testid="stage-tabs">
            {tabs.map((tab, index) => (
              <li key={tab.kind}>
                <button
                  type="button"
                  className="btn btn-outline production-flow-step"
                  aria-current={active === tab.kind ? "step" : undefined}
                  onClick={() => goToStep(tab.kind)}
                >
                  <span className="production-flow-number" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="production-flow-label">{tab.label}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
      )}
      <div className="production-stage-content">
        {/* incoming 流预览与当前页签、当前集独立。 */}
        {incomingShootingPlans.map((s) => (
          <div key={s.key} className="panel result-surface space-y-1 p-3">
            <p className="text-12 font-medium text-fg-muted">{t.shootingPlan}</p>
            <StreamingTextView text={s.text} className="text-14" plain />
          </div>
        ))}
        {incomingStoryboards.map((s) => (
          <div key={s.key} className="panel result-surface space-y-1 p-3">
            <p className="text-12 font-medium text-fg-muted">{t.storyboardTable}</p>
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
        ) : episodes.isError && rows.length === 0 ? (
          <ProductionStep step={1} title={t.productionStepReadError}>
            <NextAction label={t.retry} onClick={() => void episodes.refetch()} />
          </ProductionStep>
        ) : rows.length === 0 &&
          incomingShootingPlans.length === 0 &&
          incomingStoryboards.length === 0 ? (
          // 完全没有集、也没有任何 incoming 流：这里不是空页签，而是缺前置数据，说明下一步该做什么。
          <EmptyState
            spec={{
              variant: "action",
              iconKey: "action",
              titleKey: "workflowEmptyScriptTitle",
              bodyKey: "noEpisodes",
              primaryCta: { labelKey: "script", href: `/p/${projectId}/script` },
            }}
          />
        ) : !episodeId ? null : (
          <>
            {/* 连贯性面板挂在项目壳的辅助区，按集重建；key 用 episodeId 保证换集时状态不串。 */}
            <WorkspaceAuxiliary>
              <ContinuityPanel key={episodeId} projectId={projectId} episodeId={episodeId} />
            </WorkspaceAuxiliary>

            {active === "shooting_plan" && (
              <EpisodeWorkspaceEditor
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                kind={active}
                episodeNumber={selected?.episode}
                onPrepareImages={() => goToStep("material_images")}
              />
            )}
            {active === "storyboard_table" && (
              <EpisodeStoryboardTable
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                episodeNumber={selected?.episode}
                imageModel={imageModel}
                goToStep={goToStep}
                focusedStoryboardId={
                  focusTarget?.kind === "storyboard" ? focusTarget.id : undefined
                }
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
            {(active === "asset_list" || active === "material_images") && (
              <EpisodeAssetsPanel
                key={`${episodeId}:${active}`}
                prepareImages={active === "material_images"}
                goToStep={goToStep}
                projectId={projectId}
                episodeId={episodeId}
                episode={selected}
                imageModel={imageModel}
              />
            )}
            {active === "video_tracks" && (
              <EpisodeTracksPanel
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                focusedTrackId={focusTarget?.kind === "videoTrack" ? focusTarget.id : undefined}
                videoModel={manualVideoModel ? videoModel : null}
                videoModelParameters={manualVideoModel ? videoModelParameters : undefined}
                onGoToAudio={() => goToStep("audio")}
                onGoToStoryboardTable={(id) =>
                  goToStep("storyboard_table", episodeId, id && `storyboard:${id}`)
                }
              />
            )}
            {active === "audio" && <AudioStagePanel projectId={projectId} episodeId={episodeId} />}
            {active === "channel_variants" && <ChannelVariantMatrix projectId={projectId} />}
            {active === "delivery" && <DeliveryChecklist projectId={projectId} />}
            <WorkspaceAuxiliary panel="context">
              <EpisodeRevisionHistory
                key={episodeId}
                projectId={projectId}
                episodeId={episodeId}
                labels={{
                  title: t.episodeRevisionHistory,
                  retention: (limit) =>
                    t.episodeRevisionRetention.replace("{limit}", String(limit)),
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
    </div>
  );
}

// ── 资产 ─────────────────────────────────────────────────────────────────────

/** 项目资产行；`type` 决定用哪个媒体字段预览（见 `assetMedia`）。 */
/**
 * 预览弹窗里的提示词纯文本：把 `@ast_…` 这类资产 token 换成资产名，不让内部 id 露给用户。
 * 认不出的 token 按 `renderAssetMentionParts` 的口径保留为普通文本。
 */
function promptWithAssetNames(text: string, catalog: AssetMentionCatalogItem[]): string {
  const parts = renderAssetMentionParts(canonicalizeBareAssetIds(text, catalog), catalog);
  if (parts.length === 0) return text;
  return parts.map((part) => (part.type === "mention" ? `@${part.text}` : part.text)).join("");
}

interface Asset {
  id: string;
  /** 资产类型（角色、场景、道具、片段、音频等），也决定预览画幅。 */
  type: string;
  name: string;
  description: string;
  prompt: string;
  /** 生成状态，取值见 `GenerationState`；与任务队列的状态分开判断。 */
  generationState: string;
  /** 上次失败原因，null = 没有失败。 */
  errorReason: string | null;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  filePath: string | null;
  /** 场景光影基准（规范 JSON 文本，仅场景资产可能非空）；精修对话框的光影模式默认取它。 */
  lightingBaseline?: string | null;
}

/** 宫格指派的目标选项：本资产的衍生行，值形如 `derived_asset:<id>`。 */
function derivedGridDestinations(rows: readonly { id: string; name: string }[]) {
  return rows.map((row) => ({ value: `derived_asset:${row.id}`, label: row.name }));
}

/** 从基础资产派生出的变体（例如同一角色的不同造型）。 */
interface DerivedAsset {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  prompt: string;
  /** 派生依据的说明，由分析任务写入。 */
  usageScenario: string;
  generationState: string;
  generatedImagePath: string | null;
}

/**
 * 按资产类型挑预览用的字段与画幅：`assetMedia` / `assetPreviewRatio` 已收敛到共享 owner
 * `@/lib/client/assetProjection`（clip 与 gameplay_clip 都归视频），本页只消费。
 *
 * 组装资产放大预览的数据；没有媒体时返回 null（调用方不打开浮层）。
 *
 * `null` 表示「无可预览内容」，不是出错。
 */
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

/**
 * 组装候选媒体的放大预览数据；候选还没有落盘文件时返回 null。
 *
 * 画幅由调用方给（候选属于分镜或轨道，口径与所在行一致），`prompt` 缺省为空串。
 */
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

/** 把衍生资产行组件回传的预览项换成页面统一的 `PreviewItem`。 */
function fromDerivedPreviewItem(item: DerivedAssetPreviewItem): PreviewItem {
  return {
    kind: item.kind,
    src: item.src,
    ratio: item.ratio,
    title: item.title,
    prompt: item.prompt,
  };
}

/** 还没有生成图也没有结果文件的资产算「未生成」，批量生成按钮据此挑默认勾选。 */
function isUngeneratedAsset(asset: Asset): boolean {
  return asset.generatedImagePath == null && asset.filePath == null;
}

/**
 * 资产页签：本集引用的资产、它们的衍生变体与候选媒体，含批量生成与单个提示词入口。
 *
 * 查询 key `["episode-assets", projectId, episodeId]` 与分镜表、视频轨页签共用，谁改动都失效同一份数据。
 * 提示词生成一律走 `/prompts/generate`（依赖闭包与指纹在服务端解析），模板不在本文件。
 */
function EpisodeAssetsPanel({
  projectId,
  episodeId,
  episode,
  imageModel,
  prepareImages,
  goToStep,
}: {
  projectId: string;
  episodeId: string;
  episode?: EpisodeSummary;
  prepareImages: boolean;
  goToStep: (tab: string) => void;
  /** 页头选中的图像模型 ref；null = 服务端默认解析链。 */
  imageModel: string | null;
}) {
  const { t } = useI18n();
  // 带当前语言的包装：批量失败走统一诊断码映射；`.map(failureMessage)` 的下标参数不能当字典传。
  const failureMessage = (failure: TaskSubmissionFailure) => failureMessageForLocale(failure, t);
  // 批量生成的失败行：服务端按资产分流并附带资产名，提示里点名失败的是哪一个。
  const failureLine = (failure: TaskSubmissionFailure & { name?: string }) => {
    const reason = failureMessage(failure);
    return failure.name ? `${failure.name}: ${reason}` : reason;
  };
  const ratio = useProjectRatio(projectId);
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const plan = useEpisodeWorkspace(projectId, episodeId, "shooting_plan", prepareImages);
  const data = useQuery({
    queryKey: ["episode-assets", projectId, episodeId],
    queryFn: () =>
      api<{
        assets: Asset[];
        derivedAssets: DerivedAsset[];
        mediaCandidates: MediaCandidate[];
        links: { assetKind: string; assetId: string }[];
      }>(`/api/projects/${projectId}/assets?scriptEpisodeId=${episodeId}`),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  // 分镜引用与分镜表共用同一份缓存：本集分镜引用到、却没挂进本集资产清单的资产也要能被「选择全部未生成」选中。
  const storyboardRefs = useQuery({
    queryKey: ["episode-storyboard-table", projectId, episodeId],
    queryFn: () =>
      api<{
        storyboards: StoryboardRow[];
        storyboardAssets: StoryboardAssetLink[];
        mediaCandidates: MediaCandidate[];
      }>(`/api/projects/${projectId}/storyboards?scriptEpisodeId=${episodeId}`),
    refetchInterval: activeOnlyQueryRefetchInterval(5000),
  });
  const referencedLinks = storyboardRefs.data?.storyboardAssets ?? [];
  const episodeAssetIds = new Set((data.data?.assets ?? []).map((asset) => asset.id));
  const hasMissingReferences = referencedLinks.some(
    (link) => (link.assetKind ?? "asset") === "asset" && !episodeAssetIds.has(link.assetId),
  );
  // 只在确有缺口时才读项目全量资产（只读接口，`view=summary` 不带候选）。
  const projectAssetsQ = useQuery({
    queryKey: ["project-assets-summary", projectId],
    queryFn: () => api<{ assets: Asset[] }>(`/api/projects/${projectId}/assets?view=summary`),
    enabled: hasMissingReferences,
  });
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const invalidate = invalidateQuery(queryClient, ["episode-assets", projectId, episodeId]);
  // 采用先走免确认 PATCH；视觉门要求确认时弹确认框，确认后带 `confirmed` 走 select 路由（同候选条的批量采用）。
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      adoptCandidateWithGateConfirm({
        request: (path, init) => api(path, init),
        projectId,
        candidateId,
        confirm: () => confirm(t.visualContinuityGateConfirmAdopt),
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generate = useMutation({
    // 全部资产不可生成时服务端回 409 且体里带 `failures`，用 requestJson 读体才能点名失败资产，
    // 别让 api() 把它压成一个不点名的 code（与资产页同法）。
    mutationFn: async ({
      assetIds = [],
      derivedAssetIds = [],
      promptMode,
      confirmed,
    }: {
      assetIds?: string[];
      derivedAssetIds?: string[];
      /** 基础资产批量一律 `regenerate`；衍生行按「无图复用现有提示词 / 已有图重写」分流。 */
      promptMode: "reuse" | "regenerate";
      confirmed: boolean;
    }): Promise<TaskSubmissionResponse> => {
      const result = await requestJson<
        TaskSubmissionResponse,
        { error?: string; failures?: TaskSubmissionFailure[] }
      >(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        // `promptMode` 的归属见 `docs/designs/2026-09-05-提示词生成与媒体生成原子化.md`（D-005、4.3 调用方表）：
        // 批量按钮不区分首次与覆盖，统一按 `regenerate` 走「授权提示词 → 派任务」的原子流程；
        // 衍生行的分流口径见 `docs/designs/2026-10-09-衍生资产图片生成入口.md`（D-002）。
        // `model` 是工具条选中的显式图像模型 ref（null = 服务端默认解析链），见
        // `docs/designs/2026-10-09-资产清单图片模型选择.md`（D-003）。
        // `confirmed` 由连贯性确认弹框确认后置真，服务端据此补确认人与理由放行准入。
        json: { assetIds, derivedAssetIds, promptMode, model: imageModel, confirmed },
      });
      if (result.ok) return result.data;
      const { failure } = result;
      if (failure.status === 0) throw new Error("network_unreachable");
      if (failure.status === 409 && failure.body?.failures?.length) {
        return { failures: failure.body.failures };
      }
      throw new Error(failure.body?.error ?? `request_failed_${failure.status}`);
    },
    onSuccess: (response) => {
      const summary = summarizeTaskSubmission(response);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureLine).join("\n") : null,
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
    // 已有提示词时先确认覆盖，再按 `promptGenerationMode` 选定 reuse/regenerate 模式。
    if (!(await confirmRegenerate(hasPrompt, () => confirm(t.regenerateConfirm)))) return;
    generatePrompt.mutate({ kind, id, hasPrompt });
  };

  // 资产抽取的流按项目切分（key 用 projectId）：worker 在项目范围内去重资产，不按集隔离。
  const extractStream = useGenerationStream(`assets:${projectId}`);
  const assets = data.data?.assets ?? [];
  const extraAssets = storyboardReferencedExtraAssets(
    assets,
    projectAssetsQ.data?.assets ?? [],
    referencedLinks,
  );
  // 选择与批量生成的候选集 = 本集清单 + 分镜引用到的额外资产；卡片网格仍只画本集清单。
  const selectableAssets = [...assets, ...extraAssets];
  const { selected, toggle, replaceAll, clear } = useSelection(selectableAssets.map((a) => a.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const derivedByBase = new Map<string, DerivedAsset[]>();
  for (const d of data.data?.derivedAssets ?? []) {
    derivedByBase.set(d.baseAssetId, [...(derivedByBase.get(d.baseAssetId) ?? []), d]);
  }
  const candidatesByTarget = groupMediaCandidates(data.data?.mediaCandidates ?? []);
  const taskRows = tasks.data?.tasks ?? [];

  // 「未生成」= 没有结果媒体、也没有在跑的图片任务；批量快捷键挑的就是这批。
  const ungenerated = selectableAssets
    .filter((a) => isUngeneratedAsset(a) && !isAssetImageTaskActive(taskRows, a.id))
    .map((a) => a.id);
  const selectedIds = readyIds(
    selectableAssets,
    selected,
    (asset) => asset.id,
    (asset) => !isAssetImageTaskActive(taskRows, asset.id),
  );
  const selectedReady = selectableAssets.filter((a) => selectedIds.includes(a.id));

  // 首次生成直接过；只要选中项里有一个已有结果（覆盖）就先弹确认。
  // 准入要求连贯性确认时（warn 档非 pass）再弹一次确认框，确认后带 `confirmed: true` 重提一次，
  // 并落一次确认记忆——资产是项目级的，要写的分集取自失败项 `details.episodeId`。
  const runGenerate = async (ids: string[], overwrites: boolean) => {
    if (ids.length === 0) return;
    if (overwrites && !(await confirm(t.regenerateConfirm))) return;
    await submitWithContinuityConfirmation(
      async (confirmed) => {
        try {
          const response = await generate.mutateAsync({
            assetIds: ids,
            promptMode: "regenerate",
            confirmed,
          });
          return summarizeTaskSubmission(response).failures;
        } catch {
          // 非准入类失败（网络、未配模型）已由 mutation 的 onError 写进提示条，没有可确认的失败项。
          return [];
        }
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (confirmedEpisodeId) => void acknowledgeEpisodeContinuity(projectId, confirmedEpisodeId),
    );
  };

  /**
   * 衍生资产行的出图入口：已有图时先确认覆盖，再走连贯性确认-重提编排。
   *
   * `promptMode` 沿用画布节点的分流口径（`InfiniteCanvas.tsx::generateOne`）：行里已有生成图 →
   * `regenerate`（语义上就是「重新生成」，含重写提示词）；没有图 → `reuse`，直接用手上这份提示词出图，
   * 不顺手改写用户看得见的内容（改写提示词另有行内的「重新生成提示词」按钮）。提示词为空时回退
   * `regenerate`，让服务端先授权一条再派发，而不是派一个注定失败的空提示词任务。
   */
  const runGenerateDerivedImage = async (derived: DerivedAssetRow) => {
    const hasImage = Boolean(derived.generatedImagePath);
    if (
      !(await confirmRegenerate(hasImage, () =>
        confirm({ message: t.regenerateConfirm, confirmLabel: t.regenerate }),
      ))
    ) {
      return;
    }
    await submitWithContinuityConfirmation(
      async (confirmed) => {
        try {
          const response = await generate.mutateAsync({
            derivedAssetIds: [derived.id],
            promptMode: hasImage || !derived.prompt.trim() ? "regenerate" : "reuse",
            confirmed,
          });
          return summarizeTaskSubmission(response).failures;
        } catch {
          // 非准入类失败（网络、未配模型）已由 mutation 的 onError 写进提示条，没有可确认的失败项。
          return [];
        }
      },
      confirm,
      {
        dictionary: t,
        message: t.continuityConfirmBody,
        confirmLabel: t.continuityConfirmGenerate,
      },
      (confirmedEpisodeId) => void acknowledgeEpisodeContinuity(projectId, confirmedEpisodeId),
    );
  };

  const extractButton = episode && (
    <ExtractAssetsButton
      projectId={projectId}
      episode={episode}
      disabled={assets.length > 0}
      disabledHint={t.extractDisabledHint}
      guided={!assets.length}
      onError={(error) => setOperationMessage(taskSubmissionErrorMessage(error, t))}
    />
  );
  // The asset catalog also lists variants from other episodes of the same character.
  // Only this episode's explicit links belong in the guided generation queue.
  const episodeVariants = new Set(
    data.data?.links
      ?.filter((link) => link.assetKind === "derived_asset")
      .map((link) => link.assetId),
  );
  const derivedRows = (data.data?.derivedAssets ?? []).filter((row) => episodeVariants.has(row.id));
  const savedPlan = plan.data?.workspace;
  const analyzing = isCreativeDocumentTaskActive(taskRows, "derived_assets", episodeId);
  const analyzed = taskRows.some(
    (task) =>
      task.type === "creative_document_generation" &&
      task.payload?.target === "derived_assets" &&
      task.payload?.episodeId === episodeId &&
      task.state === "succeeded" &&
      (task.createdAt ?? 0) >= (savedPlan?.updatedAt ?? 0),
  );
  const needsAnalysis =
    !analyzed && !derivedRows.length && !planDeclaresNoVariants(savedPlan?.content ?? "");

  const baseWork = (prepareImages ? assets : [])
    .filter((asset) => assetMedia(asset).kind === "image")
    .map((asset) => {
      const candidates = candidatesByTarget.get(`asset:${asset.id}:image`) ?? [];
      return {
        asset,
        candidates,
        state: imageStepState(
          Boolean(assetMedia(asset).src || asset.filePath),
          candidates,
          isActiveGenerationState(asset.generationState) ||
            isAssetImageTaskActive(taskRows, asset.id),
        ),
      };
    });
  const derivedWork = derivedRows.map((asset) => {
    const candidates = candidatesByTarget.get(`derived_asset:${asset.id}:image`) ?? [];
    return {
      asset,
      candidates,
      state: imageStepState(
        Boolean(asset.generatedImagePath),
        candidates,
        isActiveGenerationState(asset.generationState) ||
          isDerivedAssetImageTaskActive(taskRows, asset.id),
      ),
    };
  });
  const imageWork = [...baseWork, ...derivedWork];
  const maySkipImages =
    prepareImages &&
    assets.length > 0 &&
    savedPlan?.content.trim() &&
    (needsAnalysis || analyzing || imageWork.some((item) => item.state !== "ready"));
  function materialAction() {
    if (!assets.length)
      return <NextAction label={t.assetList} onClick={() => goToStep("asset_list")} />;
    if (!savedPlan?.content.trim())
      return <NextAction label={t.shootingPlan} onClick={() => goToStep("shooting_plan")} />;
    const review = imageWork.find((item) => item.state === "review");
    if (review)
      return (
        <NextCandidate
          key={review.asset.id}
          name={review.asset.name}
          kind="image"
          projectId={projectId}
          ratio={ratio}
          candidates={review.candidates}
          onSelect={(id) => selectCandidate.mutate(id)}
          onPreview={(candidate) =>
            setPreview(
              candidatePreviewItem(
                candidate,
                review.asset.name,
                "image",
                ratio,
                review.asset.prompt,
              ),
            )
          }
        />
      );
    const missing = baseWork.filter((item) => item.state === "missing");
    if (missing.length)
      return (
        <NextAction
          label={interpolateMessage(t.productionGenerateMissingImages, { count: missing.length })}
          disabled={generate.isPending}
          onClick={() =>
            void runGenerate(
              missing.map((item) => item.asset.id),
              missing.some((item) => !isUngeneratedAsset(item.asset)),
            )
          }
        />
      );
    // Wait for the parent image before submitting variants that reference it.
    if (baseWork.some((item) => item.state === "waiting")) return <output>{t.generating}</output>;
    if (analyzing || needsAnalysis)
      return (
        <CreativeDocumentGenerateButton
          projectId={projectId}
          target="derived_assets"
          episodeId={episodeId}
          label={nextStepLabel(t, t.analyzeDerivedAssets)}
          variant="primary"
        />
      );
    const variant = derivedWork.find((item) => item.state === "missing")?.asset;
    if (variant)
      return (
        <NextAction
          label={interpolateMessage(t.productionGenerateNamedImage, { name: variant.name })}
          disabled={generate.isPending}
          onClick={() => void runGenerateDerivedImage(variant)}
        />
      );
    if (derivedWork.some((item) => item.state === "waiting"))
      return <output>{t.generating}</output>;
    return <NextAction label={t.storyboardTable} onClick={() => goToStep("storyboard_table")} />;
  }
  function assetStepAction() {
    if (data.isError || (prepareImages && plan.isError))
      return (
        <NextAction
          label={t.retry}
          onClick={() => {
            void data.refetch();
            if (prepareImages) void plan.refetch();
          }}
        />
      );
    if (data.isLoading || (prepareImages && plan.isLoading)) return <output>{t.loading}</output>;
    if (prepareImages) return materialAction();
    if (!assets.length) return extractButton;
    return <NextAction label={t.shootingPlan} onClick={() => goToStep("shooting_plan")} />;
  }
  return (
    <div className="space-y-3">
      <ProductionStep
        step={prepareImages ? 3 : 1}
        title={prepareImages ? t.productionPrepareImages : t.productionListAssets}
      >
        {assetStepAction()}
      </ProductionStep>
      <div className="flex flex-wrap items-center gap-2">
        {!prepareImages && assets.length > 0 && extractButton}
        {maySkipImages && (
          <button
            type="button"
            className="btn-ghost text-12"
            onClick={() => goToStep("storyboard_table")}
          >
            {t.productionUseExisting}
          </button>
        )}
        {assets.length > 0 && (
          <>
            <button
              type="button"
              className="btn-ghost text-12"
              disabled={ungenerated.length === 0}
              onClick={() => replaceAll(ungenerated)}
            >
              {t.selectAllUngenerated}
              {ungenerated.length > 0 ? ` (${ungenerated.length})` : ""}
            </button>
            <button
              type="button"
              className="btn-ghost text-12"
              disabled={selected.size === 0}
              onClick={clear}
            >
              {t.clearSelection}
            </button>
            <span className="text-12 text-fg-subtle">
              {selected.size} {t.selectedCount}
            </span>
            <button
              type="button"
              className="btn btn-secondary text-12"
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
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      {/* 抽取过程中的资产行实时列表；抽完由查询失效换回数据库里的正式行。 */}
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

      {data.isLoading ? (
        // 首次加载：用与资产卡同网格的骨架占位，而不是空文案或纯黑画框（F-075）。
        <div className="grid grid-cols-1 gap-3" data-testid="assets-skeleton">
          {[0, 1, 2].map((index) => (
            <div key={index} className="skeleton-block h-40" />
          ))}
        </div>
      ) : assets.length === 0 && !isStreaming(extractStream) ? (
        <p className="text-13 text-fg-subtle">{t.empty}</p>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {assets.map((asset) => {
            const media = assetMedia(asset);
            // 失败但已有采纳结果时按成功呈现，chip 与遮罩不标失败；失败详情只在任务中心呈现。
            const displayState = assetFailureSuppressedByAdoptedResult(asset)
              ? "succeeded"
              : asset.generationState;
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
                    state={displayState}
                    alt={asset.name}
                    // 资产图按设定图契约固定 16:9（F-059 by design）：角标说「设定图 16:9」，
                    // 不露出实测像素比 `1280:720`。
                    ratioLabel={
                      media.kind === "image" ? `${t.assetSheetBadge} ${assetRatio}` : undefined
                    }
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
                    // 单卡生成 / 重试与批量同用工具条选中的图像模型（D-003）；不选时保持服务端默认。
                    model={imageModel}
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
                        <StateChip state={displayState} />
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
                        refine={{
                          newDerivedBaseAssetId: asset.id,
                          gridDestinations: derivedGridDestinations(
                            derivedByBase.get(asset.id) ?? [],
                          ),
                          lightingBaseline:
                            asset.type === "scene"
                              ? parseLightingBaseline(asset.lightingBaseline)
                              : null,
                        }}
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
                    renderActions={(derived) => {
                      // 同一行的两个按钮各管一件事：出图（本行图片任务在跑时禁用）与改写提示词。
                      const imageActive = isDerivedAssetImageTaskActive(taskRows, derived.id);
                      const promptActive = isObjectPromptTaskActive(
                        taskRows,
                        "derived_asset",
                        derived.id,
                      );
                      return (
                        <div className="space-y-1">
                          <button
                            type="button"
                            className="btn-ghost w-full justify-center bg-surface px-2 py-1 text-12"
                            disabled={imageActive || generate.isPending}
                            onClick={() => void runGenerateDerivedImage(derived)}
                          >
                            {imageActive || generate.isPending ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : null}
                            {derived.generatedImagePath ? t.regenerate : t.generateImage}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost w-full justify-center bg-surface px-2 py-1 text-12"
                            disabled={promptActive || generatePrompt.isPending}
                            onClick={() =>
                              runPrompt("derived_asset", derived.id, Boolean(derived.prompt.trim()))
                            }
                          >
                            {promptActive || generatePrompt.isPending ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : null}
                            {promptButtonLabel(t, Boolean(derived.prompt.trim()))}
                          </button>
                          {latestObjectPromptFailure(taskRows, {
                            kind: "derived_asset",
                            id: derived.id,
                          }) && (
                            <span className="block text-12 text-status-danger-fg">
                              {latestObjectPromptFailure(taskRows, {
                                kind: "derived_asset",
                                id: derived.id,
                              })}
                            </span>
                          )}
                        </div>
                      );
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
      {/* 视觉一致性诊断：排在资产卡之后并默认折叠，首屏是资产图（F-041）。 */}
      <CollapsibleDiagnostics label={t.productionContinuityDetails}>
        <div className="space-y-3">
          <VisualContinuityPanel
            projectId={projectId}
            kind="asset"
            targetIds={assets.map((asset) => asset.id)}
            assetNames={assetNamesFromCatalog(
              buildAssetMentionCatalog(assets, data.data?.derivedAssets ?? []),
            )}
          />
          {(data.data?.derivedAssets ?? []).length > 0 && (
            <VisualContinuityPanel
              projectId={projectId}
              kind="derived_asset"
              targetIds={(data.data?.derivedAssets ?? []).map((derived) => derived.id)}
              assetNames={assetNamesFromCatalog(
                buildAssetMentionCatalog(assets, data.data?.derivedAssets ?? []),
              )}
            />
          )}
        </div>
      </CollapsibleDiagnostics>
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

// ── 分镜表 ────────────────────────────────────────────────────────────────────

/** 分镜行，字段与 `storyboards` 表一致；`videoDesc` 是镜头语言的结构化描述。 */
interface StoryboardRow {
  id: string;
  /** 场号；与 `order` 一起决定界面上的 `场-镜` 编号。 */
  sceneNo: number;
  /** 场内的镜次（0 基），界面显示时加一。 */
  order: number;
  /** 镜头时长，单位秒。 */
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  videoDesc: {
    /** 景别；取值见 `shotSizeLabel` 的映射表。 */
    shotSize?: string;
    /** 运镜；取值见 `cameraMovementLabel` 的映射表。 */
    cameraMovement?: string;
    characterAction?: string;
    scene?: string;
  };
  imagePath: string | null;
  /** 分镜图的生成状态，取值见 `GenerationState`。 */
  generationState: string;
  dialogueAudioStale?: boolean;
  audioPath: string | null;
  /** 配音（TTS）状态，与 `generationState` 分开维护。 */
  audioState: string;
}

/** 分镜与资产的显式挂接行；资产跨集复用靠它，不在资产内部绑定集。 */
interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  /** 不填按基础资产管理。 */
  assetKind?: string;
  /** 同一分镜内的展示顺序。 */
  order: number;
}

/** 已有成片或配音时，只提醒采用之后新生成的可用版本。 */
function pendingShotCandidates(versions: MediaCandidate[]) {
  const current = versions.find((candidate) => candidate.selected);
  const adoptedAt = current?.selectedAt ?? current?.createdAt ?? 0;
  return versions.filter(
    (candidate) =>
      candidate.state === "succeeded" &&
      candidate.filePath &&
      !candidate.selected &&
      (!current || (candidate.createdAt ?? 0) > adoptedAt),
  );
}

/**
 * 分镜页签按镜头展示预览、信息和工具，候选版本在卡内展开。
 *
 * 待办选择（图片与配音各一份「未生成」集合）与批量按钮由 {@link StoryboardBatchToolbar} 承载；
 * 基准预览按需拉取，同一时刻只展开一行，浏览表格不会为每行发请求。
 */
function EpisodeStoryboardTable({
  projectId,
  episodeId,
  episodeNumber,
  imageModel,
  goToStep,
  focusedStoryboardId,
  onFocusStoryboard,
}: {
  projectId: string;
  episodeId: string;
  /** 人读的集号，用于 `storyboard:ep#N` 这个流 key 的兜底订阅。 */
  episodeNumber?: number;
  /** 页头选中的图像模型 ref；null = 服务端默认解析链。 */
  imageModel: string | null;
  onFocusStoryboard?: (storyboardId: string) => void;
  focusedStoryboardId?: string;
  goToStep: (tab: string) => void;
}) {
  const { t, locale } = useI18n();
  // 带当前语言的包装：批量失败走统一诊断码映射；`.map(failureMessage)` 的下标参数不能当字典传。
  const failureMessage = (failure: TaskSubmissionFailure) => failureMessageForLocale(failure, t);
  const ratio = useProjectRatio(projectId);
  const queryClient = useQueryClient();
  const data = useQuery({
    queryKey: ["episode-storyboard-table", projectId, episodeId],
    queryFn: () =>
      api<{
        storyboards: StoryboardRow[];
        storyboardAssets: StoryboardAssetLink[];
        mediaCandidates: MediaCandidate[];
        /** 分镜规划警示（D-319）：服务端现算、只提醒不阻断；响应不带该字段时不显示警示条。 */
        planFindings?: StoryboardPlanFinding[];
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
  const plan = useEpisodeWorkspace(
    projectId,
    episodeId,
    "shooting_plan",
    data.isSuccess && !data.data?.storyboards?.length,
  );
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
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
  const [editingShotId, setEditingShotId] = useState<string | null>(null);
  const versionsIdPrefix = useId();
  const [versionChoices, setVersionChoices] = useState<
    ReadonlyMap<string, { expanded: boolean; seen: ReadonlySet<string> }>
  >(() => new Map());
  const setVersionsExpanded = (shotId: string, expanded: boolean, attentionItems: string[]) =>
    setVersionChoices((previous) =>
      new Map(previous).set(shotId, { expanded, seen: new Set(attentionItems) }),
    );
  const saveShot = useMutation({
    mutationFn: ({ storyboardId, patch }: { storyboardId: string; patch: StoryboardShotPatch }) =>
      api(`/api/projects/${projectId}/storyboards/${storyboardId}`, {
        method: "PATCH",
        json: patch,
      }),
    onSuccess: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ["episode-tracks", projectId, episodeId] });
    },
  });
  // 采用先走免确认 PATCH；视觉门要求确认时弹确认框，确认后带 `confirmed` 走 select 路由（同候选条的批量采用）。
  const selectCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      adoptCandidateWithGateConfirm({
        request: (path, init) => api(path, init),
        projectId,
        candidateId,
        confirm: () => confirm(t.visualContinuityGateConfirmAdopt),
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const suggestionsQ = useQuery({
    queryKey: storyboardSuggestionsQueryKey(projectId, episodeId),
    queryFn: () => listStoryboardSuggestions(projectId, episodeId),
  });

  const suggestionsByStoryboard = useMemo(() => {
    const map = new Map<string, NonNullable<typeof suggestionsQ.data>>();
    for (const item of suggestionsQ.data ?? []) {
      const list = map.get(item.storyboardId) ?? [];
      list.push(item);
      map.set(item.storyboardId, list);
    }
    return map;
  }, [suggestionsQ.data]);

  const resolveSuggestions = useMutation({
    mutationFn: (
      items: {
        suggestionId: string;
        adopt: SuggestionField[];
        dismiss: SuggestionField[];
      }[],
    ) => resolveStoryboardSuggestions(projectId, { items }),
    onSuccess: () => {
      invalidate();
      queryClient.invalidateQueries({
        queryKey: storyboardSuggestionsQueryKey(projectId, episodeId),
      });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const revertSuggestion = useMutation({
    mutationFn: ({
      suggestionId,
      fields,
    }: {
      suggestionId: string;
      fields: SuggestionField[];
    }) => revertStoryboardSuggestion(projectId, suggestionId, fields),
    onSuccess: () => {
      invalidate();
      queryClient.invalidateQueries({
        queryKey: storyboardSuggestionsQueryKey(projectId, episodeId),
      });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const generateImages = useMutation({
    mutationFn: async ({
      storyboardIds,
      confirmed,
    }: { storyboardIds: string[]; confirmed: boolean }) => {
      const result = await requestJson<
        TaskSubmissionResponse,
        { error?: string; failures?: TaskSubmissionFailure[] }
      >(`/api/projects/${projectId}/storyboards/generate`, {
        method: "POST",
        json: { storyboardIds, promptMode: "regenerate", model: imageModel, confirmed },
      });
      if (result.ok) return result.data;
      if (result.failure.status === 409 && result.failure.body?.failures?.length)
        return { failures: result.failure.body.failures };
      throw new Error(result.failure.body?.error ?? "operation_failed");
    },
    onSuccess: () => {
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-storyboard-table", projectId, episodeId],
      ]);
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  /** 保留 409 的全部原因，取消不重提；确认后仍由服务端核验再派发。 */
  const submitImages = async (storyboardIds: string[]) => {
    try {
      const { failures } = await submitWithContinuityConfirmation(
        async (confirmed) =>
          summarizeTaskSubmission(await generateImages.mutateAsync({ storyboardIds, confirmed }))
            .failures,
        confirm,
        {
          dictionary: t,
          message: t.continuityConfirmBody,
          confirmLabel: t.continuityConfirmGenerate,
        },
        (confirmedEpisodeId) => void acknowledgeEpisodeContinuity(projectId, confirmedEpisodeId),
      );
      setOperationMessage(
        failures.length
          ? failures.map((failure) => failureMessageForLocale(failure, t)).join("\n")
          : null,
      );
    } catch {
      /* 失败已由 mutation 显示。 */
    }
  };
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
  // 「设为图参考」：只调整挂接顺序，走既有分镜编辑 PATCH（服务端按场景 > 角色重排并写回 ord）。
  const promoteAsset = useMutation({
    mutationFn: ({ storyboardId, assetIds }: { storyboardId: string; assetIds: string[] }) =>
      api(`/api/projects/${projectId}/storyboards/${storyboardId}`, {
        method: "PATCH",
        json: { associatedAssetsIds: assetIds },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const runPrompt = async (row: StoryboardRow) => {
    if (!(await confirmRegenerate(!!row.visualPrompt.trim(), () => confirm(t.regenerateConfirm))))
      return;
    generatePrompt.mutate(row);
  };

  // 展开哪一行的确定性依赖预览（同一时刻只允许一行）；按需查询，避免浏览表格时一次发 N 个请求。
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
  const shotPage = useProductionPagination(rows, focusedStoryboardId);
  const shotFocusRef = useProductionFocus(
    focusedStoryboardId,
    shotPage.items.some((row) => row.id === focusedStoryboardId),
  );
  const { selected, toggle, replaceAll, clear } = useSelection(rows.map((r) => r.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  const episodeCatalog = buildAssetMentionCatalog(
    assetsQ.data?.assets ?? [],
    assetsQ.data?.derivedAssets ?? [],
  );
  // 分镜可以挂接其他集的资产：本集清单之外的资产名取项目资产只读查询（`view=summary` 不带候选），
  // 否则资产列与提示词会把 `ast_…` 原样露给用户（F-102）。只在确有缺口时才发请求。
  // 缺口 id 进查询键并取 staleTime 0：旧缓存取于这些资产创建之前时，不会因 5 分钟 staleTime 一直缺名字。
  const unnamedAssetIds = findUnnamedAssetIds(
    data.data?.storyboardAssets ?? [],
    rows.map((row) => row.visualPrompt ?? ""),
    episodeCatalog,
  );
  const projectAssetsQ = useQuery({
    queryKey: ["project-assets-names", projectId, unnamedAssetIds.join(",")],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets?: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?view=summary`,
      ),
    enabled: unnamedAssetIds.length > 0,
    staleTime: 0,
  });
  const assetCatalog = mergeAssetMentionCatalogs(
    episodeCatalog,
    buildAssetMentionCatalog(
      projectAssetsQ.data?.assets ?? [],
      projectAssetsQ.data?.derivedAssets ?? [],
    ),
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
  // 兜底：若桥接在解析出真实集 id 之前先用 `ep#N` 建了 key，两边都订阅才不会漏实时行。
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
  const confirmBatch = useStoryboardBatch(projectId, confirm);
  // 图片和配音是两个独立任务，各自维护「未生成」集合：图片看有没有画面，
  // 配音则要求有台词且还没有音频文件。在跑的行排除掉，快捷键不会重复排队。
  // 活动任务按类型一次性预索引；任务查询持续轮询且行数可达数百，
  // 逐行 `.some()` 扫全任务列表会让每次渲染都变成 O(rows×tasks)。
  const activeImageTaskIds = useMemo(
    () => activeStoryboardTaskIds(taskRows, "storyboard_image_generation"),
    [taskRows],
  );
  const activeTtsTaskIds = useMemo(
    () => activeStoryboardTaskIds(taskRows, "tts_generation"),
    [taskRows],
  );
  // 图片和配音是两个独立任务，各自维护「未生成」集合：图片看有没有画面，
  // 配音则要求有台词且还没有音频文件。在跑的行排除掉，快捷键不会重复排队。
  const imageUngenerated = useMemo(
    () => rows.filter((r) => !r.imagePath && !activeImageTaskIds.has(r.id)).map((r) => r.id),
    [rows, activeImageTaskIds],
  );
  const audioUngenerated = useMemo(
    () =>
      rows
        .filter(
          (r) =>
            storyboardDialogueLines(r.videoDesc).length &&
            (!r.audioPath || r.dialogueAudioStale) &&
            !activeTtsTaskIds.has(r.id),
        )
        .map((r) => r.id),
    [rows, activeTtsTaskIds],
  );
  const selectedRows = useMemo(() => rows.filter((r) => selected.has(r.id)), [rows, selected]);
  const selectedImageIds = useMemo(
    () => selectedRows.filter((r) => !activeImageTaskIds.has(r.id)).map((r) => r.id),
    [selectedRows, activeImageTaskIds],
  );
  const selectedAudioIds = useMemo(
    () =>
      selectedRows
        .filter((r) => storyboardDialogueLines(r.videoDesc).length && !activeTtsTaskIds.has(r.id))
        .map((r) => r.id),
    [selectedRows, activeTtsTaskIds],
  );
  const allSelected = rows.length > 0 && selected.size === rows.length;

  // 批量动作报价后确认，单镜重新生成沿用覆盖确认。
  // 返回 false 表示用户取消，批量展开逻辑据此不推进进度。
  const runImages = async (ids: string[], batch = true) => {
    const overwrites = ids.some((id) => byId.get(id)?.imagePath);
    return confirmBatch("image", ids, imageModel, overwrites, () => submitImages(ids), batch);
  };
  const runAudio = async (ids: string[], batch = true) => {
    const overwrites = ids.some((id) => byId.get(id)?.audioPath);
    return confirmBatch(
      "tts",
      ids,
      null,
      overwrites,
      () => generateAudio.mutateAsync(ids),
      batch,
    ).catch(() => false);
  };

  if (data.isLoading) return <LoadingPanel label={t.loading} />;

  if (data.isError)
    return (
      <ProductionStep step={4} title={t.productionStepReadError}>
        <NextAction label={t.retry} onClick={() => void data.refetch()} />
      </ProductionStep>
    );
  if (rows.length === 0) {
    // 空表时把「生成分镜表」摆在原处；已经有流在跑就只显示流，不再提示再生成一次。
    return (
      <div className="space-y-3">
        {storyboardStreamPreview}
        <ProductionStep step={4} title={t.productionStageShots}>
          {storyboardStreamPreview ? (
            <output>{t.generating}</output>
          ) : assetsQ.isError || plan.isError ? (
            <NextAction
              label={t.retry}
              onClick={() => {
                void assetsQ.refetch();
                void plan.refetch();
              }}
            />
          ) : assetsQ.isLoading || plan.isLoading ? (
            <output>{t.loading}</output>
          ) : !assetsQ.data?.assets?.length ? (
            <NextAction label={t.assetList} onClick={() => goToStep("asset_list")} />
          ) : !plan.data?.workspace?.content.trim() ? (
            <NextAction label={t.shootingPlan} onClick={() => goToStep("shooting_plan")} />
          ) : (
            <CreativeDocumentGenerateButton
              projectId={projectId}
              episodeId={episodeId}
              target="storyboard_table"
              label={nextStepLabel(t, t.productionGenerateTable)}
              variant="primary"
            />
          )}
        </ProductionStep>
        {dialog}
      </div>
    );
  }

  function storyboardAction() {
    if (
      storyboardStreamPreview ||
      isCreativeDocumentTaskActive(taskRows, "storyboard_table", episodeId)
    )
      return <output>{t.generating}</output>;
    const work = rows.map((row) => {
      const candidates = candidatesByTarget.get(`storyboard:${row.id}:image`) ?? [];
      return {
        row,
        candidates,
        state: imageStepState(
          Boolean(row.imagePath),
          candidates,
          activeImageTaskIds.has(row.id) || isActiveGenerationState(row.generationState),
        ),
      };
    });
    const focused = work.find((item) => item.row.id === focusedStoryboardId);
    const needsApproval = Boolean(focused?.candidates.some(canManuallyApprove));
    const review = needsApproval ? focused : work.find((item) => item.state === "review");
    if (review) {
      const name = `${review.row.sceneNo}-${review.row.order + 1}`;
      return (
        <NextCandidate
          key={review.row.id}
          name={name}
          label={needsApproval ? t.candidateApproveKeyframe : undefined}
          projectId={projectId}
          kind="image"
          ratio={ratio}
          candidates={review.candidates}
          onSelect={(id) => selectCandidate.mutate(id)}
          onPreview={(candidate) =>
            setPreview(
              candidatePreviewItem(candidate, name, "image", ratio, review.row.visualPrompt),
            )
          }
        />
      );
    }
    const missingIds = work.filter((item) => item.state === "missing").map((item) => item.row.id);
    if (missingIds.length)
      return (
        <NextAction
          label={interpolateMessage(t.productionGenerateFrames, { count: missingIds.length })}
          disabled={generateImages.isPending}
          onClick={() => void runImages(missingIds)}
        />
      );
    if (work.some((item) => item.state === "waiting")) return <output>{t.generating}</output>;
    return <NextAction label={t.videoTracks} onClick={() => goToStep("video_tracks")} />;
  }
  return (
    <div className="production-media-stage">
      <ProductionStep step={4} title={t.productionStageShots}>
        {storyboardAction()}
      </ProductionStep>
      {storyboardStreamPreview}
      {operationMessage && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
          {operationMessage}
        </div>
      )}
      <div className="production-stage-tools">
        <div className="flex items-center justify-end">
          <Link
            href={`/p/${projectId}/breakdowns`}
            className="flex items-center gap-1 text-12 font-medium text-accent hover:underline"
          >
            {t.breakdown_entryLink} →
          </Link>
        </div>
        {/* 批量工具条：key 绑定当前可操作集合，集合变了就重建，批量进度计数归零。 */}
        <details className="production-disclosure production-stage-disclosure">
          <summary>
            {t.generateSelected} · {selected.size} {t.selectedCount}
          </summary>
          <label className="production-select-all">
            <input
              type="checkbox"
              className="h-4 w-4 accent-accent"
              checked={allSelected}
              onChange={() => (allSelected ? clear() : replaceAll(rows.map((r) => r.id)))}
              aria-label={t.selectAllRows}
            />
            {t.selectAllRows}
          </label>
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
            onGenerateImages={() => runImages(selectedImageIds)}
            onGenerateAudio={(batchSize) => runAudio(selectedAudioIds.slice(0, batchSize))}
          />
        </details>
        {shotPage.totalPages > 1 && (
          <ProductionPagination {...shotPage} label={t.trackSource} top />
        )}
      </div>
      {(data.data?.planFindings?.length ?? 0) > 0 && (
        <CreativeDocumentGenerateButton
          projectId={projectId}
          episodeId={episodeId}
          target="storyboard_table"
          mode="repair"
        />
      )}
      <PlanFindingsList
        findings={data.data?.planFindings ?? []}
        shotLabelOf={(storyboardId) => {
          const row = rows.find((candidate) => candidate.id === storyboardId);
          return row ? `${row.sceneNo}-${row.order + 1}` : null;
        }}
      />
      <ol
        className="production-shot-list"
        aria-label={t.trackSource}
        data-tall-frame={previewAspect(ratio, previewAspect(DEFAULT_VIDEO_RATIO)) <= 1 || undefined}
      >
        {shotPage.items.map((row) => {
          const links = linksByStoryboard.get(row.id) ?? [];
          const imageCandidates = candidatesByTarget.get(`storyboard:${row.id}:image`) ?? [];
          const audioCandidates = candidatesByTarget.get(`storyboard:${row.id}:audio`) ?? [];
          const imageActive =
            isActiveGenerationState(row.generationState) ||
            isStoryboardImageTaskActive(taskRows, row.id);
          // 配音的忙碌判定只看 `audioState`，不复用行整体的生成状态。
          const audioActive =
            isActiveGenerationState(row.audioState) || isTtsTaskActive(taskRows, row.id);
          const imageState = taskButtonState({
            // 已经有图时按钮语义是「重绘」，对应 `promptMode: "regenerate"` 那条路径。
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
            disabled: !storyboardDialogueLines(row.videoDesc).length,
            active: audioActive,
            submitting: generateAudio.isPending,
          });
          const promptState = taskButtonState({
            label: promptButtonLabel(t, Boolean(row.visualPrompt.trim())),
            activeLabel: t.generating,
            active: isObjectPromptTaskActive(taskRows, "storyboard", row.id),
            submitting: generatePrompt.isPending,
          });
          // 提示词生成失败的镜头：行内高亮并给「重试此镜」，不必去任务页找。
          const promptFailure = latestObjectPromptFailure(taskRows, {
            kind: "storyboard",
            id: row.id,
          });
          const { visible: visibleImages } = partitionCandidates(imageCandidates);
          // 逐句音频不在候选条里显示，也不计入可展开版本数。
          const mixCandidates = audioCandidates.filter(
            (candidate) => candidate.audioRole !== "line",
          );
          const { visible: visibleAudio } = partitionCandidates(mixCandidates);
          const hasDeletableImage = visibleImages.some(
            (candidate) => candidate.state === "succeeded" && !!candidate.filePath,
          );
          const approvableImages = visibleImages.filter(canManuallyApprove);
          const showImageStrip = shouldRenderCandidateStrip({
            visibleCount: visibleImages.length,
            isAudio: false,
            hasBackfillEntry: false,
            hasUnadopted: needsAdoption(visibleImages),
            hasApprovable: approvableImages.length > 0,
            hasDeletable: hasDeletableImage,
          });
          const showAudioStrip = shouldRenderCandidateStrip({
            visibleCount: visibleAudio.length,
            isAudio: true,
            hasBackfillEntry: false,
          });
          const legacyAudioPath = visibleAudio.some(
            (candidate) => candidate.filePath === row.audioPath,
          )
            ? null
            : row.audioPath;
          const candidateCount =
            (showImageStrip ? visibleImages.length : 0) +
            (showAudioStrip ? visibleAudio.length : 0);
          const hasVersions = showImageStrip || showAudioStrip || Boolean(legacyAudioPath);

          const pendingVersions = [
            ...pendingShotCandidates(visibleImages),
            ...pendingShotCandidates(visibleAudio),
          ];
          const attentionItems = [
            ...pendingVersions.map(({ id }) => `adopt:${id}`),
            ...approvableImages.map(({ id }) => `approve:${id}`),
          ];
          const versionsId = `${versionsIdPrefix}-versions-${row.id}`;
          const versionChoice = versionChoices.get(row.id);
          // 手动收起只覆盖当时的提醒；新候选或批准入口到来时重新打开。
          const versionsExpanded =
            versionChoice?.expanded ||
            attentionItems.some((item) => !versionChoice?.seen.has(item));
          const adoptVersion = (candidateId: string) => {
            setVersionsExpanded(row.id, true, attentionItems);
            selectCandidate.mutate(candidateId);
          };
          const shotLabel = `${row.sceneNo}-${row.order + 1}`;
          const isSelected = selected.has(row.id);
          return (
            <li key={row.id}>
              <article
                className="production-media-card production-shot-card"
                aria-label={`${t.storyboardScene} ${shotLabel}`}
                ref={focusedStoryboardId === row.id ? shotFocusRef : undefined}
                tabIndex={-1}
                data-focus-id={row.id}
                data-selected={isSelected || undefined}
                data-failed={promptFailure || row.generationState === "failed" ? true : undefined}
              >
                <header className="production-card-header">
                  <label className="production-card-select">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-accent"
                      checked={isSelected}
                      onChange={() => toggle(row.id)}
                      aria-label={shotLabel}
                    />
                  </label>
                  <h3>
                    <button
                      type="button"
                      className="btn btn-outline production-shot-id"
                      onClick={() => onFocusStoryboard?.(row.id)}
                    >
                      {shotLabel}
                    </button>
                  </h3>
                  <StoryboardSuggestionBadge
                    suggestions={suggestionsByStoryboard.get(row.id) ?? []}
                    onResolve={(items) => resolveSuggestions.mutate(items)}
                    onRevert={(suggestionId, fields) =>
                      revertSuggestion.mutate({ suggestionId, fields })
                    }
                  />
                  <StateChip state={row.generationState} />
                  <dl className="production-shot-meta">
                    <div>
                      <dt>{t.duration}</dt>
                      <dd className="tabular-nums" title={`${row.durationSec}s`}>
                        {formatDurationSeconds(row.durationSec) ?? `${row.durationSec}s`}
                      </dd>
                    </div>
                    <div>
                      <dt>{t.shotSize}</dt>
                      <dd>{shotSizeLabel(row.videoDesc?.shotSize, t)}</dd>
                    </div>
                    <div>
                      <dt>{t.cameraMovement}</dt>
                      <dd>{cameraMovementLabel(row.videoDesc?.cameraMovement, t)}</dd>
                    </div>
                  </dl>
                </header>
                <div
                  className={`production-card-media${row.imagePath ? " result-surface result-structured" : ""}`}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={row.imagePath}
                    kind="image"
                    ratio={ratio}
                    viewport="ratio"
                    frame="stage"
                    state={row.generationState}
                    className="production-card-preview"
                    onClick={
                      row.imagePath
                        ? () =>
                            setPreview({
                              kind: "image",
                              src: row.imagePath as string,
                              title: `${row.sceneNo}-${row.order + 1}`,
                              prompt: promptWithAssetNames(row.visualPrompt, assetCatalog),
                            })
                        : undefined
                    }
                  />
                  <span className="production-monitor-frame" aria-hidden="true" />
                </div>
                <div className="production-card-copy">
                  <div className="production-shot-text">
                    {row.videoDesc?.characterAction && (
                      <div>
                        <h4>{t.textField_storyboard_videoDesc_characterAction}</h4>
                        <p>{row.videoDesc.characterAction}</p>
                      </div>
                    )}
                    <div className="production-shot-dialogue">
                      <h4>{t.dialogue}</h4>
                      <p>
                        {storyboardDialogueLines(row.videoDesc)
                          .map(({ line }) => line)
                          .join("\n") || t.empty}
                      </p>
                    </div>
                  </div>
                  <div className="production-shot-text production-shot-visual">
                    <div>
                      <h4>{t.visualPrompt}</h4>
                      <ClampedPrompt
                        text={
                          row.visualPrompt
                            ? formatVisualPromptForDisplay(row.visualPrompt, {
                                headings: {
                                  scene_and_framing: t.productionPromptSection_scene_and_framing,
                                  subject_and_action: t.productionPromptSection_subject_and_action,
                                  lighting: t.productionPromptSection_lighting,
                                  style: t.productionPromptSection_style,
                                },
                                topHeadings: {
                                  role: t.productionPromptSection_role,
                                  character_reference:
                                    t.productionPromptSection_character_reference,
                                  continuity_rules: t.productionPromptSection_continuity_rules,
                                  negative: t.productionPromptSection_negative,
                                },
                                genericHeading: t.productionPromptSection_other,
                                shotSizeText: (value) => shotSizeLabel(value, t),
                                enumText: (value) => {
                                  const size = shotSizeLabel(value, t);
                                  return size === value ? cameraMovementLabel(value, t) : size;
                                },
                              })
                            : t.empty
                        }
                        catalog={assetCatalog}
                        expandLabel={t.expandNode}
                        collapseLabel={t.collapseNode}
                      />
                    </div>
                  </div>
                  {links.length > 0 && (
                    <div className="production-shot-text">
                      <div>
                        <h4>{t.assets}</h4>
                        <AssetRefChips
                          links={links}
                          catalog={assetCatalog}
                          busy={promoteAsset.isPending}
                          onPromote={(assetId) => {
                            const assetIds = promoteStoryboardAssetToImageReference(
                              links,
                              assetId,
                              assetCatalog,
                            );
                            if (assetIds) promoteAsset.mutate({ storyboardId: row.id, assetIds });
                          }}
                        />
                      </div>
                    </div>
                  )}
                  {row.dialogueAudioStale && storyboardDialogueLines(row.videoDesc).length > 0 && (
                    <p className="mt-1 text-11 text-status-danger-fg">
                      {t.diagnosticCode_dialogue_audio_stale}
                    </p>
                  )}
                  {promptFailure && (
                    <div className="mt-1 space-y-1">
                      <p className="text-11 text-status-danger-fg">
                        {diagnosticReasonText(promptFailure, t, { locale })}
                      </p>
                      <button
                        type="button"
                        className="btn-ghost max-w-full truncate bg-surface px-2 py-1 text-12"
                        disabled={promptState.disabled}
                        onClick={() => generatePrompt.mutate(row)}
                      >
                        {t.storyboardRetryShot}
                      </button>
                    </div>
                  )}
                </div>
                <footer className="production-card-footer">
                  <div className="production-card-actions production-card-rack">
                    <button
                      type="button"
                      data-shot-tool="image"
                      className={row.imagePath ? "btn btn-secondary" : "btn"}
                      disabled={imageState.disabled}
                      onClick={() => runImages([row.id], false)}
                    >
                      {imageState.busy ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : row.imagePath ? (
                        <RefreshCw size={14} aria-hidden="true" />
                      ) : (
                        <ImagePlus size={14} aria-hidden="true" />
                      )}
                      <span>{imageState.label}</span>
                    </button>
                    <button
                      type="button"
                      data-shot-tool="edit"
                      className="btn btn-outline"
                      aria-expanded={editingShotId === row.id}
                      disabled={saveShot.isPending}
                      onClick={() => {
                        saveShot.reset();
                        setEditingShotId(row.id);
                      }}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {t.edit}
                    </button>
                    <button
                      type="button"
                      data-shot-tool="prompt"
                      className="btn-ghost"
                      disabled={promptState.disabled}
                      onClick={() => runPrompt(row)}
                    >
                      {promptState.busy ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <WandSparkles size={14} aria-hidden="true" />
                      )}
                      {promptState.label}
                    </button>
                    <button
                      type="button"
                      data-shot-tool="basis"
                      className="btn btn-outline"
                      aria-expanded={previewStoryboardId === row.id}
                      onClick={() =>
                        setPreviewStoryboardId(previewStoryboardId === row.id ? null : row.id)
                      }
                    >
                      <FileScan size={14} aria-hidden="true" />
                      {t.promptBasisPreviewButton}
                    </button>
                    <button
                      type="button"
                      data-shot-tool="audio"
                      className="btn btn-secondary"
                      disabled={audioState.disabled}
                      title={
                        audioState.disabled
                          ? storyboardDialogueLines(row.videoDesc).length
                            ? t.generateAudioDisabledBusy
                            : t.generateAudioDisabledNoDialogue
                          : undefined
                      }
                      onClick={() => runAudio([row.id], false)}
                    >
                      {audioState.busy ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <AudioLines size={14} aria-hidden="true" />
                      )}
                      {audioState.label}
                    </button>
                  </div>
                  <div className="production-shot-aux">
                    <ReviewAnnotations
                      projectId={projectId}
                      targetKind="storyboard"
                      targetId={row.id}
                      labels={reviewAnnotationLabels(t)}
                    />
                    {hasVersions && (
                      <button
                        type="button"
                        className="btn-ghost production-versions-toggle"
                        aria-expanded={versionsExpanded}
                        aria-controls={versionsId}
                        aria-description={
                          pendingVersions.length
                            ? t.candidateAdoptHint
                            : approvableImages.length
                              ? t.candidateApproveKeyframe
                              : showAudioStrip || legacyAudioPath
                                ? t.audio
                                : undefined
                        }
                        onClick={() =>
                          setVersionsExpanded(row.id, !versionsExpanded, attentionItems)
                        }
                      >
                        {versionsExpanded ? (
                          <ChevronDown size={14} aria-hidden="true" />
                        ) : (
                          <ChevronRight size={14} aria-hidden="true" />
                        )}
                        {candidateCount ? `${t.candidates} ${candidateCount}` : t.audio}
                        {(pendingVersions.length > 0 || approvableImages.length > 0) && (
                          <CircleAlert
                            size={14}
                            className="text-status-awaiting-fg"
                            aria-hidden="true"
                          />
                        )}
                        {(showAudioStrip || legacyAudioPath) && (
                          <AudioLines size={14} aria-hidden="true" />
                        )}
                      </button>
                    )}
                  </div>
                </footer>
                {hasVersions && (
                  <section
                    id={versionsId}
                    className="production-candidates"
                    aria-label={candidateCount ? t.candidates : t.audio}
                    hidden={!versionsExpanded}
                  >
                    {versionsExpanded && (
                      <>
                        {showImageStrip && (
                          <MediaCandidateStrip
                            projectId={projectId}
                            candidates={imageCandidates}
                            kind="image"
                            ratio={ratio}
                            size="sm"
                            onSelect={adoptVersion}
                            refine={{
                              gridDestinations: rows
                                .filter((other) => other.id !== row.id)
                                .map((other) => ({
                                  value: `storyboard:${other.id}`,
                                  label: `${other.sceneNo}-${other.order + 1}`,
                                })),
                              lightingBaseline: sceneLightingForAssets(
                                links.map((link) => link.assetId),
                                [
                                  ...(assetsQ.data?.assets ?? []),
                                  ...(projectAssetsQ.data?.assets ?? []),
                                ],
                              ),
                            }}
                            onPreview={(candidate) =>
                              setPreview({
                                kind: "image",
                                src: candidate.filePath as string,
                                title: `${row.sceneNo}-${row.order + 1}`,
                                prompt: promptWithAssetNames(row.visualPrompt, assetCatalog),
                              })
                            }
                          />
                        )}
                        {showAudioStrip && (
                          <MediaCandidateStrip
                            projectId={projectId}
                            storyboardId={row.id}
                            candidates={mixCandidates}
                            kind="audio"
                            ratio={ratio}
                            onSelect={adoptVersion}
                          />
                        )}
                        {legacyAudioPath && (
                          <div>
                            <p className="text-11 text-fg-subtle">{t.audio}</p>
                            <MediaPreview
                              projectId={projectId}
                              src={legacyAudioPath}
                              kind="audio"
                              ratio={ratio}
                            />
                          </div>
                        )}
                      </>
                    )}
                  </section>
                )}
                {editingShotId === row.id && (
                  <StoryboardShotEditor
                    row={row}
                    shotSizeLabel={(value) => shotSizeLabel(value, t)}
                    cameraMovementLabel={(value) => cameraMovementLabel(value, t)}
                    busy={saveShot.isPending}
                    error={
                      saveShot.error ? taskSubmissionErrorMessage(saveShot.error, t) : undefined
                    }
                    onCancel={() => setEditingShotId(null)}
                    onSave={(patch) =>
                      saveShot.mutate(
                        { storyboardId: row.id, patch },
                        { onSuccess: () => setEditingShotId(null) },
                      )
                    }
                  />
                )}
                {previewStoryboardId === row.id && (
                  <div className="production-shot-basis min-w-0">
                    {basisPreviewQ.isLoading ? (
                      <p className="text-12 text-fg-subtle">{t.loading}</p>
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
                      <p className="text-12 text-status-danger-fg">
                        {t.promptBasisPreviewLoadFailed}
                      </p>
                    )}
                  </div>
                )}
              </article>
            </li>
          );
        })}
      </ol>
      {shotPage.totalPages > 1 && <ProductionPagination {...shotPage} label={t.trackSource} />}
      {/* Visual diagnostics follow the cards and remain collapsed. */}
      <CollapsibleDiagnostics label={t.productionContinuityDetails}>
        <VisualContinuityPanel
          projectId={projectId}
          kind="storyboard"
          targetIds={rows.map((row) => row.id)}
          assetNames={assetNamesFromCatalog(assetCatalog)}
        />
      </CollapsibleDiagnostics>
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

// ── 视频轨 ────────────────────────────────────────────────────────────────────

/** 视频轨行；`storyboard*` 字段是由成员分镜投影出来的只读副本。 */
interface Track {
  id: string;
  /** 集内顺序（0 基），界面显示时加一。 */
  order: number;
  prompt: string;
  /** 成片时长，单位秒。 */
  durationSec: number;
  /** 上次生成用的模型引用；null = 还没提交过生成。 */
  model: string | null;
  /** 轨道生成状态，取值见 `GenerationState`。 */
  state: string;
  /** 已选定的候选 id；null = 还没有选中的成片。 */
  selectedCandidateId: string | null;
  /** 上次生成失败原因，null = 没有失败。 */
  failureReason: string | null;
  /** 建轨时从来源分镜复制的分镜图；没有成片时用它作为占位画面。 */
  storyboardImagePath: string | null;
  /** 源分镜最后一次更新时间戳（ms），用来判断已选成片是否过期。 */
  storyboardUpdatedAt: number | null;
  storyboardId: string | null;
  storyboardVideoDesc?: {
    cameraMovement?: CameraPreset;
    cameraIntensity?: "low" | "medium" | "high";
    motionRegions?: import("@muvka/shared").MotionRegion[];
  };
  storyboardBlocking?: import("@muvka/shared").StoryboardBlocking;
  lastFrameImagePath?: string | null;
}

/** 一次生成产出的候选成片；一个轨道可以有多个候选，`selectedCandidateId` 指向选中的那个。 */
interface Candidate {
  id: string;
  trackId: string;
  filePath: string | null;
  /** 候选自身的生成状态；只有 `succeeded` 的候选才有可播的文件。 */
  state: string;
  /** 候选创建时间戳（ms），用来与分镜图的更新时间比较，判断成片是否过期。 */
  createdAt?: number;
  /** 由哪条候选回填而来（回填不复制字节，只加引用）；null = 本次生成原创。 */
  sourceCandidateId?: string | null;
}

/** 轨道与分镜的多对多挂接：一个轨道可以由多个分镜（多次镜头）拼成。 */
interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
  /** 分镜在轨道内的拼接顺序。 */
  order: number;
}

/** 生成请求实际引用的素材（参考图或已校验的关键帧）。 */
interface TrackReference {
  videoTrackId: string;
  /** 引用来源的类型（资产、衍生资产、关键帧等），决定前端去哪张表取名字。 */
  sourceKind: string;
  sourceId: string;
  /** 引用的角色：`keyframe` 的会被画成关键帧编辑器里的分段。 */
  role: string;
  order: number;
  /** 关键帧保持时长，单位秒；null 表示没有单独设定（按 1 秒处理）。 */
  holdSec?: number | null;
  /** 分镜备注。 */
  segmentNote?: string | null;
}

/**
 * 视频轨页签：本集轨道的提示词、成片候选、播放与批量操作，以及每条轨的高级配置。
 *
 * 生成提交走单轨的 `/prompts/generate` 或批量的 `tracks/prompt`、`tracks/generate`；
 * 生成结束后统一失效 `episode-tracks`、`tasks` 与连贯性审计，并按需重试需确认的轨道。
 */
function EpisodeTracksPanel({
  projectId,
  episodeId,
  focusedTrackId,
  videoModel,
  videoModelParameters,
  onGoToStoryboardTable,
  onGoToAudio,
}: {
  projectId: string;
  episodeId: string;
  focusedTrackId?: string;
  /** 页头选中的视频模型 ref；null = 轨自己的 model / 服务端默认解析链。 */
  videoModel: string | null;
  /** 手动模式下配置的模型专属参数。 */
  videoModelParameters?: Record<string, unknown>;
  /** 缺已批准关键帧提示上的跳转：切到分镜表页签（采用 / 批准分镜图的地方）。 */
  onGoToStoryboardTable?: (storyboardId?: string) => void;
  onGoToAudio: () => void;
}) {
  const { t } = useI18n();
  // 带当前语言的包装：批量失败走统一诊断码映射；`.map(failureMessage)` 的下标参数不能当字典传。
  const failureMessage = (failure: TaskSubmissionFailure) => failureMessageForLocale(failure, t);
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
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });

  const { confirm, dialog } = useConfirm();
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const [durationNotice, setDurationNotice] = useState<string | null>(null);
  // 提交被「缺已批准关键帧」挡下的轨道：合并成一条带跳转的提示，不逐轨显示原始码（F-109）。
  const [missingKeyframeTrackIds, setMissingKeyframeTrackIds] = useState<string[]>([]);
  const invalidate = invalidateQuery(queryClient, ["episode-tracks", projectId, episodeId]);

  // 声明式能力（负向提示、翻译、参考强度）与可用视频模型，供增强生成条使用。
  // `id` 只用于路由侧的 kind 校验，传一个稳定占位值即可。
  const capabilitiesQ = useQuery({
    queryKey: ["generation-capabilities", projectId, "video_track", videoModel ?? "default"],
    queryFn: () =>
      api<
        GenerationCapabilities & {
          videoModels: GenerationBarModelOption[];
        }
      >(
        `/api/projects/${projectId}/generation-capabilities?kind=video_track&id=episode${
          videoModel ? `&modelRef=${encodeURIComponent(videoModel)}` : ""
        }`,
      ),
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
      const { missingKeyframeTrackIds } = splitMissingKeyframeFailures(summary.failures);
      setMissingKeyframeTrackIds(missingKeyframeTrackIds);
      setOperationMessage(
        summary.hasFailures ? summary.failures.map(failureMessage).join("\n") : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["episode-tracks", projectId, episodeId],
      ]);
    },
    onError: (error, trackIds) => {
      const { missingKeyframeTrackIds } = splitMissingKeyframeFailures(
        trackIds.map((trackId) => ({ trackId, code: error.message })),
      );
      setMissingKeyframeTrackIds(missingKeyframeTrackIds);
      setOperationMessage(
        missingKeyframeTrackIds.length ? null : taskSubmissionErrorMessage(error, t),
      );
    },
  });

  const generate = useMutation({
    mutationFn: ({ trackIds, confirmed }: { trackIds: string[]; confirmed: boolean }) =>
      api<TaskSubmissionResponse>(`/api/projects/${projectId}/tracks/generate`, {
        method: "POST",
        json: {
          trackIds,
          model: videoModel,
          confirmed,
          ...(videoModel && videoModelParameters && Object.keys(videoModelParameters).length > 0
            ? { modelParameters: videoModelParameters }
            : {}),
        },
      }),
    onSuccess: async (response, request) => {
      const summary = summarizeTaskSubmission(response);
      const { missingKeyframeTrackIds: missingIds, otherFailures } = splitMissingKeyframeFailures(
        summary.failures,
      );
      setMissingKeyframeTrackIds(missingIds);
      setOperationMessage(
        otherFailures.length > 0
          ? otherFailures.map((failure) => failureMessageForLocale(failure, t)).join("\n")
          : null,
      );
      // 服务端把越界时长夹取到模型允许范围后随响应带回清单；这是提示而不是失败，单独显示。
      const adjusted = durationAdjustmentCount(response);
      setDurationNotice(
        adjusted > 0 ? interpolateMessage(t.productionDurationAdjusted, { count: adjusted }) : null,
      );
      invalidateEpisodeTrackGeneration(queryClient, projectId, episodeId);
      // 服务端对未带确认的提交会逐轨回 `continuity_confirmation_required`；
      // 用户确认后只把这些轨以 `confirmed: true` 重提一次，其余失败不动。
      await retryContinuityConfirmationFailures(
        response,
        request,
        confirm,
        {
          dictionary: t,
          message: t.continuityConfirmBody,
          confirmLabel: t.continuityConfirmGenerate,
        },
        (retryRequest) => generate.mutate(retryRequest),
        () => void acknowledgeEpisodeContinuity(projectId, episodeId),
      );
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  // 采用走专用路由：PATCH tracks 的守卫有意拒绝人工直接换选中候选；门没过时弹确认框，
  // 确认后由服务端记成人工决定再采用（F-106）。
  const select = useMutation({
    mutationFn: (input: { trackId: string; candidateId: string }) =>
      adoptTrackCandidateWithConfirm({
        request: (path, init) => api(path, init),
        projectId,
        trackId: input.trackId,
        candidateId: input.candidateId,
        confirm: () => confirm(t.trackVideoGateConfirmAdopt),
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
      queryClient.invalidateQueries({ queryKey: ["continuity-audit", projectId, episodeId] });
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const trackQueryKey = ["episode-tracks", projectId, episodeId] as const;
  // 屏蔽（blocking）编辑沿用本文件既有的乐观写法（react-query 的 `onMutate`/`onError`），
  // 与下面其它分镜、轨道编辑一致，不混第二套异步抽象。失败时回滚到 `onMutate` 拿到的快照并提示错误。
  const editStoryboard = useMutation({
    mutationFn: (input: {
      storyboardId: string;
      cameraMovement?: CameraPreset;
      cameraIntensity?: "low" | "medium" | "high";
      motionRegions?: import("@muvka/shared").MotionRegion[];
      blocking?: import("@muvka/shared").StoryboardBlocking;
    }) =>
      api(`/api/projects/${projectId}/storyboards/${input.storyboardId}`, {
        method: "PATCH",
        json: input,
      }),
    onMutate: async (input) => {
      // 只有 blocking 走乐观写入（编辑器是即时交互）；镜头 / 运镜改动提交后等失效拉回。
      if (input.blocking === undefined) return undefined;
      // 先取消飞行中的查询，避免它用旧数据覆盖乐观值。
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
    // 从别的轨道的候选回填到本轨，只加引用不复制文件（媒体版本不可变）。
    mutationFn: (input: { trackId: string; sourceCandidateId: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}/candidates/backfill`, {
        method: "POST",
        json: { sourceCandidateId: input.sourceCandidateId },
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const replaceKeyframes = useMutation({
    // 关键帧整组替换（PUT），不做增量。
    mutationFn: (input: { trackId: string; keyframes: KeyframeValue[] }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}/keyframes`, {
        method: "PUT",
        json: { keyframes: input.keyframes },
      }),
    onSuccess: () => invalidate(),
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const lipsync = useMutation({
    // `expectedSelectedCandidateId` 是乐观并发守卫：期间选中项被换掉就拒绝提交。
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
  const trackPage = useProductionPagination(tracks, focusedTrackId);
  const trackFocusRef = useProductionFocus(
    focusedTrackId,
    trackPage.items.some((track) => track.id === focusedTrackId),
  );
  const assetCatalog = buildAssetMentionCatalog(
    assetsQ.data?.assets ?? [],
    assetsQ.data?.derivedAssets ?? [],
  );
  // 连续性主体常是跨集资产（主角、常驻场景），不在本集清单里；只读项目资产摘要补名，
  // 否则连续性详情把主角显示成「未命名资产」（F-124）。
  const projectAssetsQ = useQuery({
    queryKey: ["project-assets-names", projectId, "tracks"],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets?: DerivedAsset[] }>(
        `/api/projects/${projectId}/assets?view=summary`,
      ),
  });
  const continuityAssetNames = assetNamesFromCatalog(
    mergeAssetMentionCatalogs(
      assetCatalog,
      buildAssetMentionCatalog(
        projectAssetsQ.data?.assets ?? [],
        projectAssetsQ.data?.derivedAssets ?? [],
      ),
    ),
  );
  const { selected, toggle, replaceAll, clear } = useSelection(tracks.map((tr) => tr.id));
  const [preview, setPreview] = useState<PreviewItem | null>(null);
  // 每条轨选的配音资产存在这里而不是 `LipsyncEntry` 内部：高级配置收起再展开时选择不能丢。
  const [lipsyncAudioByTrack, setLipsyncAudioByTrack] = useState<Record<string, string>>({});
  // 关键帧草稿：改完点保存才 PUT，避免每次拖动都发请求。
  const [keyframeDrafts, setKeyframeDrafts] = useState<Record<string, KeyframeValue[]>>({});
  const candidatesByTrack = new Map<string, Candidate[]>();
  for (const c of data.data?.candidates ?? []) {
    candidatesByTrack.set(c.trackId, [...(candidatesByTrack.get(c.trackId) ?? []), c]);
  }
  // 轨道由几个分镜拼成：`memberCount` 给角标，`storyboardIdsByTrack` 给跳转。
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
  // 轨道忙碌 = 行状态活动，或提示词 / 成片任务在跑；批量按钮据此排除已在跑的轨。
  const trackBusy = (tr: Track) =>
    isActiveGenerationState(tr.state) ||
    isVideoPromptTaskActive(taskRows, tr.id) ||
    isVideoTaskActive(taskRows, tr.id);
  const promptUngenerated = tracks.filter((tr) => !tr.prompt && !trackBusy(tr)).map((tr) => tr.id);
  const videoUngenerated = tracks
    .filter(
      (tr) => isTrackVideoUngenerated(tr, candidatesByTrack.get(tr.id) ?? []) && !trackBusy(tr),
    )
    .map((tr) => tr.id);
  const selectedIds = tracks.filter((tr) => selected.has(tr.id)).map((tr) => tr.id);
  const selectedPromptIds = tracks
    .filter((tr) => selected.has(tr.id) && !trackBusy(tr))
    .map((tr) => tr.id);
  const selectedVideoIds = tracks
    .filter((tr) => selected.has(tr.id) && tr.prompt && !trackBusy(tr))
    .map((tr) => tr.id);
  const trackById = useMemo(() => new Map(tracks.map((tr) => [tr.id, tr])), [tracks]);
  // 批量下载范围见 `docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md`（D-012）：
  // 有勾选就下载勾选项，没勾选就下载本集；两种范围都只算真正有成片的轨，按钮上的数字就是落盘数量。
  const downloadScopeTracks =
    selectedIds.length > 0 ? tracks.filter((tr) => selected.has(tr.id)) : tracks;
  const downloadIds = downloadableTrackIds(downloadScopeTracks, data.data?.candidates ?? []);
  /**
   * 触发浏览器原生下载：造一个隐藏 `<a>` 点一下。
   *
   * 用 GET 直连归档路由（带 Cookie），由浏览器边下边落盘，不在内存里拼 Zip；
   * 勾选范围通过 `trackIds` 传给服务端，未勾选时不传，服务端按整集打包。
   */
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

  // 首次生成视频直接过；已经选过成片（覆盖）就先确认。
  // 重试与重新生成的语义见 `retryPolicy`：失败后的重试按失败码分流（不扣费直接提；可能重复先确认），
  // 批量里有可能重复扣费的失败时，整批提交也要确认。
  const runVideos = async (ids: string[], requestedRetryKind: RetryKind = "plain") => {
    if (ids.length === 0) return;
    const overwrites = ids.some((id) => trackById.get(id)?.selectedCandidateId);
    const duplicateRisk = ids.some(
      (id) => retryKindOf(latestVideoFailureReason(taskRows, id)) === "duplicate_risk",
    );
    const retryKind = duplicateRisk ? "duplicate_risk" : requestedRetryKind;
    const retryConfirmOptions = retryConfirm(retryKind, t);
    if (retryConfirmOptions) {
      if (!(await confirm(retryConfirmOptions))) return;
    } else if (retryKind === "plain" && overwrites) {
      if (!(await confirm(regenerateCreditsConfirm(t)))) return;
    }
    // `confirmed: false`：未过连贯性门时服务端会回确认类失败，由 onSuccess 里的重试逻辑接手。
    generate.mutate({ trackIds: ids, confirmed: false });
  };
  const unfinished = tracks.filter(
    (track) =>
      !(candidatesByTrack.get(track.id) ?? []).some(
        (item) =>
          item.id === track.selectedCandidateId && item.state === "succeeded" && item.filePath,
      ),
  );
  const complete = data.isSuccess && tracks.length > 0 && !unfinished.length;
  function videoStepAction() {
    if (data.isError) return <NextAction label={t.retry} onClick={() => void data.refetch()} />;
    if (data.isLoading) return <output>{t.loading}</output>;
    if (complete) {
      const first = tracks[0];
      const clip =
        first &&
        candidatesByTrack.get(first.id)?.find((item) => item.id === first.selectedCandidateId);
      if (!first || !clip) return null;
      const name = `#${first.order + 1}`;
      return (
        <button
          type="button"
          className="btn"
          onClick={() => setPreview(candidatePreviewItem(clip, name, "video", ratio, first.prompt))}
        >
          {t.previewLabel} {name}
        </button>
      );
    }
    if (!tracks.length || missingKeyframeTrackIds.length) {
      const blocked = trackById.get(missingKeyframeTrackIds[0] ?? "");
      return (
        <NextAction
          label={t.trackMissingKeyframeGoToStoryboard}
          onClick={() => onGoToStoryboardTable?.(blocked?.storyboardId ?? undefined)}
        />
      );
    }
    const available = unfinished.filter((track) => !trackBusy(track));
    const review = available.find((track) =>
      (candidatesByTrack.get(track.id) ?? []).some(
        (item) => item.state === "succeeded" && item.filePath,
      ),
    );
    if (review) {
      const name = `#${review.order + 1}`;
      return (
        <NextCandidate
          key={review.id}
          name={name}
          projectId={projectId}
          kind="video"
          ratio={ratio}
          candidates={(candidatesByTrack.get(review.id) ?? []).map((candidate) => ({
            ...candidate,
            selected: review.selectedCandidateId === candidate.id,
          }))}
          onSelect={(candidateId) => select.mutate({ trackId: review.id, candidateId })}
          onPreview={(candidate) =>
            setPreview(candidatePreviewItem(candidate, name, "video", ratio, review.prompt))
          }
        />
      );
    }
    const withoutPrompt = available
      .filter((track) => !track.prompt.trim())
      .map((track) => track.id);
    if (withoutPrompt.length)
      return (
        <NextAction
          label={interpolateMessage(t.productionMissingPrompts, { count: withoutPrompt.length })}
          disabled={generatePrompt.isPending}
          onClick={() => void runPrompt(withoutPrompt)}
        />
      );
    if (available.length)
      return (
        <NextAction
          label={interpolateMessage(t.productionMissingVideos, { count: available.length })}
          disabled={generate.isPending}
          onClick={() => void runVideos(available.map((track) => track.id))}
        />
      );
    return <output>{t.generating}</output>;
  }
  return (
    <div className="production-media-stage">
      <ProductionStep
        step={5}
        title={
          complete
            ? interpolateMessage(t.productionEpisodeVideosReady, { count: tracks.length })
            : t.productionMakeClips
        }
      >
        {videoStepAction()}
      </ProductionStep>
      <div className="production-stage-tools">
        {tracks.length > 0 && (
          <details className="production-disclosure production-stage-disclosure">
            <summary>{t.episodeDubbingAction}</summary>
            <EpisodeDialogueDubbing
              projectId={projectId}
              episodeId={episodeId}
              onGoToAudio={onGoToAudio}
            />
          </details>
        )}
        {tracks.length > 0 && (
          <details className="production-disclosure production-stage-disclosure">
            <summary>
              {t.generateSelected} {selectedIds.length} {t.selectedCount}
            </summary>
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
          </details>
        )}
        {trackPage.totalPages > 1 && (
          <ProductionPagination {...trackPage} label={t.videoTracks} top />
        )}
      </div>
      {operationMessage && (
        <div className="panel border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
          {operationMessage}
        </div>
      )}
      {missingKeyframeTrackIds.length > 0 && (
        <div
          role="alert"
          className="panel flex flex-wrap items-center gap-2 border border-status-warning-border bg-status-warning-soft p-3 text-13 text-status-warning-fg"
        >
          <span className="min-w-0 flex-1">
            {interpolateMessage(t.trackMissingApprovedKeyframe, {
              count: missingKeyframeTrackIds.length,
              tracks: missingKeyframeTrackIds
                .map((id) => {
                  const order = trackById.get(id)?.order;
                  return order == null ? id : `#${order + 1}`;
                })
                .join(", "),
            })}
          </span>
          {onGoToStoryboardTable && (
            <button
              type="button"
              className="btn-ghost shrink-0"
              onClick={() =>
                onGoToStoryboardTable(
                  trackById.get(missingKeyframeTrackIds[0] ?? "")?.storyboardId ?? undefined,
                )
              }
            >
              {t.trackMissingKeyframeGoToStoryboard}
            </button>
          )}
        </div>
      )}
      {durationNotice && (
        <div className="panel border border-status-warning-border bg-status-warning-soft p-3 text-13 text-status-warning-fg">
          {durationNotice}
        </div>
      )}
      {data.isLoading && <LoadingPanel label={t.loading} />}
      {!data.isLoading && tracks.length === 0 && (
        <p className="text-13 text-fg-subtle">{t.tracksAppearFromStoryboards}</p>
      )}
      {!data.isLoading &&
        trackPage.items.map((track) => {
          const trackCands = candidatesByTrack.get(track.id) ?? [];
          // 已选中的成片（或唯一的成功候选）就是这条轨的结果，直接作为主预览显示，
          // 即使候选条因为只有一条而被隐藏也不会看不到成片。
          const resultVideo =
            trackCands.find((c) => c.id === track.selectedCandidateId) ??
            (trackCands.length === 1 && trackCands[0]?.state === "succeeded"
              ? trackCands[0]
              : undefined);
          // 预览槽显示的是当前真实在展示的东西：失败且没有成片的轨就一张图都不给。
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
          // 最新一次成片任务失败时按失败码决定按钮语义；没有失败（或后来成功）就走生成 / 重新生成。
          const videoRetryKind = retryKindOf(latestVideoFailureReason(taskRows, track.id));
          const videoState = taskButtonState({
            label:
              videoRetryKind !== "plain"
                ? retryActionLabel(videoRetryKind, t)
                : track.selectedCandidateId
                  ? t.regenerate
                  : t.generateVideo,
            activeLabel: t.generating,
            submittingLabel: t.generating,
            disabled: !track.prompt,
            active: videoActive,
            submitting: generate.isPending,
          });
          // 已选成片相对源分镜图过期：分镜图在成片产出之后被重绘过，需要重新生成。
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
          // 已保存的关键帧先转成编辑器需要的形状：`holdSec` 默认 1 秒，备注默认空串。
          const keyframeDraft = keyframeDrafts[track.id] ?? persistedKeyframes;
          const isSelected = selected.has(track.id);
          return (
            <article
              key={track.id}
              ref={focusedTrackId === track.id ? trackFocusRef : undefined}
              tabIndex={-1}
              aria-label={`${t.videoTracks} #${track.order + 1}`}
              data-focus-id={track.id}
              data-selected={isSelected || undefined}
              data-failed={track.state === "failed" || undefined}
              className="production-media-card production-track-card"
            >
              <header className="production-card-header">
                <label className="production-card-select">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-accent"
                    checked={isSelected}
                    onChange={() => toggle(track.id)}
                    aria-label={`#${track.order + 1}`}
                  />
                </label>
                <h3 className="production-shot-id">#{track.order + 1}</h3>
                <StateChip state={track.state} />
              </header>
              <div
                className={`production-card-media${previewMedia.src ? " result-surface result-structured" : ""}`}
              >
                <MediaPreview
                  projectId={projectId}
                  src={previewMedia.src}
                  kind={previewMedia.kind}
                  ratio={ratio}
                  state={previewMedia.state}
                  frame="stage"
                  className="production-card-preview"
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
              </div>
              <div className="production-card-copy">
                <div className="production-track-meta">
                  <TrackSourceChips
                    storyboardIds={storyboardIdsByTrack.get(track.id) ?? []}
                    memberCount={memberCount.get(track.id) ?? 0}
                    model={track.model}
                    durationSec={track.durationSec}
                    t={t}
                  />
                </div>
                <div className="production-card-actions production-card-rack">
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={promptState.disabled}
                    onClick={() => runPrompt([track.id])}
                  >
                    {promptState.busy ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <WandSparkles size={14} aria-hidden="true" />
                    )}
                    {promptState.label}
                  </button>
                  {track.prompt && (
                    <button
                      type="button"
                      className="btn btn-outline"
                      aria-expanded={enhancedTrackId === track.id}
                      onClick={() =>
                        setEnhancedTrackId(enhancedTrackId === track.id ? null : track.id)
                      }
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {t.genBarEnhanceLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={videoState.disabled}
                    onClick={() => runVideos([track.id], videoRetryKind)}
                  >
                    {videoState.busy ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : videoRetryKind !== "plain" || track.selectedCandidateId ? (
                      <RefreshCw size={14} aria-hidden="true" />
                    ) : (
                      <Film size={14} aria-hidden="true" />
                    )}
                    {videoState.label}
                  </button>
                </div>
                {videoStale && (
                  <p className="text-12 text-status-warning-fg" title={t.sourceImageUpdated}>
                    {t.sourceImageUpdated}
                  </p>
                )}
                {track.prompt && (
                  <p
                    className="production-track-prompt"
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
                    defaultModelRef={
                      videoModel ?? track.model ?? capabilitiesQ.data?.videoModels?.[0]?.ref ?? ""
                    }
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
                        <p className="text-12 text-status-warning-fg">{t.blockingCameraConflict}</p>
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
                  <p className="text-12 text-status-danger-fg">{track.failureReason}</p>
                )}
                {latestObjectPromptFailure(taskRows, {
                  kind: "video_track",
                  id: track.id,
                }) && (
                  <p className="text-12 text-status-danger-fg">
                    {latestObjectPromptFailure(taskRows, {
                      kind: "video_track",
                      id: track.id,
                    })}
                  </p>
                )}
                {(trackCands.length > 1 ||
                  (!track.selectedCandidateId &&
                    trackCands.some((c) => c.state === "succeeded" && c.filePath))) && (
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
            </article>
          );
        })}
      {/* 视觉一致性诊断：逐轨给必需对象、实际载体、降级与陈旧原因。首屏是轨道，诊断排在轨道后并默认折叠（F-113）。 */}
      {trackPage.totalPages > 1 && <ProductionPagination {...trackPage} label={t.videoTracks} />}
      <CollapsibleDiagnostics label={t.productionContinuityDetails}>
        <VisualContinuityPanel
          projectId={projectId}
          kind="video_track"
          targetIds={tracks.map((track) => track.id)}
          assetNames={continuityAssetNames}
        />
      </CollapsibleDiagnostics>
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

// ── 共享部分 ───────────────────────────────────────────────────────────────────

/** 审阅批注组件的文案来自字典，集中成一份 labels 传给它，避免各处重复取值。 */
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
 * 默认收起的诊断区：标题行是一个展开按钮，展开后才挂载子内容（连续性面板此时才发起查询）。
 *
 * 用于把创作者读不懂的内部诊断排到主内容之后，首屏留给表格 / 卡片。
 */
function CollapsibleDiagnostics({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="shrink-0 border-t border-line pt-2" data-testid="collapsible-diagnostics">
      <button
        type="button"
        className="btn-ghost text-12"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {label}
      </button>
      {open && <div className="mt-2">{children}</div>}
    </div>
  );
}

/**
 * 分镜表里的提示词单元：默认只显示 3 行（`line-clamp-3`），长文本给展开按钮，避免一行撑到数百像素。
 *
 * 阈值按字符数估算（列宽约 35 字 × 3 行），不测量 DOM，所以短文本不出现多余的按钮。
 */
function ClampedPrompt({
  text,
  catalog,
  expandLabel,
  collapseLabel,
}: {
  text: string;
  catalog: AssetMentionCatalogItem[];
  expandLabel: string;
  collapseLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const long = text.length > PROMPT_CLAMP_CHARS;
  return (
    <div>
      <div className={open || !long ? "" : "line-clamp-3"}>
        <AssetMentionText text={canonicalizeBareAssetIds(text, catalog)} catalog={catalog} />
      </div>
      {long && (
        <button
          type="button"
          className="btn-ghost mt-1 px-1 py-0.5 text-11"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? collapseLabel : expandLabel}
        </button>
      )}
    </div>
  );
}

/** 超过这个字符数的提示词才折叠并给展开按钮。 */
const PROMPT_CLAMP_CHARS = 100;

/**
 * 默认收起的高级配置容器：操作行（提示词 / 生成 / 候选条）仍是卡片的主界面，
 * 导演类编辑器收在点一下才展开的区域里，不常驻占屏。
 *
 * `configuredCount` 是有非默认值的编辑器数量，显示成按钮上的角标。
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
        className="btn-ghost text-12"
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

/**
 * 数出高级配置里有几项被实际设置过（角标数字）。
 *
 * `static` 运镜、空数组、空串、没有 `version` 的 blocking 都算「没配置」；
 * blocking 用 `version` 键判断是否是一份真实数据，而不是空对象。
 */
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

/**
 * 视频轨页签的批量工具条：两个「选中未生成项」快捷键、清空、下载与两个生成动作。
 *
 * 所有计数都由调用方算好传进来（哪个集合算「未生成」属于面板的判断），这里只负责展示与转发。
 */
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
  /** 下载范围内真正有成片、会被打包的轨道数；为 0 时按钮禁用。 */
  downloadCount: number;
  /** true = 范围是当前勾选，false = 范围是本集全部；只影响按钮提示文案。 */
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
        className="btn-ghost text-12"
        disabled={promptUngeneratedCount === 0}
        onClick={onSelectPromptUngenerated}
      >
        {t.selectAllPromptUngenerated}
        {promptUngeneratedCount > 0 ? ` (${promptUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-12"
        disabled={videoUngeneratedCount === 0}
        onClick={onSelectVideoUngenerated}
      >
        {t.selectAllVideoUngenerated}
        {videoUngeneratedCount > 0 ? ` (${videoUngeneratedCount})` : ""}
      </button>
      <button type="button" className="btn-ghost text-12" disabled={count === 0} onClick={onClear}>
        {t.clearSelection}
      </button>
      <button
        type="button"
        data-testid="download-selected-videos"
        className="btn-ghost text-12"
        disabled={downloadCount === 0}
        title={downloadScopeIsSelection ? t.downloadVideosSelected : t.downloadVideosAll}
        onClick={onDownloadVideos}
      >
        <Download size={12} />
        {t.downloadVideos}
        {downloadCount > 0 ? ` (${downloadCount})` : ""}
      </button>
      <span className="ml-auto text-12 text-fg-subtle tabular-nums">
        {count} {t.selectedCount}
      </span>
      <button
        type="button"
        className="btn-ghost bg-surface text-12"
        disabled={promptState.disabled}
        onClick={onGeneratePrompts}
      >
        {promptState.busy && <Loader2 size={12} className="animate-spin" />}
        {promptState.label}
      </button>
      <button
        type="button"
        className="btn text-12"
        disabled={videoState.disabled}
        onClick={onGenerateVideos}
      >
        {videoState.busy && <Loader2 size={12} className="animate-spin" />}
        {videoState.label}
      </button>
    </div>
  );
}

/**
 * 轨道卡头部的来源角标：成员分镜数（或分镜区间）、时长与上次使用的模型。
 *
 * 有分镜挂接时标成「来源: 1-N」，没有挂接的轨只显示分镜计数。
 */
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
        {t.duration}: {formatDurationSeconds(durationSec) ?? `${durationSec}s`}
      </span>
      {model && <span className="chip bg-chip text-fg-muted">{model}</span>}
    </>
  );
}

/**
 * 分镜表的批量工具条。图片与配音是两个独立任务，各自有「选中未生成」快捷键与生成动作，
 * 两者的选中集合含义不共用。
 *
 * 图片按钮「生成所选图片（N）」一次提交全部所选（服务端没有批量上限），文案固定、不随批次变化；
 * 配音按钮仍走批量展开：每点一次只提交一批，`onGenerateAudio` 返回 false（用户取消了覆盖确认）时
 * 不推进进度，避免把没提交的数量记成已处理。主按钮样式跟随最近一次「选中未生成」的类型。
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
  onGenerateImages: () => Promise<boolean>;
  onGenerateAudio: (batchSize: number) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [audioAlreadyDone, setAudioAlreadyDone] = useState(0);
  // 主按钮跟随用户刚选的类型；没选过快捷键时有可生成图片就以图片为主。
  const [focusKind, setFocusKind] = useState<"image" | "audio" | null>(null);
  const primaryKind: "image" | "audio" =
    focusKind ?? (imageActionCount > 0 || audioActionCount === 0 ? "image" : "audio");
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
        className="btn-ghost text-12"
        disabled={imageUngeneratedCount === 0}
        onClick={() => {
          setFocusKind("image");
          onSelectImageUngenerated();
        }}
      >
        {t.selectUngeneratedImages}
        {imageUngeneratedCount > 0 ? ` (${imageUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-12"
        disabled={audioUngeneratedCount === 0}
        onClick={() => {
          setFocusKind("audio");
          onSelectAudioUngenerated();
        }}
      >
        {t.selectUngeneratedAudio}
        {audioUngeneratedCount > 0 ? ` (${audioUngeneratedCount})` : ""}
      </button>
      <button
        type="button"
        className="btn-ghost text-12"
        disabled={selectedCount === 0}
        onClick={() => {
          setFocusKind(null);
          onClear();
        }}
      >
        {t.clearSelection}
      </button>
      <span className="ml-auto text-12 text-fg-subtle tabular-nums">
        {selectedCount} {t.selectedCount}
      </span>
      <button
        type="button"
        className={primaryKind === "image" ? "btn text-12" : "btn-ghost bg-surface text-12"}
        disabled={imageState.disabled}
        onClick={() => void onGenerateImages()}
      >
        {imageState.busy && <Loader2 size={12} className="animate-spin" />}
        {imageState.label}
      </button>
      <button
        type="button"
        className={primaryKind === "audio" ? "btn text-12" : "btn-ghost bg-surface text-12"}
        disabled={audioState.disabled}
        onClick={() => void audioBatch.triggerNext()}
      >
        {audioState.busy && <Loader2 size={12} className="animate-spin" />}
        {audioBatch.hasMore ? t.workflowGuideBatchContinue : audioState.label}
      </button>
    </div>
  );
}

/**
 * 提及目录 → 资产 id 到名字的表，交给视觉一致性面板把主体 id 显示成资产名（F-124）；
 * 目录里没有的 id 由面板显示「未命名资产」，不露 `ast_…`。
 */
function assetNamesFromCatalog(catalog: AssetMentionCatalogItem[]): Map<string, string> {
  return new Map(catalog.map((item) => [item.assetId, item.name]));
}

/**
 * 把本集的资产与衍生资产拼成 `@` 提及的目录，供 `AssetMentionText` 解析提示词里的引用。
 *
 * 衍生资产沿用其基础资产的类型；基础资产不在本次查询结果里时退回 `kind`。
 */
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

/**
 * 放大预览浮层：图片或视频加下方提示词。画幅优先用媒体自己的，缺省回落到项目画幅。
 *
 * 只是 `MediaLightbox` 的薄包装，用来把页面的 `PreviewItem` 拆成它需要的 props。
 */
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

/**
 * 分镜表的资产引用列：把挂接行渲染成可读的资产提及标签。
 *
 * 每个标签标注「图参考」或「提及」；提及可「设为图参考」。没有引用时给一个警告色角标提示，而不是留空。
 */
function AssetRefChips({
  links,
  catalog,
  busy = false,
  onPromote,
}: {
  links: StoryboardAssetLink[];
  catalog: AssetMentionCatalogItem[];
  busy?: boolean;
  /** 把某个提及设为图参考；不传时不显示按钮。 */
  onPromote?: (assetId: string) => void;
}) {
  const { t } = useI18n();
  if (links.length === 0) {
    return (
      <span className="chip bg-status-warning-soft text-status-warning-fg">{t.assets}: 0</span>
    );
  }
  // 前 2 个是必需视觉参考（图参考），其余只以文字进入提示词（提及）；划分与服务端解析同一函数。
  return (
    <div className="flex max-w-72 flex-col gap-2">
      {classifyStoryboardAssetLinks(links, catalog).map(({ link, role }) => (
        <div
          key={`${link.assetKind ?? "asset"}:${link.assetId}`}
          className="flex min-w-0 flex-col gap-1"
        >
          {/* 名称独占一行、最多两行，徽标放名称下方：窄列里并排会把名称挤成「@…」。 */}
          <div className="min-w-0 line-clamp-2 break-words">
            <AssetMentionText text={`@[asset:${link.assetId}]`} catalog={catalog} />
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <span
              className={`chip shrink-0 whitespace-nowrap ${
                role === "image" ? "bg-accent-soft text-accent-fg" : "bg-chip text-fg-muted"
              }`}
            >
              {role === "image" ? t.storyboardAssetImageRef : t.storyboardAssetMention}
            </span>
            {role === "mention" &&
              onPromote &&
              promoteStoryboardAssetToImageReference(links, link.assetId, catalog) && (
                <button
                  type="button"
                  className="btn-ghost shrink-0 whitespace-nowrap px-1 py-0.5 text-11"
                  disabled={busy}
                  onClick={() => onPromote(link.assetId)}
                >
                  {t.storyboardAssetSetImageRef}
                </button>
              )}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 按本集剧本排队一次资产抽取（`asset_extraction` 任务）。
 *
 * 成功后只失效集列表与资产查询：抽取是异步任务，真正落库的资产由 worker 写入后再拉取。
 */
function ExtractAssetsButton({
  projectId,
  episode,
  disabled = false,
  disabledHint,
  guided = false,
  onError,
}: {
  projectId: string;
  episode: EpisodeSummary;
  /** 已有资产后重新抽取属于 Agent 的显式动作，这里禁用。 */
  disabled?: boolean;
  disabledHint?: string;
  guided?: boolean;
  /** 提交失败交给嵌入方的横幅呈现（本组件自身没有 message 区，禁止静默失败）。 */
  onError: (error: unknown) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) => ((query.state.data?.tasks ?? []).some(isActiveTask) ? 1500 : false),
  });
  const extract = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/episodes/${episode.id}/extract`, { method: "POST" }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) });
      queryClient.invalidateQueries({ queryKey: ["episodes", projectId] });
      queryClient.invalidateQueries({ queryKey: ["episode-assets", projectId, episode.id] });
    },
    onError,
  });
  const active =
    isActiveGenerationState(episode.extractState) ||
    isEquivalentTaskActive(tasks.data?.tasks ?? [], {
      type: "asset_extraction",
      relatedObject: { kind: "script_episode", id: episode.id },
    });
  const state = taskButtonState({
    label: guided ? nextStepLabel(t, t.extractAssets) : t.extractAssets,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active,
    submitting: extract.isPending,
  });
  return (
    <button
      type="button"
      className={`btn shrink-0 whitespace-nowrap ${disabled ? "btn-secondary" : ""}`}
      disabled={state.disabled || disabled}
      title={disabled ? disabledHint : undefined}
      onClick={() => extract.mutate()}
    >
      {state.busy && <Loader2 size={13} className="animate-spin" />}
      {state.label}
    </button>
  );
}

/**
 * 景别枚举值翻成字典文案；枚举里没有的值原样返回，便于暴露新值而不是静默显示空白。
 *
 * 映射键与 `@muvka/shared` 的 `ShotSize` 枚举一一对应，枚举新增值时要在这里补文案。
 */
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

/** 运镜枚举值翻成字典文案；映射键对应 `CameraMovement` 枚举，未知值原样返回。 */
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
