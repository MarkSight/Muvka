"use client";

/**
 * 无限画布的 owner：把一集剧本的资产、分镜、视频轨投影成可拖拽的节点图与瀑布卡片，并持有画布上的全部动作。
 *
 * 数据来源：`canvas-storyboards` / `canvas-assets` / `canvas-tracks` / `canvas-layout` / `tasks` 五个
 *   react-query key（业务数据只靠轮询，不走 SSE；Agent 命令条另接 `/agent/stream`）；节点与边都在本文件的
 *   `useMemo` 里从这些查询结果投影，画布不缓存业务数据。
 * 渲染的状态集合：查询 loading 与 error 由同目录页面壳（`loading.tsx`/`error.tsx`）承担，本组件只有节点
 *   空态与筛选空态；操作失败以左上角消息条（`operationMessage`）呈现，不阻塞画布。
 * 响应式：桌面/笔电共用一套布局；触控只做 `touch-none` 交给指针会话，未按档位分叉。
 * 边界：布局只持久化节点位置、视口、视图偏好与媒体比例（按剧集）；业务写入全部委托既有 route 与任务
 *   owner；瀑布视图的纯计算在 `canvasViewModel.ts` 与 `canvasWaterfall*.ts`（那些模块不得 import 本文件）。
 * 不变量：
 *   1. 画布是业务行之上的图视图：连线的真实方向只有资产/衍生资产 → 分镜 → 视频轨，`asset_variation`
 *      是展示用的结构边；拖拽建节点由 `/canvas/node` 在一个事务里写业务行、join 行与画布位置。
 *   2. 本地 undo/redo 只回放位置、视口与选择，不合成业务写入的逆操作。
 *   3. 位置、视口、视图偏好与媒体比例共用一个防抖写入器，任何 patch 都不得整体覆盖布局 blob。
 * 被以下测试按源码文本扫描（改注释前先看）：画布目录的
 *   `InfiniteCanvasWaterfall.test.ts`（17 个 mutation 声明各只准出现一次）、
 *   `InfiniteCanvasPreviewNesting.test.ts`（按代码文本切片灯箱与节点层，`CanvasAssetConnectionLabel`
 *   全文件只准出现一次）、`InfiniteCanvasClipWorkspace.test.ts`
 *   （不得出现页面内提示词模板）、`InfiniteCanvasSemanticSnap.test.ts`（键盘 keydown 监听只准出现一次）、
 *   `InfiniteCanvasBatchGeneration.test.ts`，以及 components 与 app 下的
 *   `agentStreamLifecycle.test.ts`、`useAgentConversations.test.ts`、
 *   `progressiveLoading.test.ts`（保留 `activeOnlyQueryRefetchInterval`）、
 *   `resultVisualSystem.test.ts`（Inspector 之后不得出现 result-surface 类名）、`promptEntryPolicy.test.ts`
 *   （单对象提示词只走 `/prompts/generate`）。
 * @see docs/designs/2026-08-12-无限画布瀑布视图.md
 * @see docs/designs/2026-09-11-canvas-workspace-redesign.md
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { MentionTextarea } from "@/components/MentionTextarea";
import { PromptSlotEditor } from "@/components/PromptSlotEditor";
import { StateChip } from "@/components/StateChip";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { api, requestJson } from "@/lib/api";
import {
  acknowledgeEpisodeContinuity,
  submitWithContinuityConfirmation,
} from "@/lib/client/continuityConfirm";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { confirmRegenerate, promptGenerationMode } from "@/lib/client/promptGeneration";
import { regenerateCreditsConfirm } from "@/lib/client/retryPolicy";
import {
  type TaskLike,
  isEquivalentTaskActive,
  latestObjectPromptFailure,
  promptButtonLabel,
  taskButtonState,
} from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  type TaskSubmissionFailure,
  type TaskSubmissionResponse,
  invalidateTaskSubmissionQueries,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { useChat } from "@ai-sdk/react";
import { CanvasNotesSchema, canvasNotePositionKey } from "@muvka/shared";
import type { AssetMentionCatalogItem } from "@muvka/shared/assetMentions";
import { isActiveGenerationState } from "@muvka/shared/enums";
import { DEFAULT_VIDEO_RATIO, assetSheetAspectForType } from "@muvka/shared/projectOptions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DefaultChatTransport } from "ai";
import {
  AlignStartVertical,
  ArrowUp,
  Film,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Maximize,
  Plus,
  Redo2,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Undo2,
  Volume2,
  Wand2,
  X,
} from "lucide-react";
// biome-ignore lint/style/useImportType: the current JSX test transform needs the React runtime value.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CanvasArrangeMenu } from "./CanvasArrangeMenu";
import { CanvasAssetConnectionLabel } from "./CanvasAssetConnectionLabel";
import {
  CanvasCandidateDetails,
  buildMarkEditForm,
  refineEditCandidate,
} from "./CanvasCandidateDetails";
import {
  type CanvasCardData,
  buildCanvasMentionCatalog,
  canvasCardDisplayText,
  canvasMediaFrameClass,
  canvasStructuredPromptView,
  findUnresolvedMentionIds,
  mergeCanvasMentionCatalogs,
} from "./CanvasCard";
import { CanvasConnectPicker } from "./CanvasConnectPicker";
import { CanvasGenerationControls } from "./CanvasGenerationControls";
import { CanvasInspectorPanel } from "./CanvasInspectorPanel";
import { CanvasNoteCard } from "./CanvasNoteCard";
import { CanvasPasteTypePicker, type PasteAssetType } from "./CanvasPasteTypePicker";
import { CanvasShortcutOverlay } from "./CanvasShortcutOverlay";
import { CanvasSnapGuides } from "./CanvasSnapGuides";
import { CanvasToolbar } from "./CanvasToolbar";
import { CanvasWaterfallView } from "./CanvasWaterfallView";
import { nextCandidateId } from "./canvasCandidateCycle";
import { classifyClipboardPayload, pastePlacement } from "./canvasClipboard";
import { CanvasCheckpointSaver, CanvasCommandStack } from "./canvasCommandStack";
import { type ConnectReasonKey, invalidConnectReason } from "./canvasConnectReason";
import {
  CANVAS_NODE_BASE_WIDTH,
  type CanvasCreateNodeKind,
  type CanvasNodeKind,
  canvasEdgePath,
  canvasNodeDimensions,
  compatibleCreateKinds,
  connectionPayload,
  edgeKindColor,
  nodeKindColor,
  nodePortCapabilities,
} from "./canvasGraph";
import { type CanvasDirection, findNearestInDirection } from "./canvasKeyboardNav";
import { createLayoutWriter } from "./canvasLayoutPersistence";
import { resolveLodTier } from "./canvasLod";
import { pruneRatios } from "./canvasMediaRatio";
import { type CanvasSearchResult, searchCanvasNodes } from "./canvasNodeSearch";
import {
  type CanvasPointerSample,
  type DisposeCanvasPointerSession,
  beginCanvasPointerSession,
} from "./canvasPointerSession";
import { resolveRegenerateFlow } from "./canvasRegenerateGate";
import { relationHighlight } from "./canvasRelationHighlight";
import { type ArrangeItem, type ArrangeOp, arrangeSelection } from "./canvasSelectionArrange";
import {
  type NodeBounds,
  type SnapGuide,
  type TimedPointerSample,
  computeSnapGuides,
  resolveEndpointBinding,
} from "./canvasSnapping";
import {
  EDGE_DIM_OPACITY,
  UNGROUPED_SCENE,
  type WaterfallDensity,
  type WaterfallEdgeInput,
  type WaterfallItemKind,
  projectWaterfallItems,
} from "./canvasViewModel";
import { type CanvasViewPrefs, DEFAULT_VIEW_PREFS, parseViewPrefs } from "./canvasViewPreferences";
import {
  bindCanvasWheel,
  centerCanvasOn,
  fitCanvasBounds,
  wheelZoomFactor,
  zoomCanvasAt,
} from "./canvasViewport";
import { focusScaleFor, interpolateView, nodesOutOfView } from "./canvasViewportFocus";
import { groupWaterfallItems } from "./canvasWaterfallGrouping";

type NodeKind = CanvasNodeKind;

interface CanvasNode {
  /** `${prefix}:${refId}`，前缀 as|da|sb|tr|rs|op|gt|gr|nt，与瀑布视图共用同一 id 空间 */
  id: string;
  kind: NodeKind;
  refId: string;
  title: string;
  /** 位置短码（如分镜的「1-2」、轨道的「#3」），以淡色小标签显示在标题前；资产有真名，不带短码 */
  index?: string;
  subtitle?: string;
  prompt: string;
  name: string;
  model?: string | null;
  baseAssetId?: string;
  state: string;
  media: { kind: MediaKind; src: string | null };
  candidates?: MediaCandidate[];
  audioCandidates?: MediaCandidate[];
  assetType?: string;
  /** 分镜台词 + 它的 TTS 产物音频 */
  dialogue?: string;
  audioPath?: string | null;
  audioState?: string;
  /** promo 工作台的交付画幅；旧轨道行不带该字段 */
  aspectRatio?: string | null;
  /** 轨道视图已解析好的画幅来源；老行缺失时这里按同一查找梯子本地解析 */
  aspectSource?: TrackAspectSource | null;
  /** 分镜场次号，供「按场次」自动布局使用 */
  sceneNo?: number;
  /** 稳定创建时间戳，瀑布排序的兜底键 */
  createdAt: number;
  /** 分镜/轨道的生产顺序，瀑布排序的稳定键 */
  orderIndex?: number;

  // ── 视听创作方案节点字段 ───────────────────────────────────────────────────────────
  /** 该节点产物是否带原生音频（H3/Seedance 原生音画）：true = 输出含音轨；
   *  false/undefined = 无音频或旧式音频（TTS/口型）。取自模型模式与部署快照。 */
  hasNativeAudio?: boolean;
  /** operation 节点的子类：prepare | generate | assess | repair | compose | deliver */
  operationKind?: "prepare" | "generate" | "assess" | "repair" | "compose" | "deliver";
  /** gate 节点的子类：material | model | review | quality */
  gateKind?: "material" | "model" | "review" | "quality";
  /** resource 节点的子类：image | video | audio */
  resourceKind?: "image" | "video" | "audio";
  /** 原生音画生成的模型模式：h3_fl2va、h3_ref2va、seedance_text、
   *  seedance_reference、seedance_edit、seedance_extend */
  nativeMode?: string;
  /** 该操作绑定的部署 id（例如 `h3.local.comfy.fl2va`） */
  deploymentId?: string;
  /** 只存在于旧图的节点类型（tts_generation、video_lipsync、独立 voice_binding）——
   *  新图不得创建这些；Legacy: 只为打开旧图保留，旧图清空后连 `canGenerateCanvasNode` 的这层判断一起删。 */
  legacyOnly?: boolean;
}

type LayoutMode = "type" | "scene";

/**
 * 画幅来源角标的取值表：UI 侧的 `resolveTrackAspect` 来源枚举投影。
 * `satisfies` 让增删解析层变成这里的编译期错误，而不是悄悄留着一个过期的标签映射。
 */
export const TRACK_ASPECT_SOURCE_BADGES = {
  request: "canvasAspectSource_request",
  track: "canvasAspectSource_track",
  project: "canvasAspectSource_project",
  default: "canvasAspectSource_default",
} satisfies Record<TrackAspectSource, keyof Dict>;

/** 与 `TRACK_ASPECT_SOURCE_BADGES` 一一对应的查找层级（1 最具体，4 最兜底），
 *  `TrackAspectBadge` 把它渲染成 tooltip 与尾标，`InfiniteCanvasClipWorkspace.test.ts` 按此断言。 */
const TRACK_ASPECT_LOOKUP_DEPTH = {
  request: 1,
  track: 2,
  project: 3,
  default: 4,
} satisfies Record<TrackAspectSource, number>;

/** 轨道的画幅来源角标：显示当前画幅、来源（请求/轨道/项目/默认）与查找层级。 */
export function TrackAspectBadge({
  aspect,
  source,
}: {
  aspect: string;
  source: TrackAspectSource;
}) {
  const { t } = useI18n();
  const depth = TRACK_ASPECT_LOOKUP_DEPTH[source];
  return (
    <span
      data-testid="track-aspect-badge"
      data-aspect-source={source}
      data-aspect-lookup-depth={depth}
      className="chip shrink-0 bg-surface px-1 py-0 text-10 text-fg-muted"
      title={interpolateMessage(t.canvasAspectBadgeTitle, { depth })}
    >
      {aspect} · {t[TRACK_ASPECT_SOURCE_BADGES[source]]} · {depth}
      {t.canvasAspectBadgeDepthUnit}
    </span>
  );
}

type EdgeKind = "storyboard_asset" | "track_storyboard" | "asset_variation";

/** 画布上的一条边；`asset_variation` 是纯展示的结构边，另外两种才是可增删的真实关联。 */
interface Edge {
  id: string;
  /** 上游端点节点 id（资产/衍生/分镜） */
  from: string;
  /** 下游端点节点 id（分镜/轨道） */
  to: string;
  kind: EdgeKind;
  /** 发往 `DELETE /canvas/link` 的请求体，用来删掉这条边；结构性边（资产 → 变体）没有该字段，不可由用户移除 */
  payload?: Record<string, unknown>;
}

/** 画布世界坐标点，单位 px。 */
interface XY {
  x: number;
  y: number;
}

/** 本地历史记录的一帧：只含 UI 状态，不含任何业务数据。 */
interface CanvasLocalState {
  /** 节点 id → 位置，单位 px */
  positions: Record<string, XY>;
  viewport: ViewState;
  /** 选中的节点 id；顺序即最近选中顺序 */
  selection: string[];
}

/** 检查器连接列表里展示的资产信息：由 `resolveAssetConnectionDisplay` 从节点算出。 */
interface AssetConnectionDisplay {
  assetId: string;
  assetKind: "asset" | "derived_asset";
  name: string;
  assetType?: string;
}

/** 放大预览的数据：媒体类型、src 与画框比例（`"16:9"` 这类字符串，不是数值）。 */
interface CanvasLightboxItem {
  kind: MediaKind;
  src: string;
  ratio: string;
}

/** 自动布局的列起点横坐标，单位 px：资产在左、分镜居中、轨道在右，promo 模式再拆出竖屏轨列。 */
const COL_X: Record<"left" | "mid" | "right" | "portrait", number> = {
  left: 40,
  mid: 460,
  right: 780,
  portrait: 1120,
};
/** 自动布局里同一列相邻节点的纵向间距，单位 px。 */
const ROW_GAP = 60;
/** 判定「点击还是拖拽」的屏幕位移阈值，单位 px：小于它就当成点选，不会写位置。 */
const NODE_CLICK_MOVE_THRESHOLD = 4;
/** 本地 undo 栈深度上限；画布历史只在内存里，刷新即丢。 */
const CANVAS_HISTORY_LIMIT = 80;

/** 画布任务轮询：1.5s 一次，但只在返回数据里出现活动生成状态时才真的轮询（active-only），
 *  生成中的按钮态与活动态靠它刷新。 */
const activeCanvasTasksRefetch = activeOnlyQueryRefetchInterval<{ tasks: TaskLike[] }>(
  1500,
  (data) => data?.tasks,
);

/** 节点预览画框比例：资产（clip/audio 除外）与衍生资产用类型自带的画板比例，其余用项目画幅。 */
function nodePreviewRatio(node: CanvasNode, projectRatio: string): string {
  if (node.kind === "asset" && node.assetType !== "clip" && node.assetType !== "audio")
    return assetSheetAspectForType(node.assetType);
  if (node.kind === "derived") return assetSheetAspectForType(null);
  return projectRatio;
}

/** 节点的画布几何（含端口中线），单位 px；`nodePreviewRatio` 决定宽高比。 */
function nodeDimensions(node: CanvasNode, projectRatio: string) {
  if (node.kind === "note") {
    return {
      width: CANVAS_NODE_BASE_WIDTH,
      mediaHeight: 0,
      height: 100,
    };
  }
  return canvasNodeDimensions({
    previewRatio: nodePreviewRatio(node, projectRatio),
    projectRatio,
  });
}

/** `GET /assets?scriptEpisodeId=` 返回的资产行，只留画布用到的字段。 */
interface AssetRow {
  id: string;
  type: string;
  name: string;
  prompt: string;
  generationState: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  /** clip/audio 资产的实际媒体文件路径；图片资产为 null */
  filePath: string | null;
  /** 创建时间戳，瀑布排序的兜底键 */
  createdAt: number;
}
/** 同一响应里的衍生资产行；`kind` 是变体类别（outfit 等）。 */
interface DerivedRow {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  prompt: string;
  generationState: string;
  generatedImagePath: string | null;
  createdAt: number;
}
/** `GET /storyboards?scriptEpisodeId=` 返回的分镜行。 */
interface StoryboardRow {
  id: string;
  sceneNo: number;
  /** 场次内顺序，同响应已按 (episode, sceneNo, order) 升序 */
  order: number;
  visualPrompt: string;
  subtitle: string;
  imagePath: string | null;
  generationState: string;
  audioPath: string | null;
  audioState: string;
}
/** 分镜 → 资产的 join 行；`assetKind` 区分基础资产与衍生资产。 */
interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  assetKind?: string;
  order?: number;
}
/** `GET /tracks?scriptEpisodeId=` 返回的视频轨行。 */
interface TrackRow {
  model?: string | null;
  id: string;
  order: number;
  prompt: string;
  state: string;
  selectedCandidateId: string | null;
  /** 分镜缩略图路径：还没出片时作为卡片的图片兜底 */
  storyboardImagePath: string | null;
  aspectRatio?: string | null;
  aspectSource?: TrackAspectSource | null;
}
/** 媒体候选行（轨道的候选按 trackId 分组，资产的候选按 target 组合并）。 */
interface CandidateRow {
  remoteModel?: string | null;
  remoteProviderId?: string | null;
  generationSnapshotRef?: string | null;
  id: string;
  trackId: string;
  filePath: string | null;
  state: string;
  createdAt?: number;
}
/** 视频轨 → 分镜的 join 行，画布按它画 track_storyboard 边。 */
interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
}

/** 该节点当前是否可提交生成：clip/audio 资产只能当素材，旧图专属类型不允许再生成。 */
function canGenerateCanvasNode(node: CanvasNode): boolean {
  if (node.kind === "asset") return node.assetType !== "clip" && node.assetType !== "audio";
  // 视听创作方案节点只要带 operation 语义就允许提交
  if (node.kind === "operation") return true;
  if (node.legacyOnly) return false;
  return true;
}

/** 节点对应的任务目标（`type` 是 TaskType，`kind`/`id` 是任务上的关联对象），用于查活动任务。 */
function nodeTaskTarget(node: CanvasNode): { type: string; kind: string; id: string } {
  if (node.kind === "asset")
    return { type: "asset_image_generation", kind: "asset", id: node.refId };
  if (node.kind === "derived")
    return { type: "derived_asset_generation", kind: "derived_asset", id: node.refId };
  if (node.kind === "storyboard")
    return { type: "storyboard_image_generation", kind: "storyboard", id: node.refId };
  if (node.kind === "operation") {
    // 带原生音频的生成走 native_av_generation，其余走通用 production_operation
    if (node.operationKind === "generate" && node.hasNativeAudio) {
      return { type: "native_av_generation", kind: "production_operation", id: node.refId };
    }
    return { type: "production_operation", kind: "production_operation", id: node.refId };
  }
  if (node.kind === "resource")
    return { type: "material_prepare", kind: "production_material", id: node.refId };
  if (node.kind === "gate") return { type: "gate_check", kind: "production_gate", id: node.refId };
  return { type: "video_generation", kind: "video_track", id: node.refId };
}

/** 节点是否已有一个在跑或待跑的生成任务：节点自身状态活动，或任务表里有等价任务。 */
function isNodeGenerationTaskActive(tasks: TaskLike[], node: CanvasNode): boolean {
  const target = nodeTaskTarget(node);
  return (
    isActiveGenerationState(node.state) ||
    isEquivalentTaskActive(tasks, {
      type: target.type,
      relatedObject: { kind: target.kind, id: target.id },
    })
  );
}

/**
 * 节点是否有正在跑的提示词生成任务。
 * Legacy: 同时认已退役的 `video_prompt_generation`，仅为让旧任务仍显示进行中；旧任务排空后删掉这一支。
 */
function isObjectPromptTaskActive(tasks: TaskLike[], node: CanvasNode): boolean {
  const kind =
    node.kind === "track" ? "video_track" : node.kind === "derived" ? "derived_asset" : node.kind;
  return (
    isEquivalentTaskActive(tasks, {
      type: "prompt_generation",
      relatedObject: { kind, id: node.refId },
    }) ||
    (node.kind === "track" &&
      isEquivalentTaskActive(tasks, {
        type: "video_prompt_generation",
        relatedObject: { kind: "video_track", id: node.refId },
      }))
  );
}

/** 分镜的配音是否在跑：看分镜行的 `audioState`，或任务表里的 tts_generation。 */
function isStoryboardAudioTaskActive(tasks: TaskLike[], storyboard: CanvasNode): boolean {
  return (
    isActiveGenerationState(storyboard.audioState) ||
    isEquivalentTaskActive(tasks, {
      type: "tts_generation",
      relatedObject: { kind: "storyboard", id: storyboard.refId },
    })
  );
}

/**
 * 组装单对象提示词生成请求，路径固定为 `/prompts/generate`（`prompt_generation` 任务的唯一入口）。
 * 与 mutation 分开写是为了让检查器无法长出一份页面内的提示词模板或绕开任务类型；`mode` 由
 * `promptGenerationMode` 按是否有既有提示词决定 regenerate/generate。
 */
export function buildPromptGenerationRequest(
  projectId: string,
  node: Pick<CanvasNode, "kind" | "refId" | "prompt">,
): {
  path: string;
  init: RequestInit & {
    json: { target: { kind: string; id: string }; mode: "generate" | "regenerate" };
  };
} {
  let kind: string;
  switch (node.kind) {
    case "track":
      kind = "video_track";
      break;
    case "derived":
      kind = "derived_asset";
      break;
    case "operation":
      kind = "production_operation";
      break;
    case "resource":
      kind = "production_material";
      break;
    case "gate":
      kind = "production_gate";
      break;
    default:
      kind = node.kind;
  }
  return {
    path: `/api/projects/${projectId}/prompts/generate`,
    init: {
      method: "POST",
      json: {
        target: { kind, id: node.refId },
        mode: promptGenerationMode(!!node.prompt.trim()),
      },
    },
  };
}

/**
 * 串行提交选中的一批节点，单个请求失败不影响后续节点（复盘：docs/fixlog/2026-09-07-无限画布批量生成部分失败.md）。
 * 已活动或不在 `nodeById` 里的 id 直接跳过；返回按提交顺序收集的失败原因，由调用方决定怎么提示。
 */
export async function runSelectedGeneration<T>(
  selected: Iterable<string>,
  nodeById: ReadonlyMap<string, T>,
  isActive: (node: T) => boolean,
  generateOne: (node: T) => Promise<unknown>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const id of selected) {
    const node = nodeById.get(id);
    if (!node || isActive(node)) continue;
    try {
      await generateOne(node);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

/**
 * 一集剧本的无限画布界面：图表视图与瀑布视图共用同一份节点/边投影与同一批 mutation。
 *
 * 数据来源：五个 react-query key（分镜、资产、轨道、布局、任务），没有 SSE；轮询间隔由
 *   `activeOnlyQueryRefetchInterval` 决定（有活动任务才轮询）。所有业务写入都调既有 route，
 *   画布不新建业务实体，也不直接写库。
 * 状态集合：查询 loading 由页面壳的壳层承担；本组件渲染节点空态与筛选空态；失败经
 *   `operationMessage` 呈现并保留可重试的选中状态。
 * 副作用与清理：卸载时释放进行中的指针会话、把待写的布局 patch 立刻落盘（flush），
 *   避免最后一次拖拽或缩放被防抖计时器吞掉。
 */
export function InfiniteCanvas({
  projectId,
  episodeId,
  ratio,
  promoMode = false,
}: {
  projectId: string;
  episodeId: string;
  ratio: string;
  promoMode?: boolean;
}) {
  const { t } = useI18n();
  const connectReasonText = (reason: ConnectReasonKey) => {
    const key = ["canvasConnectReason", reason.charAt(0).toUpperCase(), reason.slice(1)].join(
      "",
    ) as keyof typeof t;
    return t[key];
  };
  const queryClient = useQueryClient();
  const surfaceRef = useRef<HTMLDivElement>(null);
  // 可平移的 transform 层。拖拽期间直接改它的 transform（按帧节流）而不是每次 pointermove 都
  // setView：整棵节点树（每个节点都带媒体预览）不会每帧重渲染一次，React 状态只在 pointerup 提交。
  const transformRef = useRef<HTMLDivElement>(null);

  // ── 数据查询与节点投影 ────────────────────────────────────────────────────────────
  const ep = `scriptEpisodeId=${episodeId}`;
  const storyboards = useQuery({
    queryKey: ["canvas-storyboards", projectId, episodeId],
    queryFn: () =>
      api<{
        storyboards: StoryboardRow[];
        storyboardAssets: StoryboardAssetLink[];
        mediaCandidates: MediaCandidate[];
      }>(`/api/projects/${projectId}/storyboards?${ep}`),
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const assetsQ = useQuery({
    queryKey: ["canvas-assets", projectId, episodeId],
    queryFn: () =>
      api<{ assets: AssetRow[]; derivedAssets: DerivedRow[]; mediaCandidates: MediaCandidate[] }>(
        `/api/projects/${projectId}/assets?${ep}`,
      ),
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const tracksQ = useQuery({
    queryKey: ["canvas-tracks", projectId, episodeId],
    queryFn: () =>
      api<{
        tracks: TrackRow[];
        candidates: CandidateRow[];
        trackStoryboards: TrackStoryboardLink[];
      }>(`/api/projects/${projectId}/tracks?${ep}`),
    refetchInterval: activeOnlyQueryRefetchInterval(4000),
  });
  const layoutQ = useQuery({
    queryKey: ["canvas-layout", projectId, episodeId],
    queryFn: () =>
      api<{
        layout: {
          positions?: Record<string, XY>;
          viewport?: ViewState;
          view?: unknown;
          mediaRatios?: Record<string, number>;
          notes?: unknown;
        };
      }>(`/api/projects/${projectId}/canvas/${episodeId}`),
  });
  const tasksQ = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: activeCanvasTasksRefetch,
  });
  const taskRows = tasksQ.data?.tasks ?? [];

  // 分镜可以挂接其他集的资产：本集清单之外的资产名取项目资产只读摘要（不带候选），只在确有缺口时才请求。
  const episodeMentionCatalog = useMemo(
    () => buildCanvasMentionCatalog(assetsQ.data?.assets ?? [], assetsQ.data?.derivedAssets ?? []),
    [assetsQ.data],
  );
  const unresolvedMentionIds = findUnresolvedMentionIds(
    (storyboards.data?.storyboards ?? []).map((s) => s.visualPrompt ?? ""),
    episodeMentionCatalog,
  );
  const projectAssetsQ = useQuery({
    queryKey: ["canvas-project-asset-names", projectId, unresolvedMentionIds.join(",")],
    queryFn: () =>
      api<{ assets: AssetRow[]; derivedAssets?: DerivedRow[] }>(
        `/api/projects/${projectId}/assets?view=summary`,
      ),
    enabled: unresolvedMentionIds.length > 0,
    staleTime: 0,
  });
  const mentionCatalog = useMemo(
    () =>
      mergeCanvasMentionCatalogs(
        episodeMentionCatalog,
        buildCanvasMentionCatalog(
          projectAssetsQ.data?.assets ?? [],
          projectAssetsQ.data?.derivedAssets ?? [],
        ),
      ),
    [episodeMentionCatalog, projectAssetsQ.data],
  );

  // 节点与边都是查询结果的投影：这里新增的字段只影响画布显示，不会写回服务端。
  const { nodes, edges } = useMemo(() => {
    const nodes: CanvasNode[] = [];
    const candidateById = new Map<string, CandidateRow>();
    for (const c of tracksQ.data?.candidates ?? []) candidateById.set(c.id, c);
    const assetCandidates = groupMediaCandidates(assetsQ.data?.mediaCandidates ?? []);
    const storyboardCandidates = groupMediaCandidates(storyboards.data?.mediaCandidates ?? []);
    for (const a of assetsQ.data?.assets ?? []) {
      nodes.push({
        id: `as:${a.id}`,
        kind: "asset",
        refId: a.id,
        title: a.name,
        subtitle: a.type,
        prompt: a.prompt,
        name: a.name,
        state: a.generationState,
        assetType: a.type,
        media: {
          kind: a.type === "clip" ? "video" : a.type === "audio" ? "audio" : "image",
          src:
            a.type === "clip" || a.type === "audio"
              ? a.filePath
              : (a.generatedImagePath ?? a.referenceImagePath),
        },
        candidates: assetCandidates.get(`asset:${a.id}:image`) ?? [],
        createdAt: a.createdAt,
      });
    }
    for (const d of assetsQ.data?.derivedAssets ?? []) {
      nodes.push({
        id: `da:${d.id}`,
        kind: "derived",
        refId: d.id,
        title: d.name,
        subtitle: d.kind,
        prompt: d.prompt,
        name: d.name,
        baseAssetId: d.baseAssetId,
        state: d.generationState,
        media: { kind: "image", src: d.generatedImagePath },
        candidates: assetCandidates.get(`derived_asset:${d.id}:image`) ?? [],
        createdAt: d.createdAt,
      });
    }
    for (const s of storyboards.data?.storyboards ?? []) {
      const sbIndex = `${s.sceneNo}-${s.order + 1}`;
      const desc = s.visualPrompt?.trim() || s.subtitle?.trim();
      // 展示文本只用于卡片标题与提示：资产标记换成名称、镜头枚举本地化；`prompt` 与存储保持原文（F-139）。
      const displayDesc = desc ? canvasCardDisplayText(desc, mentionCatalog, t) : desc;
      const displayPrompt = s.visualPrompt
        ? canvasCardDisplayText(s.visualPrompt, mentionCatalog, t)
        : s.visualPrompt;
      const sbName = desc
        ? interpolateMessage(t.canvasStoryboardNodeWithDesc, { index: sbIndex, desc })
        : interpolateMessage(t.canvasStoryboardNodeName, { index: sbIndex });
      const sbTitle = displayDesc
        ? interpolateMessage(t.canvasStoryboardNodeWithDesc, { index: sbIndex, desc: displayDesc })
        : sbName;
      nodes.push({
        id: `sb:${s.id}`,
        kind: "storyboard",
        refId: s.id,
        title: sbTitle,
        index: sbIndex,
        subtitle: displayPrompt,
        prompt: s.visualPrompt,
        name: sbName,
        state: s.generationState,
        media: { kind: "image", src: s.imagePath },
        candidates: storyboardCandidates.get(`storyboard:${s.id}:image`) ?? [],
        audioCandidates: storyboardCandidates.get(`storyboard:${s.id}:audio`) ?? [],
        dialogue: s.subtitle,
        audioPath: s.audioPath,
        audioState: s.audioState,
        sceneNo: s.sceneNo,
        createdAt: 0,
        orderIndex: s.order,
      });
    }
    for (const tr of tracksQ.data?.tracks ?? []) {
      const cand = tr.selectedCandidateId ? candidateById.get(tr.selectedCandidateId) : undefined;
      const trackCandidates = (tracksQ.data?.candidates ?? [])
        .filter((candidate) => candidate.trackId === tr.id)
        .map((candidate) => ({ ...candidate, selected: tr.selectedCandidateId === candidate.id }));
      const trIndex = `#${tr.order + 1}`;
      const trDesc = tr.prompt?.trim();
      const trName = trDesc
        ? interpolateMessage(t.canvasTrackNodeWithDesc, { index: trIndex, desc: trDesc })
        : interpolateMessage(t.canvasTrackNodeName, { index: trIndex });
      nodes.push({
        id: `tr:${tr.id}`,
        kind: "track",
        refId: tr.id,
        title: trName,
        index: trIndex,
        subtitle: tr.prompt,
        prompt: tr.prompt,
        name: trName,
        state: tr.state,
        model: tr.model,
        aspectRatio: tr.aspectRatio,
        aspectSource: tr.aspectSource,
        media: cand?.filePath
          ? { kind: "video", src: cand.filePath }
          : { kind: "image", src: tr.storyboardImagePath },
        candidates: trackCandidates,
        createdAt: 0,
        orderIndex: tr.order,
      });
    }

    const notesParsed = CanvasNotesSchema.safeParse(layoutQ.data?.layout?.notes);
    if (
      !notesParsed.success &&
      layoutQ.data?.layout?.notes !== undefined &&
      layoutQ.data?.layout?.notes !== null
    ) {
      console.warn("failed to parse canvas notes", notesParsed.error);
    }
    const parsedNotes = notesParsed.success ? notesParsed.data : [];
    for (const n of parsedNotes) {
      nodes.push({
        id: canvasNotePositionKey(n.id),
        kind: "note",
        refId: n.id,
        title: n.text,
        name: n.text,
        prompt: n.text,
        state: "ready",
        media: { kind: "image", src: null },
        createdAt: n.createdAt,
      });
    }

    const edges: Edge[] = [];
    const ids = new Set(nodes.map((n) => n.id));
    for (const l of storyboards.data?.storyboardAssets ?? []) {
      const assetKind = l.assetKind === "derived_asset" ? "derived_asset" : "asset";
      const from = `${assetKind === "derived_asset" ? "da" : "as"}:${l.assetId}`;
      const to = `sb:${l.storyboardId}`;
      if (ids.has(from) && ids.has(to))
        edges.push({
          id: `${from}->${to}`,
          from,
          to,
          kind: "storyboard_asset",
          payload: {
            type: "storyboard_asset",
            storyboardId: l.storyboardId,
            assetId: l.assetId,
            assetKind,
          },
        });
    }
    for (const l of tracksQ.data?.trackStoryboards ?? []) {
      const from = `sb:${l.storyboardId}`;
      const to = `tr:${l.videoTrackId}`;
      if (ids.has(from) && ids.has(to))
        edges.push({
          id: `${from}->${to}`,
          from,
          to,
          kind: "track_storyboard",
          payload: {
            type: "track_storyboard",
            videoTrackId: l.videoTrackId,
            storyboardId: l.storyboardId,
          },
        });
    }
    // 基础资产 → 变体的结构边：只用来画虚线，不由用户增删，删变体即消失。
    for (const d of assetsQ.data?.derivedAssets ?? []) {
      const from = `as:${d.baseAssetId}`;
      const to = `da:${d.id}`;
      if (ids.has(from) && ids.has(to))
        edges.push({ id: `${from}~>${to}`, from, to, kind: "asset_variation" });
    }

    return { nodes, edges };
  }, [
    assetsQ.data,
    storyboards.data,
    tracksQ.data,
    layoutQ.data?.layout?.notes,
    mentionCatalog,
    t,
  ]);

  const [layoutMode, setLayoutMode] = useState<LayoutMode>("type");
  /** 自动布局算出的位置；用户拖过的节点由 `overrides` 覆盖，再存到服务端后由 `saved` 接管。 */
  const autoPos = useMemo(
    () => computeAutoLayout(nodes, edges, ratio, layoutMode, promoMode),
    [nodes, edges, ratio, layoutMode, promoMode],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  /** 服务端已保存的位置（按剧集）。 */
  const saved = layoutQ.data?.layout?.positions ?? {};
  /** 本次会话内改过、还没被服务端回读确认的位置，优先级高于 `saved`，保证拖完不回跳。 */
  const [overrides, setOverrides] = useState<Record<string, XY>>({});
  /** 节点位置的三级回落：本次会话改动 → 服务端已保存 → 自动布局 → 左上角兜底。 */
  const posOf = useCallback(
    (id: string): XY => overrides[id] ?? saved[id] ?? autoPos[id] ?? { x: 40, y: 40 },
    [overrides, saved, autoPos],
  );

  // ── 视口 ───────────────────────────────────────────────────────────────────
  const [view, setView] = useState<ViewState>({ x: 0, y: 0, scale: 1 });
  /** 视口的实时镜像：指针事件里读 ref 才能拿到最新值，不必把 handler 重建在每次 view 变化上。 */
  const viewRef = useRef(view);
  viewRef.current = view;
  /** 屏幕坐标 → 世界坐标（`screen = world * scale + (x, y)` 的逆），单位 px。 */
  const screenToWorld = useCallback((clientX: number, clientY: number): XY => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    const left = rect?.left ?? 0;
    const top = rect?.top ?? 0;
    return { x: (clientX - left - v.x) / v.scale, y: (clientY - top - v.y) / v.scale };
  }, []);

  // ── 选择与本地历史 ──────────────────────────────────────────────────────────────
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectedList = useMemo(() => [...selected], [selected]);
  /** 只选了一个节点时它就是检查器的对象；多选时不显示检查器。 */
  const soleNode = selectedList.length === 1 ? nodeById.get(selectedList[0] ?? "") : undefined;
  const historyRef = useRef<CanvasCommandStack<CanvasLocalState> | null>(null);
  const [, refreshHistory] = useState(0);
  /** 把当前 UI 状态收成一帧历史记录；默认值是「已保存位置 + 本次改动」的并集。 */
  const localState = useCallback(
    (positions = { ...saved, ...overrides }, viewport = viewRef.current, selection = selected) => ({
      positions,
      viewport,
      selection: [...selection],
    }),
    [saved, overrides, selected],
  );
  if (!historyRef.current) {
    historyRef.current = new CanvasCommandStack(localState(), CANVAS_HISTORY_LIMIT);
  }
  const history = historyRef.current;
  /** 历史帧落到实时状态；`refreshHistory` 只为让依赖 canUndo/canRedo 的按钮重渲染。 */
  const applyLocalState = useCallback((state: CanvasLocalState) => {
    setOverrides(state.positions);
    viewRef.current = state.viewport;
    setView(state.viewport);
    setSelected(new Set(state.selection));
    refreshHistory((value) => value + 1);
  }, []);
  const recordLocalState = useCallback(
    (before: CanvasLocalState, after: CanvasLocalState, mergeKey?: string) => {
      const next = historyRef.current?.record({ before, after, mergeKey }) ?? after;
      applyLocalState(next);
      return next;
    },
    [applyLocalState],
  );
  /** 关掉的检查器节点 id；只在「用户主动关掉当前单选项」时记录，换选即重置。 */
  const [closedInspector, setClosedInspector] = useState<string | null>(null);
  /** 每个节点在生成控件里临时选的模型；缺省时回落到节点自身带的 `model`。 */
  const [nodeModels, setNodeModels] = useState<Record<string, string | null>>({});
  /** 每个节点在提示词生成里临时选的写作模型。 */
  const [authoringModels, setAuthoringModels] = useState<Record<string, string | null>>({});
  /** 检查器里改过但还没保存的提示词/名称草稿，按节点 id 存；生成前会先落盘。 */
  const drafts = useRef<Record<string, { prompt: string; name: string }>>({});
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    nodeId: string | null;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  /** 左上角操作错误条的文案；null = 无错误。 */
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  /** 只从服务端播种一次本地状态；后续 refetch 不得覆盖用户正在编辑的位置与视口。 */
  const seeded = useRef(false);

  // ── 视图偏好、筛选与媒体比例 ─────────────────────────────────────────────────────────
  // 视图偏好与位置/视口共用同一个布局 blob，也共用同一个串行防抖写入器
  // （canvasLayoutPersistence.ts），因此位置 patch 与偏好 patch 不会互相覆盖。
  // 场次/类型/关键词筛选刻意不持久化：它们是一次浏览的临时上下文。
  const [viewPrefs, setViewPrefsState] = useState<CanvasViewPrefs>(() => parseViewPrefs(undefined));
  const [mediaRatios, setMediaRatios] = useState<Record<string, number>>({});
  const [filterScenes, setFilterScenes] = useState<number[] | null>(null);
  const [filterKinds, setFilterKinds] = useState<CanvasNodeKind[] | null>(null);
  const [keyword, setKeyword] = useState("");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [waterfallResetKey, setWaterfallResetKey] = useState(0);

  /** 视图偏好与媒体比例的写入口：所有偏好写入都排进同一个防抖写入器（409 冲突由它重读重试一次）。 */
  const viewWriterRef = useRef<ReturnType<typeof createLayoutWriter> | null>(null);
  /** 当前仍在用的媒体 src；写入前据此剪掉已失效的比例记录，blob 不会无限膨胀。 */
  const liveMediaSrcKeysRef = useRef<string[]>([]);
  if (!viewWriterRef.current) {
    viewWriterRef.current = createLayoutWriter({
      read: async () => {
        const result = await api<{ layout: Record<string, unknown> }>(
          `/api/projects/${projectId}/canvas/${episodeId}`,
        );
        return result.layout ?? {};
      },
      write: async (blob) => {
        try {
          await api(`/api/projects/${projectId}/canvas/${episodeId}`, {
            method: "PUT",
            json: { layout: blob },
          });
          return { ok: true };
        } catch (error) {
          const conflict = error instanceof Error && error.message === "version_conflict";
          return { ok: false, conflict };
        }
      },
      liveMediaRatioKeys: () => liveMediaSrcKeysRef.current,
      onError: () => setOperationMessage(t.canvasLayoutSaveFailed),
    });
  }
  const persistViewPatch = useCallback((patch: Record<string, unknown>) => {
    viewWriterRef.current?.queue(patch);
  }, []);

  /** 首次拿到布局后播种：位置、视口、视图偏好与媒体比例只在这时从服务端读一次。 */
  useEffect(() => {
    if (!seeded.current && layoutQ.data) {
      const initial = localState(
        layoutQ.data.layout?.positions ?? {},
        layoutQ.data.layout?.viewport ?? viewRef.current,
        new Set(),
      );
      historyRef.current?.reset(initial);
      applyLocalState(initial);
      setViewPrefsState(parseViewPrefs(layoutQ.data.layout));
      setMediaRatios(layoutQ.data.layout?.mediaRatios ?? {});
      seeded.current = true;
    }
  }, [applyLocalState, layoutQ.data, localState]);

  const setViewMode = useCallback(
    (mode: CanvasViewPrefs["mode"]) => {
      setViewPrefsState((prev) => {
        const next = { ...prev, mode };
        persistViewPatch({ view: next });
        return next;
      });
    },
    [persistViewPatch],
  );
  const setDensity = useCallback(
    (density: WaterfallDensity) => {
      setViewPrefsState((prev) => {
        const next = { ...prev, density };
        persistViewPatch({ view: next });
        return next;
      });
    },
    [persistViewPatch],
  );
  const setInspectorWidth = useCallback(
    (inspectorWidth: number) => {
      setViewPrefsState((prev) => {
        const next = { ...prev, inspectorWidth };
        persistViewPatch({ view: next });
        return next;
      });
    },
    [persistViewPatch],
  );
  const onRatiosLearned = useCallback(
    (patch: Record<string, number>) => {
      setMediaRatios((prev) => {
        const next = { ...prev, ...patch };
        persistViewPatch({ mediaRatios: pruneRatios(next, liveMediaSrcKeysRef.current) });
        return next;
      });
    },
    [persistViewPatch],
  );

  // ── 瀑布投影 ─────────────────────────────────────────────────────────────────
  // 节点与边不离开本文件：瀑布模块只收到 `canvasViewModel.ts` 的纯数据契约。
  const waterfallItems = useMemo(
    () =>
      projectWaterfallItems(
        nodes
          .filter(
            (n): n is typeof n & { kind: WaterfallItemKind } =>
              n.kind === "asset" ||
              n.kind === "derived" ||
              n.kind === "storyboard" ||
              n.kind === "track",
          )
          .map((n) => ({
            id: n.id,
            kind: n.kind,
            baseAssetId: n.baseAssetId,
            sceneNo: n.sceneNo,
            order: n.orderIndex,
            createdAt: n.createdAt,
            name: n.name,
            title: n.title,
            subtitle: n.subtitle,
            prompt: n.prompt,
            assetType: n.assetType,
          })),
        ratio,
      ),
    [nodes, ratio],
  );
  const waterfallEdges = useMemo<WaterfallEdgeInput[]>(
    () => edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
    [edges],
  );
  const waterfallFilter = useMemo(
    () => ({
      scenes: filterScenes,
      kinds: filterKinds
        ? filterKinds.filter(
            (k): k is WaterfallItemKind =>
              k === "asset" || k === "derived" || k === "storyboard" || k === "track",
          )
        : null,
      keyword,
    }),
    [filterScenes, filterKinds, keyword],
  );
  const waterfallGroups = useMemo(
    () => groupWaterfallItems(waterfallItems, waterfallEdges, waterfallFilter),
    [waterfallItems, waterfallEdges, waterfallFilter],
  );
  const hasActiveFilter = filterScenes !== null || filterKinds !== null || keyword.trim() !== "";
  const reuseCountById = useMemo(() => {
    const map = new Map<string, number>();
    for (const group of waterfallGroups)
      for (const [id, count] of group.reuseCount) map.set(id, count);
    return map;
  }, [waterfallGroups]);
  const placeholderRatioById = useMemo(
    () => new Map(waterfallItems.map((item) => [item.id, item.placeholderRatio])),
    [waterfallItems],
  );
  // 有筛选时被隐藏的节点在图视图里同样不渲染，但框选、键盘导航、拖拽、fitView 包围盒
  // 仍基于完整节点集：筛选只影响渲染，交互语义不变（designs/2026-08-12-无限画布瀑布视图.md 的取舍条目）。
  const visibleWaterfallIds = useMemo(() => {
    if (!hasActiveFilter) return null;
    const ids = new Set<string>();
    for (const group of waterfallGroups) for (const item of group.items) ids.add(item.id);
    return ids;
  }, [waterfallGroups, hasActiveFilter]);
  const graphNodes = useMemo(
    () => (visibleWaterfallIds ? nodes.filter((n) => visibleWaterfallIds.has(n.id)) : nodes),
    [nodes, visibleWaterfallIds],
  );
  const graphEdges = useMemo(
    () =>
      visibleWaterfallIds
        ? edges.filter((e) => visibleWaterfallIds.has(e.from) && visibleWaterfallIds.has(e.to))
        : edges,
    [edges, visibleWaterfallIds],
  );

  // ── 布局持久化 ────────────────────────────────────────────────────────────────
  /** 位置/视口的防抖计时器与待写帧；600ms 的静默窗口与写入器默认延迟一致。 */
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<CanvasLocalState | null>(null);
  /** 串行保存：每帧写入都和产生它的历史检查点绑定；写入被拒时回滚到上一个已接受的检查点，
   *  失败的写入不会变成可撤销的事实（409 冲突由写入器自己重读重试一次）。 */
  const saverRef = useRef<CanvasCheckpointSaver<CanvasLocalState> | null>(null);
  if (!saverRef.current) {
    saverRef.current = new CanvasCheckpointSaver(
      history,
      async (state) => {
        viewWriterRef.current?.queue({ positions: state.positions, viewport: state.viewport });
        await viewWriterRef.current?.flush();
      },
      (accepted) => {
        applyLocalState(accepted);
        setOperationMessage(t.canvasLayoutSaveFailed);
      },
      () => {
        setOperationMessage((message) => (message === t.canvasLayoutSaveFailed ? null : message));
        refreshHistory((value) => value + 1);
      },
    );
  }
  /** 立刻把待写的帧交给保存器；卸载与切换剧集前调用，避免防抖窗口内的改动丢失。 */
  const flushPersist = useCallback(() => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    const pending = pendingSave.current;
    pendingSave.current = null;
    if (pending) void saverRef.current?.enqueue(pending);
  }, []);
  /** 记录一帧待保存状态并重置防抖计时；连续拖拽期间只写最后一帧。 */
  const persist = useCallback(
    (state: CanvasLocalState) => {
      pendingSave.current = state;
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flushPersist, 600);
    },
    [flushPersist],
  );

  // ── 指针交互状态 ───────────────────────────────────────────────────────────────
  /** 正在拉连线的源节点 id；非 null 时画跟随指针的预览线。 */
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  /** 拉线预览线的终点（世界坐标）。 */
  const [pointer, setPointer] = useState<XY | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [shortcutOpen, setShortcutOpen] = useState(false);
  /** 框选矩形（世界坐标的两个对角）；非 null 时渲染选框。 */
  const [marquee, setMarquee] = useState<{ a: XY; b: XY } | null>(null);
  const [lightbox, setLightbox] = useState<CanvasLightboxItem | null>(null);
  /** 指针下的连线落点（节点 id）；放 pointerup 时读，所以放 ref 不进 state。 */
  const inputTargetRef = useRef<string | null>(null);
  /** 连线落点的合法性三态：合法/非法/未判定，非法时带原因文案。 */
  const [connectTarget, setConnectTarget] = useState<{
    id: string;
    valid: boolean;
    reason: ReturnType<typeof invalidConnectReason>;
  } | null>(null);
  /** 拖线落到空白处弹出的「建关联节点」菜单及其锚点（`screen` 是表面内坐标，用于定位菜单）。 */
  const [createMenu, setCreateMenu] = useState<{
    sourceId: string;
    point: XY;
    screen: XY;
  } | null>(null);
  /** 当前进行中的指针会话（拖拽/平移/连线）；同一时刻只允许一个。 */
  const activePointerSession = useRef<DisposeCanvasPointerSession | null>(null);

  /** 卸载清理：结束进行中的指针会话，并把位置与偏好两份待写数据都刷出去。 */
  useEffect(
    () => () => {
      activePointerSession.current?.();
      activePointerSession.current = null;
      flushPersist();
      void viewWriterRef.current?.flush().catch(() => {});
    },
    [flushPersist],
  );

  /** 开一次指针会话；新会话会先结束旧的（重复按下不会留下两个监听）。 */
  const beginPointerSession = (
    event: React.PointerEvent<HTMLElement>,
    handlers: {
      onMove: (event: CanvasPointerSample) => void;
      onFinish: (event: CanvasPointerSample) => void;
      onCancel: () => void;
    },
  ) => {
    activePointerSession.current?.(true);
    const clearActive = () => {
      if (activePointerSession.current === dispose) activePointerSession.current = null;
    };
    const dispose = beginCanvasPointerSession({
      target: event.currentTarget,
      pointerId: event.pointerId,
      onMove: handlers.onMove,
      onFinish: (finishEvent) => {
        clearActive();
        handlers.onFinish(finishEvent);
      },
      onCancel: () => {
        clearActive();
        handlers.onCancel();
      },
    });
    activePointerSession.current = dispose;
  };

  /** 记录一帧「视口变化」并持久化（缩放按钮、fitView 等离散操作走这里）。 */
  const setAndPersistView = useCallback(
    (next: ViewState) => {
      const state = recordLocalState(localState(), localState({ ...saved, ...overrides }, next));
      persist(state);
    },
    [recordLocalState, localState, saved, overrides, persist],
  );

  /** 空白处按下：左键平移画布；Shift+左键改画框选，判据是位移是否超过点击阈值。 */
  const startPan = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    if (transitionRafRef.current) {
      cancelAnimationFrame(transitionRafRef.current);
      transitionRafRef.current = null;
      setAndPersistView(viewRef.current);
    }
    setCreateMenu(null);
    setContextMenu(null);
    // Shift+拖拽画框选，不平移。
    if (e.shiftKey) {
      const start = screenToWorld(e.clientX, e.clientY);
      const beforeSelection = localState();
      setSelected(new Set());
      beginPointerSession(e, {
        onMove: (ev) => setMarquee({ a: start, b: screenToWorld(ev.clientX, ev.clientY) }),
        onFinish: (ev) => {
          const end = screenToWorld(ev.clientX, ev.clientY);
          const minX = Math.min(start.x, end.x);
          const maxX = Math.max(start.x, end.x);
          const minY = Math.min(start.y, end.y);
          const maxY = Math.max(start.y, end.y);
          const hit = new Set<string>();
          for (const n of nodes) {
            const p = posOf(n.id);
            const dimensions = nodeDimensions(n, ratio);
            if (
              p.x + dimensions.width >= minX &&
              p.x <= maxX &&
              p.y + dimensions.height >= minY &&
              p.y <= maxY
            )
              hit.add(n.id);
          }
          recordLocalState(beforeSelection, localState(undefined, undefined, hit));
          setMarquee(null);
        },
        onCancel: () => setMarquee(null),
      });
      return;
    }
    const start = { x: e.clientX, y: e.clientY };
    const base = { ...viewRef.current };
    const beforePan = localState();
    let panMoved = false;
    let last = base;
    let frame = 0;
    // 平移期间直接写 transform、按帧合并：每帧触发 setView 会让整棵节点树（每张卡片带媒体预览）
    // 每帧重渲染一次。React 状态只在 pointerup 提交一帧。
    const paint = () => {
      frame = 0;
      const el = transformRef.current;
      if (el) el.style.transform = `translate(${last.x}px, ${last.y}px) scale(${last.scale})`;
    };
    /** 收尾：撤销未执行的帧，把最终视口写入历史与持久化；没超过阈值时视为点击空白，清空选择。 */
    const finishPan = () => {
      if (frame) cancelAnimationFrame(frame);
      const state = recordLocalState(
        beforePan,
        localState({ ...saved, ...overrides }, last, panMoved ? selected : new Set()),
      );
      persist(state);
    };
    beginPointerSession(e, {
      onMove: (ev) => {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= NODE_CLICK_MOVE_THRESHOLD)
          panMoved = true;
        last = {
          ...base,
          x: base.x + (ev.clientX - start.x),
          y: base.y + (ev.clientY - start.y),
        };
        if (!frame) frame = requestAnimationFrame(paint);
      },
      onFinish: finishPan,
      onCancel: () => {
        panMoved = true;
        finishPan();
      },
    });
  };

  /** 节点的包围盒（位置 + 当前比例下的几何），供吸附与命中判断使用，单位 px。 */
  const boundsAt = useCallback(
    (node: CanvasNode, position: XY): NodeBounds => {
      const dimensions = nodeDimensions(node, ratio);
      return {
        id: node.id,
        x: position.x,
        y: position.y,
        width: dimensions.width,
        height: dimensions.height,
      };
    },
    [ratio],
  );

  /**
   * 节点按下：超过 `NODE_CLICK_MOVE_THRESHOLD` 才算拖拽，否则在 pointerup 时按点击处理。
   * 拖拽要处理三件事——多选整组位移、语义吸附、以及拖到别的节点上时建连线；
   * 点是按钮/输入框等控件时直接放行，让控件拿到事件（内容不可拖）。
   */
  const startDrag = (e: React.PointerEvent<HTMLDivElement>, id: string) => {
    e.stopPropagation();
    if (e.button !== 0 || !e.isPrimary) return;
    const control = (e.target as Element).closest(
      "button, input, textarea, select, a, [role='button'], [contenteditable='true']",
    );
    if (control && control !== e.currentTarget) return;
    setCreateMenu(null);
    const modifier = e.shiftKey || e.metaKey || e.ctrlKey;
    // 抓住的是当前多选里的一员就整组拖动；带修饰键时只切换这一张的选中态。
    const group = !modifier && selected.has(id) && selected.size > 1 ? [...selected] : [id];
    const startScreen = { x: e.clientX, y: e.clientY };
    const startWorld = screenToWorld(e.clientX, e.clientY);
    const origins = new Map(group.map((nid) => [nid, posOf(nid)]));
    const latest = new Map(origins);
    const beforeDrag = localState();
    /** 只有单节点拖拽才吸附：多选整组位移时吸附会把相对位置拽散。 */
    const snapEligible = group.length === 1;
    let lastScreen = startScreen;
    let moved = false;
    /** 未超过阈值：按点击处理（带修饰键则切换该节点选中态，否则单选它）。 */
    const finishClick = () => {
      setClosedInspector(null);
      if (modifier) {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        recordLocalState(beforeDrag, localState(undefined, undefined, next));
        return;
      }
      recordLocalState(beforeDrag, localState(undefined, undefined, new Set([id])));
    };
    /** 拖拽收尾：先落位置，再看落点是否压在别的节点上——压上了就试着建连线，
      建不成（方向非法）时把原因显示出来，位置改动照常保留。 */
    const finishDrag = () => {
      if (!moved) {
        finishClick();
        setSnapGuides([]);
        return;
      }
      const merged = { ...beforeDrag.positions };
      for (const [nid, pos] of latest) merged[nid] = pos;
      setSnapGuides([]);
      const targetElement = document
        .elementFromPoint(lastScreen.x, lastScreen.y)
        ?.closest<HTMLElement>("[data-canvas-node]");
      const targetId = targetElement?.dataset.canvasNode;
      if (snapEligible && targetId && targetId !== id && tryLink(id, targetId) === false) {
        const from = nodeById.get(id);
        const to = nodeById.get(targetId);
        const reason = from && to ? invalidConnectReason(from.kind, to.kind) : null;
        if (reason) setOperationMessage(connectReasonText(reason));
      }
      const state = recordLocalState(beforeDrag, localState(merged));
      persist(state);
    };
    beginPointerSession(e, {
      onMove: (ev) => {
        lastScreen = { x: ev.clientX, y: ev.clientY };
        const screenDx = ev.clientX - startScreen.x;
        const screenDy = ev.clientY - startScreen.y;
        if (!moved && Math.hypot(screenDx, screenDy) < NODE_CLICK_MOVE_THRESHOLD) return;
        moved = true;
        const w = screenToWorld(ev.clientX, ev.clientY);
        const dx = w.x - startWorld.x;
        const dy = w.y - startWorld.y;
        setOverrides((p) => {
          const next = { ...p };
          for (const [nid, origin] of origins) {
            let pos = { x: origin.x + dx, y: origin.y + dy };
            if (snapEligible && !("altKey" in ev && ev.altKey)) {
              const draggedNode = nodeById.get(nid);
              if (draggedNode) {
                const guides = computeSnapGuides(
                  boundsAt(draggedNode, pos),
                  nodes
                    .filter((other) => other.id !== nid)
                    .map((other) => boundsAt(other, posOf(other.id))),
                  viewRef.current.scale,
                );
                setSnapGuides(guides);
                const snapped = guides[0]?.snapPosition;
                if (snapped) pos = snapped;
              }
            }
            next[nid] = pos;
            latest.set(nid, pos);
          }
          return next;
        });
      },
      onFinish: finishDrag,
      onCancel: () => {
        setSnapGuides([]);
        if (moved) {
          // 指针被系统抢走（如触控手势）时只回滚位置，不写历史。
          setOverrides(beforeDrag.positions);
        }
      },
    });
  };

  /**
   * 输出端口按下：拉一条到目标的连线；落点为空时弹「建关联节点」菜单。
   * 采样点只保留最近 4 个，交给 `resolveEndpointBinding` 按指针速度决定预览线端点：
   * 拖得快且没按 Alt 时吸附到目标端口中心，否则停在指针位置。
   */
  const startConnect = (e: React.PointerEvent<HTMLButtonElement>, id: string) => {
    e.stopPropagation();
    if (e.button !== 0 || !e.isPrimary) return;
    setCreateMenu(null);
    setConnectTarget(null);
    setConnectFrom(id);
    setPointer(screenToWorld(e.clientX, e.clientY));
    const samples: TimedPointerSample[] = [
      {
        pointerId: e.pointerId,
        clientX: e.clientX,
        clientY: e.clientY,
        ...screenToWorld(e.clientX, e.clientY),
        t: performance.now(),
      },
    ];
    const clearConnection = () => {
      setConnectFrom(null);
      setPointer(null);
      inputTargetRef.current = null;
      setConnectTarget(null);
    };
    beginPointerSession(e, {
      onMove: (ev) => {
        const world = screenToWorld(ev.clientX, ev.clientY);
        samples.push({
          pointerId: ev.pointerId,
          clientX: ev.clientX,
          clientY: ev.clientY,
          ...world,
          t: performance.now(),
        });
        if (samples.length > 4) samples.shift();
        setPointer(world);
        const input = document
          .elementFromPoint(ev.clientX, ev.clientY)
          ?.closest<HTMLElement>("[data-canvas-input]");
        const targetId = input?.dataset.canvasInput ?? null;
        inputTargetRef.current = targetId;
        const from = nodeById.get(id);
        const to = targetId ? nodeById.get(targetId) : undefined;
        const reason = from && to ? invalidConnectReason(from.kind, to.kind) : null;
        setConnectTarget(
          targetId
            ? {
                id: targetId,
                valid: Boolean(from && to && connectionPayload(from, to)),
                reason,
              }
            : null,
        );
      },
      onFinish: (ev) => {
        const target = inputTargetRef.current;
        const targetNode = target ? nodeById.get(target) : undefined;
        const targetPosition = targetNode ? posOf(targetNode.id) : null;
        if (targetNode && targetPosition) {
          const dimensions = nodeDimensions(targetNode, ratio);
          const binding = resolveEndpointBinding(samples, e.altKey, {
            id: targetNode.id,
            x: targetPosition.x + dimensions.width / 2,
            y: targetPosition.y + dimensions.height / 2,
          });
          if (binding) setPointer(binding.point);
        }
        if (target && target !== id && tryLink(id, target)) {
          setCreateMenu(null);
        } else if (!target) {
          const source = nodeById.get(id);
          const options = source ? compatibleCreateKinds(source.kind) : [];
          const rect = surfaceRef.current?.getBoundingClientRect();
          if (options.length > 0 && rect) {
            setCreateMenu({
              sourceId: id,
              point: screenToWorld(ev.clientX, ev.clientY),
              screen: {
                x: Math.max(8, Math.min(rect.width - 232, ev.clientX - rect.left + 12)),
                y: Math.max(8, Math.min(rect.height - 180, ev.clientY - rect.top - 20)),
              },
            });
          }
        }
        clearConnection();
      },
      onCancel: clearConnection,
    });
  };

  /** 右键菜单开着时监听「点外面」与 Esc：用捕获阶段，任何子元素上的 stopPropagation 都拦不住。 */
  useEffect(() => {
    if (!contextMenu) return;
    contextMenuRef.current?.focus();
    const close = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) setContextMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setContextMenu(null);
      }
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [contextMenu]);
  /** 滚轮缩放处理放在 ref 里：`bindCanvasWheel` 只在视图模式变化时重挂监听，回调总能读到最新实现。 */
  const wheelHandlerRef = useRef<(event: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (event) => {
    if (transitionRafRef.current) {
      cancelAnimationFrame(transitionRafRef.current);
      transitionRafRef.current = null;
    }
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextMenu(null);
    const next = zoomCanvasAt(
      viewRef.current,
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      wheelZoomFactor(event.deltaY, event.deltaMode, rect.height),
    );
    // mergeKey 让一串滚轮事件在历史里合成一步，撤销时不会一格一格退。
    const state = recordLocalState(localState(), localState(undefined, next), "viewport:wheel");
    persist(state);
  };
  /** 只在图视图挂滚轮监听：瀑布视图要保留原生页面滚动。 */
  useEffect(() => {
    if (viewPrefs.mode !== "graph" || !surfaceRef.current) return;
    return bindCanvasWheel(surfaceRef.current, (event) => wheelHandlerRef.current(event));
  }, [viewPrefs.mode]);
  /** 贴合当前渲染的节点（含筛选后的可见集）；量不到表面尺寸时按 800×600 兜底。 */
  const fitView = () => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    setAndPersistView(
      fitCanvasBounds(
        graphNodes.map((node) => boundsAt(node, posOf(node.id))),
        rect?.width ?? 800,
        rect?.height ?? 600,
      ),
    );
  };
  /** 以视口中心为锚点缩放（工具栏的 +/−、100% 按钮）。 */
  const zoomCenter = (factor: number) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (rect)
      setAndPersistView(
        zoomCanvasAt(viewRef.current, { x: rect.width / 2, y: rect.height / 2 }, factor),
      );
  };

  // ── 自动布局：切换排布方式 / 整理 ─────────────────────────────────────────────────────
  /** 切换 type/scene 排布并立即落位：`overrides` 优先级高于服务端位置，所以排布当场可见。 */
  const arrange = (mode: LayoutMode) => {
    setLayoutMode(mode);
    const pos = computeAutoLayout(nodes, edges, ratio, mode, promoMode);
    setOverrides(pos);
    const state = recordLocalState(localState(), localState({ ...saved, ...pos }));
    persist(state);
  };

  /** 选区排列（D-1105）：只改变选中节点的位置，作为单步本地撤销并持久化。 */
  const arrangeSelected = useCallback(
    (op: ArrangeOp) => {
      const selectedNodes = selectedList
        .map((id) => nodeById.get(id))
        .filter((n): n is CanvasNode => Boolean(n));
      if (selectedNodes.length === 0) return;
      const items: ArrangeItem[] = selectedNodes.map((n) => {
        const b = boundsAt(n, posOf(n.id));
        return { id: n.id, x: b.x, y: b.y, w: b.width, h: b.height };
      });
      const result = arrangeSelection(items, op);
      if (!result || Object.keys(result).length === 0) return;
      const nextOverrides = { ...overrides, ...result };
      setOverrides(nextOverrides);
      const before = localState();
      const after = localState({ ...saved, ...nextOverrides });
      recordLocalState(before, after);
      persist(after);
    },
    [
      selectedList,
      nodeById,
      boundsAt,
      posOf,
      overrides,
      localState,
      saved,
      recordLocalState,
      persist,
    ],
  );

  /** 业务写入成功后的统一失效：三个画布查询 + 任务提交查询（含任务列表与布局备注）。 */
  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["canvas-storyboards", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-assets", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-tracks", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-layout", projectId, episodeId] });
    invalidateTaskSubmissionQueries(queryClient, projectId);
  }, [projectId, episodeId, queryClient]);

  // ── 视口平滑过渡与「返回节点」（D-1107） ──────────────────────────────────────────
  const transitionRafRef = useRef<number | null>(null);

  const animateViewTo = useCallback(
    (target: ViewState) => {
      if (transitionRafRef.current) {
        cancelAnimationFrame(transitionRafRef.current);
        transitionRafRef.current = null;
      }
      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (prefersReducedMotion) {
        setAndPersistView(target);
        return;
      }

      const start = { ...viewRef.current };
      const startTime = performance.now();
      const duration = 250;

      const step = (now: number) => {
        const elapsed = now - startTime;
        const progress = Math.min(1, elapsed / duration);
        const tVal = progress < 0.5 ? 2 * progress * progress : -1 + (4 - 2 * progress) * progress;
        const current = interpolateView(start, target, tVal);
        viewRef.current = current;
        if (transformRef.current) {
          transformRef.current.style.transform = `translate(${current.x}px, ${current.y}px) scale(${current.scale})`;
        }
        if (progress < 1) {
          transitionRafRef.current = requestAnimationFrame(step);
        } else {
          transitionRafRef.current = null;
          setAndPersistView(target);
        }
      };
      transitionRafRef.current = requestAnimationFrame(step);
    },
    [setAndPersistView],
  );

  const [isOutOfView, setIsOutOfView] = useState(false);

  const checkNodesOutOfView = useCallback(() => {
    if (viewPrefs.mode !== "graph" || graphNodes.length === 0) {
      setIsOutOfView(false);
      return;
    }
    const bounds = graphNodes.map((n) => boundsAt(n, posOf(n.id)));
    const surface = {
      width: surfaceRef.current?.clientWidth ?? 800,
      height: surfaceRef.current?.clientHeight ?? 600,
    };
    setIsOutOfView(nodesOutOfView(bounds, viewRef.current, surface));
  }, [viewPrefs.mode, graphNodes, boundsAt, posOf]);

  useEffect(() => {
    checkNodesOutOfView();
  }, [checkNodesOutOfView]);

  const onBackToNodes = useCallback(() => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || graphNodes.length === 0) return;
    const target = fitCanvasBounds(
      graphNodes.map((n) => boundsAt(n, posOf(n.id))),
      rect.width,
      rect.height,
    );
    animateViewTo(target);
  }, [graphNodes, boundsAt, posOf, animateViewTo]);

  // ── 节点搜索定位（D-1106） ────────────────────────────────────────────────────────
  const kindLabel = useCallback(
    (k: CanvasNodeKind) => {
      const map: Record<CanvasNodeKind, string> = {
        asset: t.canvasKindAsset,
        derived: t.canvasKindDerived,
        storyboard: t.canvasKindStoryboard,
        track: t.canvasKindTrack,
        resource: t.canvasKindResource,
        operation: t.canvasKindOperation,
        gate: t.canvasKindGate,
        group: t.canvasKindGroup,
        note: t.canvasKindNote,
      };
      return map[k] ?? k;
    },
    [t],
  );

  const searchResults = useMemo(() => {
    if (viewPrefs.mode !== "graph" || !keyword.trim()) return [];
    return searchCanvasNodes(graphNodes, keyword, kindLabel, (id) =>
      nodeById.get(id)?.kind === "note" ? nodeById.get(id)?.prompt : undefined,
    );
  }, [viewPrefs.mode, keyword, graphNodes, kindLabel, nodeById]);

  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const focusTimerRef = useRef<NodeJS.Timeout | null>(null);

  const onSelectSearchResult = useCallback(
    (result: CanvasSearchResult) => {
      const node = nodeById.get(result.nodeId);
      if (!node) return;
      setSelected(new Set([result.nodeId]));
      const b = boundsAt(node, posOf(node.id));
      const surface = {
        width: surfaceRef.current?.clientWidth ?? 800,
        height: surfaceRef.current?.clientHeight ?? 600,
      };
      const targetScale = focusScaleFor(viewRef.current.scale);
      const targetView = centerCanvasOn(b, surface, targetScale);

      const before = localState();
      const after = { ...before, selected: [result.nodeId], viewport: targetView };
      recordLocalState(before, after);

      animateViewTo(targetView);

      setFocusedNodeId(result.nodeId);
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => {
        setFocusedNodeId(null);
      }, 1200);

      setKeyword("");
    },
    [nodeById, boundsAt, posOf, localState, recordLocalState, animateViewTo],
  );

  // ── 画布粘贴与拖放分发（D-1104 / D-1101） ─────────────────────────────────────────
  const [pastePickerState, setPastePickerState] = useState<{
    anchor: XY;
    items: { file: File; pos: XY }[];
  } | null>(null);
  const [uploadingPlaceholders, setUploadingPlaceholders] = useState<
    { id: string; x: number; y: number; name: string }[]
  >([]);
  const lastPointerWorldRef = useRef<XY>({ x: 100, y: 100 });

  const executeMediaUploads = useCallback(
    async (items: { file: File; pos: XY }[], assetType?: PasteAssetType) => {
      for (const item of items) {
        const placeholderId = `uploading:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
        setUploadingPlaceholders((prev) => [
          ...prev,
          { id: placeholderId, x: item.pos.x, y: item.pos.y, name: item.file.name },
        ]);
        try {
          const form = new FormData();
          form.set("episodeId", episodeId);
          form.set("file", item.file);
          form.set("x", String(Math.round(item.pos.x)));
          form.set("y", String(Math.round(item.pos.y)));
          if (assetType) form.set("assetType", assetType);
          const baseName = item.file.name.replace(/\.[^/.]+$/, "");
          form.set("baseName", baseName);

          const res = await fetch(`/api/projects/${projectId}/canvas/paste`, {
            method: "POST",
            body: form,
          });
          if (!res.ok) {
            const data = (await res.json().catch(() => ({}))) as { error?: string };
            const errorReason =
              data.error === "unsupported_mime" ? t.canvasPasteUnsupported : t.canvasPasteFailed;
            useFeedbackStore.getState().notify({
              tone: "error",
              message: errorReason,
              mergeKey: "canvas-paste",
            });
          } else {
            invalidate();
          }
        } catch {
          useFeedbackStore.getState().notify({
            tone: "error",
            message: t.canvasPasteFailed,
            mergeKey: "canvas-paste",
          });
        } finally {
          setUploadingPlaceholders((prev) => prev.filter((p) => p.id !== placeholderId));
        }
      }
    },
    [projectId, episodeId, invalidate, t],
  );

  const handleDropOrPaste = useCallback(
    async (dataTransfer: DataTransfer | null, clientPos?: XY) => {
      const files: File[] = [];
      if (dataTransfer?.files) {
        for (let i = 0; i < dataTransfer.files.length; i++) {
          const f = dataTransfer.files.item(i);
          if (f) files.push(f);
        }
      }
      const text = dataTransfer?.getData("text/plain") ?? null;
      const fileMetas = files.map((f, i) => ({
        index: i,
        name: f.name,
        type: f.type,
        size: f.size,
      }));

      const { actions, rejections } = classifyClipboardPayload({ files: fileMetas, text });

      if (rejections.length > 0) {
        const rejectionMessages: string[] = [];
        for (const r of rejections) {
          if (r.kind === "too_many_files") {
            rejectionMessages.push(
              interpolateMessage(t.canvasPasteTooMany, { limit: String(r.limit) }),
            );
          } else if (r.kind === "file_too_large") {
            rejectionMessages.push(
              interpolateMessage(t.canvasPasteTooLarge, {
                limit: `${Math.round(r.limitBytes / (1024 * 1024))}MB`,
              }),
            );
          } else if (r.kind === "unsupported_type") {
            rejectionMessages.push(t.canvasPasteUnsupported);
          } else if (r.kind === "note_too_long") {
            rejectionMessages.push(
              interpolateMessage(t.canvasNoteTooLong, { limit: String(r.limitChars) }),
            );
          }
        }
        if (rejectionMessages.length > 0) {
          useFeedbackStore.getState().notify({
            tone: "error",
            message: [...new Set(rejectionMessages)].join("；"),
            mergeKey: "canvas-paste",
          });
        }
      }

      if (actions.length === 0) return;

      const worldPos = clientPos
        ? screenToWorld(clientPos.x, clientPos.y)
        : lastPointerWorldRef.current;
      const sizes = actions.map(() => ({ w: CANVAS_NODE_BASE_WIDTH, h: 100 }));
      const positions = pastePlacement(worldPos, sizes);

      const imageItems: { file: File; pos: XY }[] = [];
      const nonImageItems: { file: File; pos: XY }[] = [];

      for (let i = 0; i < actions.length; i++) {
        const action = actions[i];
        const pos = positions[i];
        if (!action || !pos) continue;
        if (action.kind === "note") {
          try {
            await api(`/api/projects/${projectId}/canvas/${episodeId}/notes`, {
              method: "POST",
              json: { text: action.text, position: pos },
            });
            invalidate();
          } catch {
            useFeedbackStore.getState().notify({
              tone: "error",
              message: t.canvasPasteFailed,
              mergeKey: "canvas-paste",
            });
          }
        } else if (action.kind === "media") {
          const file = files[action.fileIndex];
          if (file) {
            if (action.mediaKind === "image") {
              imageItems.push({ file, pos });
            } else {
              nonImageItems.push({ file, pos });
            }
          }
        }
      }

      if (nonImageItems.length > 0) {
        void executeMediaUploads(nonImageItems);
      }

      if (imageItems.length > 0) {
        const anchorScreen = clientPos ?? {
          x: worldPos.x * viewRef.current.scale + viewRef.current.x,
          y: worldPos.y * viewRef.current.scale + viewRef.current.y,
        };
        setPastePickerState({ anchor: anchorScreen, items: imageItems });
      }
    },
    [screenToWorld, projectId, episodeId, invalidate, executeMediaUploads, t],
  );

  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        target?.isContentEditable ||
        target?.closest("input, textarea, [contenteditable='true']")
      ) {
        return;
      }
      e.preventDefault();
      void handleDropOrPaste(e.clipboardData);
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [handleDropOrPaste]);

  // ── 动作：画布上全部 mutation 的 owner ────────────────────────────────────────────
  /** 保存检查器编辑：按节点类型 PATCH 对应的业务行；分镜只写 `visualPrompt`，轨道只写 `prompt`。 */
  const savePrompt = useMutation({
    mutationFn: (input: { node: CanvasNode; prompt: string; name: string }) => {
      const { node, prompt, name } = input;
      if (node.kind === "asset")
        return api(`/api/projects/${projectId}/assets/${node.refId}`, {
          method: "PATCH",
          json: { prompt, name },
        });
      if (node.kind === "derived")
        return api(`/api/projects/${projectId}/assets/derived/${node.refId}`, {
          method: "PATCH",
          json: { prompt, name },
        });
      if (node.kind === "storyboard")
        return api(`/api/projects/${projectId}/storyboards/${node.refId}`, {
          method: "PATCH",
          json: { visualPrompt: prompt },
        });
      if (node.kind === "operation")
        return api(`/api/projects/${projectId}/operations/${node.refId}`, {
          method: "PATCH",
          json: { prompt, name },
        });
      if (node.kind === "resource")
        return api(`/api/projects/${projectId}/materials/${node.refId}`, {
          method: "PATCH",
          json: { prompt, name },
        });
      return api(`/api/projects/${projectId}/tracks/${node.refId}`, {
        method: "PATCH",
        json: { prompt },
      });
    },
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  /**
   * 资产 / 派生资产节点的生成提交，返回准入失败项（无失败返回空数组）。
   *
   * 用 `requestJson` 读 409 体，而不是让 `api()` 把它压成一个不点名的 code——连贯性确认要靠失败项里的
   * `details.episodeId` 定位要写确认记忆的分集。其余失败照旧抛出，交给画布左上角的错误条。
   */
  const submitAssetGenerate = useCallback(
    async (node: CanvasNode, confirmed: boolean): Promise<TaskSubmissionFailure[]> => {
      const result = await requestJson<
        TaskSubmissionResponse,
        { error?: string; failures?: TaskSubmissionFailure[] }
      >(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json:
          node.kind === "derived"
            ? {
                assetIds: [],
                derivedAssetIds: [node.refId],
                model: nodeModels[node.id] ?? null,
                confirmed,
              }
            : { assetIds: [node.refId], model: nodeModels[node.id] ?? null, confirmed },
      });
      if (result.ok) return [];
      const { failure } = result;
      if (failure.status === 0) throw new Error("network_unreachable");
      if (failure.status === 409 && failure.body?.failures?.length) return failure.body.failures;
      throw new Error(failure.body?.error ?? `request_failed_${failure.status}`);
    },
    [projectId, nodeModels],
  );

  /** 提交单个节点的生成：先把检查器草稿落盘（保证生成用的是最新提示词），再按类型走对应 route。 */
  const generateOne = useCallback(
    async (node: CanvasNode) => {
      if (!canGenerateCanvasNode(node)) return;
      const draft = drafts.current[node.id];
      if (draft) {
        await savePrompt.mutateAsync({ node, ...draft });
        delete drafts.current[node.id];
      }
      if (node.kind === "storyboard")
        return api(`/api/projects/${projectId}/storyboards/generate`, {
          method: "POST",
          json: { storyboardIds: [node.refId], model: nodeModels[node.id] ?? null },
        });
      if (node.kind === "track")
        return api(`/api/projects/${projectId}/tracks/generate`, {
          method: "POST",
          json: { trackIds: [node.refId], model: nodeModels[node.id] ?? null },
        });
      // 视听创作方案：operation 与 resource 节点各有自己的提交入口
      if (node.kind === "operation") {
        if (node.hasNativeAudio) {
          return api(`/api/projects/${projectId}/operations/native-av`, {
            method: "POST",
            json: {
              operationId: node.refId,
              model: nodeModels[node.id] ?? null,
              mode: node.nativeMode ?? null,
              deploymentId: node.deploymentId ?? null,
            },
          });
        }
        return api(`/api/projects/${projectId}/operations/generate`, {
          method: "POST",
          json: {
            operationId: node.refId,
            model: nodeModels[node.id] ?? null,
          },
        });
      }
      if (node.kind === "resource")
        return api(`/api/projects/${projectId}/materials/prepare`, {
          method: "POST",
          json: { materialId: node.refId },
        });
      if (node.kind === "gate")
        return api(`/api/projects/${projectId}/gates/check`, {
          method: "POST",
          json: { gateId: node.refId },
        });
      // 资产 / 派生资产要过连续性准入：准入可能要求用户确认，所以先提交一次，需要确认时弹框，
      // 确认后带 `confirmed: true` 重提一次并落确认记忆；取消或仍被拦就把失败抛给错误条。
      const { failures } = await submitWithContinuityConfirmation(
        (confirmed) => submitAssetGenerate(node, confirmed),
        confirm,
        {
          dictionary: t,
          message: t.continuityConfirmBody,
          confirmLabel: t.continuityConfirmGenerate,
        },
        (episodeId) => void acknowledgeEpisodeContinuity(projectId, episodeId),
      );
      const unresolved = failures[0];
      if (unresolved) throw new Error(unresolved.code ?? "continuity_unavailable");
    },
    [projectId, nodeModels, savePrompt.mutateAsync, confirm, t, submitAssetGenerate],
  );

  /** 单节点生成；`onSuccess` 失效查询，失败把服务端 code 翻成文案。 */
  const generate = useMutation({
    mutationFn: generateOne,
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  /** 批量生成：串行提交，只把第一个失败抛给错误条，其余失败不阻塞后续节点（见 `runSelectedGeneration`）。 */
  const generateSelected = useMutation({
    mutationFn: async () => {
      const failures = await runSelectedGeneration(
        selected,
        nodeById,
        (node) => !canGenerateCanvasNode(node) || isNodeGenerationTaskActive(taskRows, node),
        generateOne,
      );
      if (failures.length > 0) throw failures[0];
    },
    onSettled: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  // 判断「已有产物」：轨道要求真有了视频（分镜图只是兜底首帧），其余节点有媒体 src 即算。
  const nodeHasResult = (node: CanvasNode) =>
    node.kind === "track" ? node.media.kind === "video" && !!node.media.src : !!node.media.src;
  // 覆盖已有产物前先确认，和删除守卫同一口径；首次生成直接提交。
  const regenerateFlow = resolveRegenerateFlow(undefined);
  /** 覆盖确认：含视频轨时按产品语义写明会再次消耗积分（`retryPolicy`），其余沿用通用覆盖提示。 */
  const overwriteConfirm = (nodes: CanvasNode[]) =>
    nodes.some((node) => node.kind === "track")
      ? regenerateCreditsConfirm(t)
      : { message: t.regenerateConfirm };
  /** 单节点生成的统一入口：不可生成、已有活动任务或正在提交时直接忽略。 */
  const runGenerate = async (node: CanvasNode) => {
    if (
      !canGenerateCanvasNode(node) ||
      isNodeGenerationTaskActive(taskRows, node) ||
      generate.isPending
    )
      return;
    if (
      regenerateFlow === "legacy-confirm" &&
      nodeHasResult(node) &&
      !(await confirm(overwriteConfirm([node])))
    )
      return;
    generate.mutate(node);
  };
  /** 批量生成入口：只要有一张会被覆盖就先确认一次。 */
  const runGenerateSelected = async () => {
    const overwrites = selectedGeneratableNodes.filter(nodeHasResult);
    if (overwrites.length > 0 && !(await confirm(overwriteConfirm(overwrites)))) return;
    generateSelected.mutate();
  };

  /** 生成提示词：请求体只加写作模型，模板、风格与参考闭包都在服务端，画布不持有模板。 */
  const generatePrompt = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const request = buildPromptGenerationRequest(projectId, node);
      return api(request.path, {
        ...request.init,
        json: { ...request.init.json, authoringModel: authoringModels[node.id] ?? null },
      });
    },
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const runGeneratePrompt = async (node: CanvasNode) => {
    const draft = drafts.current[node.id];
    if (draft) {
      try {
        await savePrompt.mutateAsync({ node, ...draft });
        delete drafts.current[node.id];
      } catch {
        return;
      }
    }
    if (!(await confirmRegenerate(!!node.prompt.trim(), () => confirm(t.regenerateConfirm))))
      return;
    generatePrompt.mutate(node);
  };

  /** 分镜配音（TTS）：入参是分镜行 id，服务端按 `tts_generation` 建任务。 */
  const generateAudio = useMutation({
    mutationFn: (storyboardRefId: string) =>
      api(`/api/projects/${projectId}/storyboards/tts`, {
        method: "POST",
        json: { storyboardIds: [storyboardRefId] },
      }),
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  /** 选中一张图片候选（资产/衍生/分镜共用同一 PATCH）；成功顺手清掉旧错误条。 */
  const selectMediaCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  /** 选中视频候选：写在轨道行的 `selectedCandidateId` 上，与图片候选的入口不同。 */
  const selectVideoCandidate = useMutation({
    mutationFn: (input: { trackId: string; candidateId: string }) =>
      api(`/api/projects/${projectId}/tracks/${input.trackId}`, {
        method: "PATCH",
        json: { selectedCandidateId: input.candidateId },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  /**
   * 指令改图：投给选中候选的精修路由（标记重绘、无标记文件），模型取该节点选的生成模型。
   * 入队即返回，不改节点状态；进行中由任务列表投影，成品作为新候选出现。
   */
  const editImage = useMutation({
    mutationFn: (input: { kind: NodeKind; id: string; candidateId: string; instruction: string }) =>
      api(`/api/projects/${projectId}/media-candidates/${input.candidateId}/refine`, {
        method: "POST",
        body: buildMarkEditForm(
          input.instruction,
          nodeModels[
            `${input.kind === "asset" ? "as" : input.kind === "derived" ? "da" : "sb"}:${input.id}`
          ] ?? null,
        ),
      }),
    onSuccess: invalidate,
  });

  // ── Agent 命令条：对当前选中节点驱动项目 Agent ──────────────────────────────────────────
  const agentConversations = useAgentConversations(projectId, 1);
  /** 本轮对话的会话 id；取消时要带着它发 DELETE，服务端据此停掉正确的 turn。 */
  const agentRunningSessionIdRef = useRef<string | null>(null);
  const agentChat = useChat({
    transport: new DefaultChatTransport({ api: `/api/projects/${projectId}/agent/stream` }),
    onFinish: () => {
      agentRunningSessionIdRef.current = null;
      invalidate();
      queryClient.invalidateQueries({ queryKey: ["agent-history", projectId] });
      agentConversations.invalidateConversations();
    },
    onError: () => {
      agentRunningSessionIdRef.current = null;
    },
  });
  /** 取消：先请服务端停掉该会话的 turn，再停本地流；顺序反了服务端会继续跑到结束。 */
  const cancelAgentTurn = useCallback(() => {
    const sessionId = agentRunningSessionIdRef.current;
    if (sessionId) {
      api(`/api/projects/${projectId}/agent/stream?sessionId=${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
    agentChat.stop();
  }, [agentChat.stop, projectId]);
  const [agentInput, setAgentInput] = useState("");
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentStarting, setAgentStarting] = useState(false);
  const agentBusy =
    agentStarting || agentChat.status === "submitted" || agentChat.status === "streaming";
  /** 把画布上下文（剧集 + 选中节点）拼进用户消息，让共享的项目 Agent 知道要改哪些节点；
   *  会话 id 由 `ensureActiveSession` 保证存在，提交与取消都必须带上它。 */
  const askAgent = async () => {
    const text = agentInput.trim();
    if (!text || agentBusy) return;
    const ctx: string[] = [`episode ${episodeId}`];
    if (selected.size > 0) {
      ctx.push(
        `selected: ${[...selected]
          .map((id) => {
            const n = nodeById.get(id);
            return n ? `${n.kind} "${n.name}" (id ${n.refId})` : id;
          })
          .join("; ")}`,
      );
    }
    setAgentStarting(true);
    try {
      const sessionId = await agentConversations.ensureActiveSession();
      agentRunningSessionIdRef.current = sessionId;
      await agentChat.sendMessage(
        { text: `[Canvas context — ${ctx.join("; ")}]\n\n${text}` },
        { body: { sessionId } },
      );
      setAgentInput("");
      setAgentOpen(true);
    } catch {
      agentRunningSessionIdRef.current = null;
    } finally {
      setAgentStarting(false);
    }
  };
  const lastAssistant = [...agentChat.messages].reverse().find((m) => m.role === "assistant");
  const lastAssistantText = lastAssistant?.parts
    .filter((part): part is Extract<(typeof lastAssistant.parts)[number], { type: "text" }> => {
      return part.type === "text";
    })
    .map((part) => part.text)
    .join("");

  /** 新建资产：失败走全局反馈条（`mergeKey` 去重，连续重试只留一条）。 */
  const createAsset = useMutation({
    mutationFn: (input: { type: string; name: string; prompt: string }) =>
      api(`/api/projects/${projectId}/assets`, {
        method: "POST",
        json: { ...input, scriptEpisodeId: episodeId },
      }),
    onSuccess: invalidate,
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateAsset;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "canvas-create-asset" });
    },
  });

  /** 新建一行分镜；服务端落库后立即把它投到视频轨，画布只需失效查询。 */
  const createStoryboard = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/storyboards`, {
        method: "POST",
        json: { scriptEpisodeId: episodeId },
      }),
    onSuccess: invalidate,
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToCreateStoryboard;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "canvas-create-storyboard" });
    },
  });

  /**
   * 从拖线落点建新节点：服务端在一个事务里写业务行、join 行与画布位置，并回传本次新增的位置表。
   * 这里直接把位置并入 `overrides`，不等 refetch，新节点立刻出现在落点而不是自动布局的位置。
   */
  const createConnectedNode = useMutation({
    mutationFn: (input: {
      sourceId: string;
      nodeType: CanvasCreateNodeKind;
      position: XY;
      name?: string;
      variationKind?: string;
    }) => {
      const source = nodeById.get(input.sourceId);
      if (!source || source.kind === "track") throw new Error("invalid_canvas_source");
      return api<{
        nodeId: string;
        nodeKind: CanvasCreateNodeKind;
        positions: Record<string, XY>;
      }>(`/api/projects/${projectId}/canvas/node`, {
        method: "POST",
        json: {
          episodeId,
          source: { kind: source.kind, id: source.refId },
          nodeType: input.nodeType,
          position: input.position,
          name: input.name,
          variationKind: input.variationKind,
        },
      });
    },
    onSuccess: (result) => {
      setOverrides((current) => ({ ...current, ...result.positions }));
      setCreateMenu(null);
      invalidate();
    },
  });

  /** 从基础资产派生一张变体（衍生资产），参考图由服务端沿用基资产。 */
  const addDerived = useMutation({
    mutationFn: (input: { baseId: string; kind: string; name: string; prompt: string }) =>
      api(`/api/projects/${projectId}/assets/${input.baseId}/derive`, {
        method: "POST",
        json: { kind: input.kind, name: input.name, prompt: input.prompt },
      }),
    onSuccess: invalidate,
  });

  /** 把变体的参考图重新同步回基资产当前版本（基资产换图后变体不会自动跟）。 */
  const resyncVariation = useMutation({
    mutationFn: (derivedRefId: string) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedRefId}`, {
        method: "PATCH",
        json: { resyncReference: true },
      }),
    onSuccess: invalidate,
  });

  /** 把变体提升为独立的基础资产。 */
  const promoteVariation = useMutation({
    mutationFn: (derivedRefId: string) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedRefId}/promote`, { method: "POST" }),
    onSuccess: invalidate,
  });

  /** 建关联：body 由 `connectionPayload` 生成，方向合法性在调用前已判定。 */
  const link = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "POST", json: body }),
    onSuccess: invalidate,
  });

  /** 删关联：同一个 route 的 DELETE。 */
  const unlink = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "DELETE", json: body }),
    onSuccess: invalidate,
  });

  /**
   * 删除节点：没有批量入口，只能逐个 DELETE（服务端各自连带清 join 行与候选、先取消活动任务）；
   * 中途失败会停在失败的那个节点，剩余选中保留给用户重试。
   */
  const deleteNodes = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        const node = nodeById.get(id);
        if (node) {
          if (node.kind === "note") {
            await api(`/api/projects/${projectId}/canvas/${episodeId}/notes/${node.refId}`, {
              method: "DELETE",
            });
          } else {
            await api(`/api/projects/${projectId}/canvas/node`, {
              method: "DELETE",
              json: { kind: node.kind, id: node.refId },
            });
          }
        }
      }
    },
    onSuccess: () => {
      setSelected(new Set());
      invalidate();
    },
    onError: (error) => {
      const message = error instanceof Error ? error.message : t.failedToDeleteNodes;
      useFeedbackStore
        .getState()
        .notify({ tone: "error", message, mergeKey: "canvas-delete-nodes" });
      // 保留剩余选中，用户可以直接重试失败的那些。
    },
  });

  /** 删除入口（工具栏/右键/Delete 键共用）：先确认，再逐个删。 */
  const removeSelected = useCallback(async () => {
    if (selected.size === 0) return;
    const isSingleNote = selected.size === 1 && soleNode?.kind === "note";
    if (
      !(await confirm({
        title: isSingleNote ? t.delete : t.deleteCanvasNodesTitle,
        message: isSingleNote
          ? t.canvasNoteDeleteConfirm
          : `${t.deleteCanvasNodesBody}\n${t.selectedCount}: ${selected.size}`,
        confirmLabel: t.delete,
        destructive: true,
      }))
    )
      return;
    deleteNodes.mutate([...selected]);
  }, [
    selected,
    soleNode,
    confirm,
    deleteNodes,
    t.delete,
    t.deleteCanvasNodesBody,
    t.deleteCanvasNodesTitle,
    t.canvasNoteDeleteConfirm,
    t.selectedCount,
  ]);

  /** 试建一条连线：方向非法（`connectionPayload` 返回 null）时返回 false，由调用方解释原因。 */
  function tryLink(fromId: string, toId: string): boolean {
    const from = nodeById.get(fromId);
    const to = nodeById.get(toId);
    if (!from || !to) return false;
    const payload = connectionPayload(from, to);
    if (!payload) return false;
    link.mutate(payload);
    return true;
  }

  /** 撤销：从本地栈取上一帧，落到实时状态并持久化（只回放位置/视口/选择）。 */
  const undoCanvas = useCallback(() => {
    const state = historyRef.current?.undo();
    if (!state) return;
    applyLocalState(state);
    persist(state);
  }, [applyLocalState, persist]);
  /** 重做：本地栈里的下一帧。 */
  const redoCanvas = useCallback(() => {
    const state = historyRef.current?.redo();
    if (!state) return;
    applyLocalState(state);
    persist(state);
  }, [applyLocalState, persist]);

  // ── 键盘快捷键 ────────────────────────────────────────────────────────────────
  // 本地撤销/重做不给业务写入造逆操作；Delete/Backspace 仍走确认后的服务端删除。
  // 画布快捷键只有这一个 owner；输入类控件保留浏览器原生按键行为（先判 tag 再处理）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && createMenu) {
        setCreateMenu(null);
        return;
      }
      if (e.key === "Escape" && lightbox) {
        setLightbox(null);
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable)
        return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redoCanvas();
        else undoCanvas();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redoCanvas();
        return;
      }
      if (e.key === "Escape" && shortcutOpen) {
        setShortcutOpen(false);
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        setShortcutOpen((open) => !open);
        return;
      }
      const directions: Record<string, CanvasDirection> = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: "left",
        ArrowRight: "right",
      };
      const direction = directions[e.key];
      // 方向键只在单选时移动选中：多个选中时不知道该以谁为基准。
      if (direction && selected.size === 1) {
        const currentId = selectedList[0];
        const currentNode = currentId ? nodeById.get(currentId) : undefined;
        if (currentNode) {
          const currentPosition = posOf(currentNode.id);
          const currentDimensions = nodeDimensions(currentNode, ratio);
          const nextId = findNearestInDirection(
            {
              id: currentNode.id,
              x: currentPosition.x + currentDimensions.width / 2,
              y: currentPosition.y + currentDimensions.height / 2,
            },
            nodes.map((node) => {
              const position = posOf(node.id);
              const dimensions = nodeDimensions(node, ratio);
              return {
                id: node.id,
                x: position.x + dimensions.width / 2,
                y: position.y + dimensions.height / 2,
              };
            }),
            direction,
          );
          if (nextId) {
            e.preventDefault();
            setSelected(new Set([nextId]));
          }
        }
        return;
      }
      // Tab / Shift+Tab 在单节点的成功候选之间循环，循环即「切换选中产物」。
      if (e.key === "Tab" && soleNode) {
        const candidates = (soleNode.candidates ?? []).filter(
          (candidate) => candidate.state === "succeeded" && !!candidate.filePath,
        );
        const currentId = candidates.find((candidate) => candidate.selected)?.id;
        const nextId = nextCandidateId(candidates, currentId, e.shiftKey ? -1 : 1);
        if (nextId) {
          e.preventDefault();
          if (soleNode.kind === "track")
            selectVideoCandidate.mutate({ trackId: soleNode.refId, candidateId: nextId });
          else selectMediaCandidate.mutate(nextId);
        }
        return;
      }
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      if (selected.size > 0) {
        e.preventDefault();
        removeSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    createMenu,
    lightbox,
    nodeById,
    nodes,
    posOf,
    ratio,
    redoCanvas,
    removeSelected,
    selectMediaCandidate,
    selectVideoCandidate,
    selected,
    selectedList,
    shortcutOpen,
    soleNode,
    undoCanvas,
  ]);

  // ── 端口锚点与按钮状态 ────────────────────────────────────────────────────────────
  /** 节点左侧输入端口的中点（世界坐标）；节点缺失时按项目画幅估算，保证连线不跳。 */
  const inputAnchor = (id: string): XY => {
    const p = posOf(id);
    const node = nodeById.get(id);
    const dimensions = node
      ? nodeDimensions(node, ratio)
      : canvasNodeDimensions({ previewRatio: ratio, projectRatio: ratio });
    return { x: p.x, y: p.y + dimensions.height / 2 };
  };
  /** 节点右侧输出端口的中点（世界坐标）。 */
  const outputAnchor = (id: string): XY => {
    const p = posOf(id);
    const node = nodeById.get(id);
    const dimensions = node
      ? nodeDimensions(node, ratio)
      : canvasNodeDimensions({ previewRatio: ratio, projectRatio: ratio });
    return { x: p.x + dimensions.width, y: p.y + dimensions.height / 2 };
  };
  /** 任一画布 mutation 在途即算忙：忙碌期间禁用会重复提交的按钮。 */
  const busy =
    generate.isPending ||
    generateSelected.isPending ||
    createAsset.isPending ||
    createStoryboard.isPending ||
    createConnectedNode.isPending ||
    addDerived.isPending ||
    resyncVariation.isPending ||
    promoteVariation.isPending ||
    deleteNodes.isPending ||
    generatePrompt.isPending ||
    generateAudio.isPending ||
    editImage.isPending ||
    link.isPending ||
    unlink.isPending;
  const selectedGeneratableNodes = selectedList
    .map((id) => nodeById.get(id))
    .filter((node): node is CanvasNode => Boolean(node))
    .filter(canGenerateCanvasNode)
    .filter((node) => !isNodeGenerationTaskActive(taskRows, node));
  const selectedGenerationActive =
    selected.size > 1 &&
    selectedGeneratableNodes.length === 0 &&
    selectedList.some((id) => {
      const node = nodeById.get(id);
      return node ? isNodeGenerationTaskActive(taskRows, node) : false;
    });
  /** 批量生成按钮的状态：可生成集合为空但有活动任务时显示「生成中」而不是禁用灰。 */
  const selectedGenerateState = taskButtonState({
    label: `${t.generateSelected} (${selectedGeneratableNodes.length})`,
    activeLabel: t.generating,
    active: selectedGenerationActive,
    submitting: generateSelected.isPending,
    disabled: selectedGeneratableNodes.length === 0,
  });

  // 每个基础资产的变体数，用于节点上的 ◇ 角标。
  const variationCount = new Map<string, number>();
  for (const n of nodes) {
    if (n.kind === "derived" && n.baseAssetId)
      variationCount.set(n.baseAssetId, (variationCount.get(n.baseAssetId) ?? 0) + 1);
  }

  // 检查器的解绑列表只放可移除的关联边；结构性的「基础资产 → 变体」边靠删变体消失。
  const nodeEdges = soleNode
    ? edges.filter(
        (e) => e.kind !== "asset_variation" && (e.from === soleNode.id || e.to === soleNode.id),
      )
    : [];

  // ── 瀑布卡片接线 ───────────────────────────────────────────────────────────────
  // 卡片与瀑布组件的写入一律经上面这些 mutation：它们只拿到 typed callback，
  // 不持有 mutation，也不直接调 API。
  /** 供写入器裁剪媒体比例用：当前仍在用的 src 集合。 */
  useEffect(() => {
    liveMediaSrcKeysRef.current = nodes
      .map((n) => n.media.src)
      .filter((src): src is string => !!src);
  }, [nodes]);

  /** 取卡片媒体的 src；没有产物时返回 null，卡片改用占位比例。 */
  const srcOf = useCallback((id: string) => nodeById.get(id)?.media.src ?? null, [nodeById]);
  /** 未学到比例前的占位「高/宽」；投影里没有该 id 时退回 9/16。 */
  const placeholderRatioOf = useCallback(
    (id: string) => placeholderRatioById.get(id) ?? 9 / 16,
    [placeholderRatioById],
  );
  /** 把画布节点收成卡片契约；promo 模式下轨道额外带交付画幅角标数据。 */
  const cardDataOf = useCallback(
    (id: string): CanvasCardData | undefined => {
      const node = nodeById.get(id);
      if (!node) return undefined;
      const trackAspect =
        promoMode && node.kind === "track" ? canvasTrackAspect(node, ratio) : null;
      return {
        id: node.id,
        kind: node.kind,
        index: node.index,
        title: node.title,
        subtitle: node.subtitle,
        state: node.state,
        media: node.media,
        previewRatio: nodePreviewRatio(node, ratio),
        reuseCount: reuseCountById.get(id),
        trackAspect,
      };
    },
    [nodeById, promoMode, ratio, reuseCountById],
  );
  /** 卡片主按钮的状态文案：按节点类型选标签，活动态与提交态来自任务表与 mutation。 */
  const primaryOf = useCallback(
    (id: string) => {
      const node = nodeById.get(id);
      if (!node) return { busy: false, disabled: true, label: "" };
      // 视听创作方案的节点各有自己的动词（生成操作 / 准备素材 / 跑门禁）
      if (node.kind === "operation") {
        return taskButtonState({
          label: node.hasNativeAudio ? t.generateNativeAV : t.generateOperation,
          activeLabel: t.generating,
          active: isNodeGenerationTaskActive(taskRows, node),
          submitting: generate.isPending,
        });
      }
      if (node.kind === "resource") {
        return taskButtonState({
          label: t.prepareMaterial,
          activeLabel: t.generating,
          active: isNodeGenerationTaskActive(taskRows, node),
          submitting: generate.isPending,
        });
      }
      if (node.kind === "gate") {
        return taskButtonState({
          label: t.runGateCheck,
          activeLabel: t.generating,
          active: isNodeGenerationTaskActive(taskRows, node),
          submitting: generate.isPending,
        });
      }
      return taskButtonState({
        label:
          node.kind === "track" ? t.generateVideo : node.media.src ? t.repaint : t.generateImage,
        activeLabel: t.generating,
        active: isNodeGenerationTaskActive(taskRows, node),
        submitting: generate.isPending,
      });
    },
    [nodeById, taskRows, generate.isPending, t],
  );
  /** 瀑布里点卡片：与图视图同一套选择语义（带修饰键切换、否则单选），并记入本地历史。 */
  const handleWaterfallSelect = useCallback(
    (id: string, modifiers: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
      const modified = modifiers.shiftKey || modifiers.metaKey || modifiers.ctrlKey;
      const beforeSelection = localState();
      if (modified) {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        recordLocalState(beforeSelection, localState(undefined, undefined, next));
      } else {
        recordLocalState(beforeSelection, localState(undefined, undefined, new Set([id])));
      }
    },
    [selected, localState, recordLocalState],
  );
  /** 打开放大预览：没有媒体 src 的节点不响应；比例用节点自己的预览画框比例。 */
  const handleWaterfallPreview = useCallback(
    (id: string) => {
      const node = nodeById.get(id);
      if (node?.media.src)
        setLightbox({
          kind: node.media.kind,
          src: node.media.src,
          ratio: nodePreviewRatio(node, ratio),
        });
    },
    [nodeById, ratio],
  );
  /** 瀑布视图里打开的连接选择器所属节点；非 null 时左下角浮出候选列表。 */
  const [connectPickerFor, setConnectPickerFor] = useState<string | null>(null);
  /** 瀑布卡片上的删除：与键盘删除同一入口，每次都要确认（只删这一张）。 */
  const deleteWaterfallCard = useCallback(
    async (id: string) => {
      if (
        !(await confirm({
          title: t.deleteCanvasNodesTitle,
          message: `${t.deleteCanvasNodesBody}\n${t.selectedCount}: 1`,
          confirmLabel: t.delete,
          destructive: true,
        }))
      )
        return;
      deleteNodes.mutate([id]);
    },
    [
      confirm,
      deleteNodes,
      t.delete,
      t.deleteCanvasNodesBody,
      t.deleteCanvasNodesTitle,
      t.selectedCount,
    ],
  );

  /** 不加筛选的全量分组，只为给筛选器提供场次候选与计数（筛选结果本身不参与）。 */
  const allWaterfallGroups = useMemo(
    () =>
      groupWaterfallItems(waterfallItems, waterfallEdges, {
        scenes: null,
        kinds: null,
        keyword: "",
      }),
    [waterfallItems, waterfallEdges],
  );
  const sceneOptions = allWaterfallGroups.map((group) => ({
    key: group.key,
    label: group.key === UNGROUPED_SCENE ? t.canvasUngroupedScene : `#${group.key}`,
    count: group.items.length,
  }));
  const kindOptions: { kind: NodeKind; label: string }[] = [
    { kind: "asset", label: t.canvasKindAsset },
    { kind: "derived", label: t.canvasKindDerived },
    { kind: "storyboard", label: t.canvasKindStoryboard },
    { kind: "track", label: t.canvasKindTrack },
    // 视听创作方案的类型筛选项
    { kind: "resource", label: t.canvasKindResource },
    { kind: "operation", label: t.canvasKindOperation },
    { kind: "gate", label: t.canvasKindGate },
    { kind: "group", label: t.canvasKindGroup },
    { kind: "note", label: t.canvasKindNote },
  ];

  /** 工具栏「整理」：瀑布视图清掉筛选并恢复默认密度，图视图重排当前布局模式。 */
  const onToolbarTidy = () => {
    if (viewPrefs.mode === "waterfall") {
      setFilterScenes(null);
      setFilterKinds(null);
      setKeyword("");
      setDensity(DEFAULT_VIEW_PREFS.density);
      setWaterfallResetKey((value) => value + 1);
    } else {
      arrange(layoutMode);
    }
  };
  /** 工具栏「适配」：瀑布视图靠换 key 重置内部滚动与测量，图视图走 fitView。 */
  const onToolbarFit = () => {
    if (viewPrefs.mode === "waterfall") {
      setWaterfallResetKey((value) => value + 1);
    } else {
      fitView();
    }
  };

  // 关系高亮两个视图共用（D-012）：悬停或选中节点的直接上下游点亮，其余压暗；选中优先于悬停。
  const graphFocusIds = selected.size > 0 ? selectedList : hoveredId ? [hoveredId] : [];
  const graphHighlight = useMemo(
    () => relationHighlight(waterfallEdges, graphFocusIds),
    [waterfallEdges, graphFocusIds],
  );

  const trailingActions = (
    <div className="flex items-center gap-2">
      {viewPrefs.mode === "graph" && (
        <>
          <button
            type="button"
            className="btn-ghost px-2"
            onClick={() => zoomCenter(1 / 1.2)}
            aria-label={t.canvasZoomOut}
          >
            −
          </button>
          <button
            type="button"
            className="btn-ghost px-1 text-12"
            onClick={() => zoomCenter(1 / view.scale)}
          >
            {Math.round(view.scale * 100)}%
          </button>
          <button
            type="button"
            className="btn-ghost px-2"
            onClick={() => zoomCenter(1.2)}
            aria-label={t.canvasZoomIn}
          >
            +
          </button>
        </>
      )}
      {soleNode && closedInspector === soleNode.id && (
        <button
          type="button"
          className="btn-ghost text-12"
          onClick={() => setClosedInspector(null)}
        >
          {t.canvasEditNode}
        </button>
      )}
      <button
        type="button"
        className="btn-ghost bg-panel px-2 py-1.5 text-12"
        disabled={!historyRef.current?.canUndo}
        onClick={undoCanvas}
        title={t.canvasUndo}
        aria-label={t.canvasUndo}
      >
        <Undo2 size={14} />
      </button>
      <button
        type="button"
        className="btn-ghost bg-panel px-2 py-1.5 text-12"
        disabled={!historyRef.current?.canRedo}
        onClick={redoCanvas}
        title={t.canvasRedo}
        aria-label={t.canvasRedo}
      >
        <Redo2 size={14} />
      </button>
      {selected.size > 1 && (
        <>
          <button
            type="button"
            className="btn btn-secondary px-2 py-1.5 text-12"
            disabled={selectedGenerateState.disabled}
            onClick={runGenerateSelected}
          >
            {selectedGenerateState.busy ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Wand2 size={14} />
            )}
            {selectedGenerateState.label}
          </button>
          {viewPrefs.mode === "graph" && (
            <CanvasArrangeMenu
              selectedCount={selected.size}
              onArrange={arrangeSelected}
              disabled={busy}
            />
          )}
          <button
            type="button"
            className="btn-ghost btn-sm bg-panel"
            disabled={busy}
            onClick={removeSelected}
          >
            <Trash2 size={14} />
          </button>
        </>
      )}
      <NewAssetButton onCreate={(v) => createAsset.mutate(v)} disabled={busy} />
      <button
        type="button"
        className="btn-ghost bg-panel px-2 py-1.5 text-12"
        disabled={busy}
        onClick={() => createStoryboard.mutate()}
        title={t.newStoryboard}
      >
        <Plus size={14} />
        {t.newStoryboard}
      </button>
      {viewPrefs.mode === "graph" && (
        <button
          type="button"
          className="btn-ghost bg-panel px-2 py-1.5 text-12"
          onClick={() => arrange(layoutMode === "type" ? "scene" : "type")}
          title={layoutMode === "type" ? t.arrangeByScene : t.arrangeByType}
        >
          <LayoutGrid size={14} />
          {layoutMode === "type" ? t.arrangeByScene : t.arrangeByType}
        </button>
      )}
    </div>
  );

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden rounded-xl border border-line bg-surface">
      {confirmDialog}
      {operationMessage && (
        <div
          role="alert"
          className="absolute left-3 top-3 z-30 max-w-sm rounded-xl border border-status-danger-border bg-status-danger-soft p-3 text-12 text-status-danger-fg shadow-menu"
        >
          {operationMessage}
        </div>
      )}
      <CanvasToolbar
        viewMode={viewPrefs.mode}
        onViewModeChange={setViewMode}
        sceneOptions={sceneOptions}
        selectedScenes={filterScenes}
        onScenesChange={setFilterScenes}
        kindOptions={kindOptions}
        selectedKinds={filterKinds}
        onKindsChange={setFilterKinds}
        keyword={keyword}
        onKeywordChange={setKeyword}
        searchResults={searchResults}
        onSelectSearchResult={onSelectSearchResult}
        density={viewPrefs.density}
        onDensityChange={setDensity}
        graphLayoutMode={layoutMode}
        onTidyLayout={onToolbarTidy}
        onFitView={onToolbarFit}
        trailingActions={trailingActions}
      />
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="relative h-full min-w-0 flex-1 overflow-hidden">
          {viewPrefs.mode === "graph" && (
            <>
              {connectFrom && (
                <div className="absolute left-3 top-3 z-20 rounded-lg bg-raised px-2 py-1 text-11 text-fg-muted shadow-menu">
                  {t.connectHint}
                </div>
              )}
              {graphNodes.length === 0 && (
                <p className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 px-6 text-center text-14 text-fg-subtle">
                  {t.canvasEmpty}
                </p>
              )}

              {/* 可平移表面：空白处按下即平移，轨迹由 startPan 承担 */}
              <div
                ref={surfaceRef}
                className="h-full w-full touch-none cursor-grab overscroll-none active:cursor-grabbing"
                data-testid="canvas-surface"
                onPointerDown={startPan}
                onPointerMove={(e) => {
                  lastPointerWorldRef.current = screenToWorld(e.clientX, e.clientY);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "copy";
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  void handleDropOrPaste(e.dataTransfer, { x: e.clientX, y: e.clientY });
                }}
                onContextMenu={(event) => {
                  if (
                    (event.target as Element).closest("input, textarea, [contenteditable='true']")
                  )
                    return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const nodeId =
                    (event.target as Element).closest<HTMLElement>("[data-canvas-node]")?.dataset
                      .canvasNode ?? null;
                  if (nodeId) {
                    recordLocalState(
                      localState(),
                      localState(undefined, undefined, new Set([nodeId])),
                    );
                    setClosedInspector(null);
                  }
                  setContextMenu({
                    x: Math.max(8, Math.min(rect.width - 220, event.clientX - rect.left)),
                    y: Math.max(8, Math.min(rect.height - 260, event.clientY - rect.top)),
                    nodeId,
                  });
                }}
              >
                <div
                  ref={transformRef}
                  className="relative h-full w-full origin-top-left"
                  style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
                >
                  {promoMode && (
                    <div
                      data-testid="canvas-track-columns"
                      className="pointer-events-none absolute left-0 top-0 z-10 text-11 font-medium uppercase tracking-wide text-fg-subtle"
                    >
                      <div
                        data-testid="canvas-track-column-16-9"
                        className="absolute whitespace-nowrap"
                        style={{ left: COL_X.right, top: 12 }}
                      >
                        16:9
                      </div>
                      <div
                        data-testid="canvas-track-column-9-16"
                        className="absolute whitespace-nowrap"
                        style={{ left: COL_X.portrait, top: 12 }}
                      >
                        9:16
                      </div>
                    </div>
                  )}
                  {/* 连线层：与节点同在 transform 层里，缩放平移自动跟随 */}
                  <svg
                    className="pointer-events-none absolute left-0 top-0 overflow-visible"
                    width={1}
                    height={1}
                    aria-hidden="true"
                  >
                    <defs>
                      <marker
                        id="arrow"
                        viewBox="0 0 10 10"
                        refX="8"
                        refY="5"
                        markerWidth="6"
                        markerHeight="6"
                        orient="auto-start-reverse"
                      >
                        <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="currentColor" />
                      </marker>
                    </defs>
                    {graphEdges.map((e) => {
                      const a = outputAnchor(e.from);
                      const b = inputAnchor(e.to);
                      const variation = e.kind === "asset_variation";
                      const isHighlighted = graphHighlight.edges.has(e.id);
                      return (
                        <path
                          key={e.id}
                          d={canvasEdgePath(a, b)}
                          fill="none"
                          className={
                            variation
                              ? "stroke-status-awaiting text-status-awaiting"
                              : edgeKindColor(nodeById.get(e.to)?.kind ?? "storyboard")
                          }
                          strokeWidth={2}
                          strokeOpacity={isHighlighted ? 0.9 : EDGE_DIM_OPACITY}
                          strokeDasharray={variation ? "3 3" : undefined}
                          markerEnd="url(#arrow)"
                        />
                      );
                    })}
                    {connectFrom && pointer && (
                      <path
                        d={canvasEdgePath(outputAnchor(connectFrom), pointer)}
                        fill="none"
                        className={edgeKindColor(nodeById.get(connectFrom)?.kind ?? "storyboard")}
                        strokeWidth={2}
                        strokeDasharray="5 4"
                        markerEnd="url(#arrow)"
                      />
                    )}
                  </svg>
                  <CanvasSnapGuides guides={snapGuides} />

                  {/* 框选矩形（Shift+拖拽） */}
                  {marquee && (
                    <div
                      className="pointer-events-none absolute border border-accent bg-accent-soft"
                      style={{
                        left: Math.min(marquee.a.x, marquee.b.x),
                        top: Math.min(marquee.a.y, marquee.b.y),
                        width: Math.abs(marquee.a.x - marquee.b.x),
                        height: Math.abs(marquee.a.y - marquee.b.y),
                      }}
                    />
                  )}

                  {/* 节点层 */}
                  {graphNodes.map((node) => {
                    const p = posOf(node.id);
                    const isSel = selected.has(node.id);
                    const isFocused = focusedNodeId === node.id;
                    if (node.kind === "note") {
                      return (
                        <div key={node.id} className="absolute" style={{ left: p.x, top: p.y }}>
                          {isFocused && (
                            <div
                              data-testid="canvas-node-focus-ring"
                              className="pointer-events-none absolute -inset-1 rounded-xl ring-2 ring-accent animate-pulse"
                            />
                          )}
                          <CanvasNoteCard
                            id={node.id}
                            noteId={node.refId}
                            text={node.prompt}
                            selected={isSel}
                            onSelect={(mods) => {
                              setSelected((prev) => {
                                const next =
                                  mods.shiftKey || mods.metaKey || mods.ctrlKey
                                    ? new Set(prev)
                                    : new Set<string>();
                                if (next.has(node.id)) next.delete(node.id);
                                else next.add(node.id);
                                return next;
                              });
                            }}
                            onUpdateText={async (newText) => {
                              await api(
                                `/api/projects/${projectId}/canvas/${episodeId}/notes/${node.refId}`,
                                {
                                  method: "PATCH",
                                  json: { text: newText },
                                },
                              );
                              invalidate();
                            }}
                            onPointerDown={(event) => startDrag(event, node.id)}
                          />
                        </div>
                      );
                    }
                    const isRelated =
                      graphHighlight.upstream.has(node.id) ||
                      graphHighlight.downstream.has(node.id);
                    const ports = nodePortCapabilities(node.kind);
                    const nodeGenerateState = taskButtonState({
                      label:
                        node.kind === "track"
                          ? t.generateVideo
                          : node.kind === "operation"
                            ? node.hasNativeAudio
                              ? t.generateNativeAV
                              : t.generateOperation
                            : node.kind === "resource"
                              ? t.prepareMaterial
                              : node.kind === "gate"
                                ? t.runGateCheck
                                : node.media.src
                                  ? t.repaint
                                  : t.generateImage,
                      activeLabel: t.generating,
                      active: isNodeGenerationTaskActive(taskRows, node),
                      disabled: !canGenerateCanvasNode(node),
                      submitting: generate.isPending,
                    });
                    const previewRatio = nodePreviewRatio(node, ratio);
                    const dimensions = nodeDimensions(node, ratio);
                    const trackAspect =
                      promoMode && node.kind === "track" ? canvasTrackAspect(node, ratio) : null;
                    const lod = resolveLodTier(view.scale);
                    return (
                      <div
                        key={node.id}
                        data-canvas-node={node.id}
                        className={`absolute select-none rounded-xl border result-surface result-structured ${
                          isSel
                            ? "border-accent bg-accent-soft ring-1 ring-accent"
                            : isRelated
                              ? "border-status-awaiting-border ring-1 ring-status-awaiting-border"
                              : "border-line"
                        }`}
                        style={{
                          left: p.x,
                          top: p.y,
                          width: dimensions.width,
                          height: dimensions.height,
                        }}
                        onPointerDown={(event) => startDrag(event, node.id)}
                        onDragStart={(event) => event.preventDefault()}
                        onMouseEnter={() => setHoveredId(node.id)}
                        onMouseLeave={() =>
                          setHoveredId((current) => (current === node.id ? null : current))
                        }
                      >
                        {isFocused && (
                          <div
                            data-testid="canvas-node-focus-ring"
                            className="pointer-events-none absolute -inset-1 rounded-xl ring-2 ring-accent animate-pulse"
                          />
                        )}
                        {ports.input && (
                          <button
                            type="button"
                            data-canvas-input={node.id}
                            aria-label={t.canvasInputPort}
                            title={
                              connectTarget?.id === node.id && connectTarget.reason
                                ? connectReasonText(connectTarget.reason)
                                : t.canvasInputPort
                            }
                            /* §2.4 连线合法性三态：合法 = success，非法 = danger，尚未判定（hover 待定）
                             = awaiting。退役的 teal/red 原色已全部替换为登记 token。 */
                            className={`absolute -left-2 z-10 h-3.5 w-3.5 -translate-y-1/2 rounded-full border border-panel transition hover:scale-125 hover:bg-status-awaiting ${
                              connectTarget?.id === node.id
                                ? connectTarget.valid
                                  ? "scale-125 bg-status-success ring-2 ring-status-success-border"
                                  : "scale-125 bg-status-danger ring-2 ring-status-danger-border"
                                : nodeKindColor(node.kind)
                            }`}
                            style={{ top: dimensions.height / 2 }}
                          />
                        )}
                        {lod === "full" ? (
                          <>
                            <div className="flex items-center gap-1 px-2 py-1">
                              <NodeKindDot kind={node.kind} />
                              {node.index && (
                                <span className="shrink-0 font-mono text-10 text-fg-subtle">
                                  {node.index}
                                </span>
                              )}
                              <span
                                className="flex-1 truncate text-12 font-medium text-fg-heading"
                                title={node.subtitle ?? node.title}
                              >
                                {node.title}
                              </span>
                              {trackAspect && <TrackAspectBadge {...trackAspect} />}
                              {node.kind === "asset" &&
                                (variationCount.get(node.refId) ?? 0) > 0 && (
                                  <span
                                    className="chip bg-status-warning-soft px-1 py-0 text-10 text-status-warning-fg"
                                    title={t.variations}
                                  >
                                    ◇ {variationCount.get(node.refId)}
                                  </span>
                                )}
                              {node.hasNativeAudio && (
                                <span
                                  className="chip bg-kind-audio/20 px-1 py-0 text-10 text-kind-audio"
                                  title={t.nativeAudioIndicator}
                                >
                                  {t.nativeAudioLabel}
                                </span>
                              )}
                              {node.legacyOnly && (
                                <span
                                  className="chip bg-chip px-1 py-0 text-10 text-fg-subtle"
                                  title={t.legacyNodeIndicator}
                                >
                                  {t.legacyNodeLabel}
                                </span>
                              )}
                            </div>
                            <div
                              className="block w-full"
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                if (node.media.src)
                                  setLightbox({
                                    kind: node.media.kind,
                                    src: node.media.src,
                                    ratio: previewRatio,
                                  });
                              }}
                            >
                              {/* §7.3 F2 卡片档：媒体画框唯一 owner 是 MediaPreview，
                                  外层不再套 aspect-ratio。 */}
                              <MediaPreview
                                projectId={projectId}
                                src={node.media.src}
                                kind={node.media.kind}
                                ratio={previewRatio}
                                state={node.state}
                                alt={node.title}
                                frame="card"
                                className={canvasMediaFrameClass(node.state)}
                              />
                            </div>
                            {isSel && selected.size === 1 && (
                              <div className="space-y-1 px-2 py-1">
                                <button
                                  type="button"
                                  className="btn-ghost btn-xs flex-1 justify-center"
                                  disabled={nodeGenerateState.disabled}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    runGenerate(node);
                                  }}
                                >
                                  {nodeGenerateState.busy ? (
                                    <Loader2 size={12} className="animate-spin" />
                                  ) : node.kind === "track" ? (
                                    <Film size={12} />
                                  ) : node.kind === "operation" ? (
                                    <Sparkles size={12} />
                                  ) : node.kind === "resource" || node.kind === "gate" ? (
                                    <RefreshCw size={12} />
                                  ) : node.media.src ? (
                                    <RefreshCw size={12} />
                                  ) : (
                                    <ImageIcon size={12} />
                                  )}
                                  {nodeGenerateState.label}
                                </button>
                              </div>
                            )}
                          </>
                        ) : lod === "label" ? (
                          <div
                            className={[
                              "flex min-h-10 items-center gap-2 px-2 py-1 text-12 text-fg-heading",
                              nodeKindColor(node.kind),
                            ].join(" ")}
                            title={node.title}
                          >
                            <NodeKindDot kind={node.kind} />
                            <span className="truncate">{node.title}</span>
                          </div>
                        ) : (
                          <div
                            className={["h-10 w-full rounded-lg", nodeKindColor(node.kind)].join(
                              " ",
                            )}
                            aria-label={node.title}
                            title={node.title}
                          />
                        )}
                        {ports.output && (
                          <button
                            type="button"
                            aria-label={t.canvasOutputPort}
                            title={t.canvasOutputPort}
                            className={[
                              /* 输出端口是 3×3 的旋转方块（菱形），属小格 → inner 8 档 */
                              "absolute -right-2 z-10 h-3 w-3 -translate-y-1/2 rotate-45 rounded-lg border border-panel transition hover:scale-125",
                              nodeKindColor(node.kind),
                            ].join(" ")}
                            style={{ top: dimensions.height / 2 }}
                            onPointerDown={(event) => startConnect(event, node.id)}
                          />
                        )}
                      </div>
                    );
                  })}

                  {/* 粘贴/拖放媒体上传占位卡（D-1104） */}
                  {uploadingPlaceholders.map((p) => (
                    <div
                      key={p.id}
                      data-testid="canvas-paste-uploading"
                      className="absolute select-none rounded-xl border border-line bg-raised p-4 flex flex-col items-center justify-center gap-2"
                      style={{
                        left: p.x,
                        top: p.y,
                        width: CANVAS_NODE_BASE_WIDTH,
                        minHeight: 120,
                      }}
                    >
                      <StateChip state="running" showSpinner />
                      <span className="truncate max-w-full text-11 text-fg font-medium">
                        {p.name}
                      </span>
                      <span className="text-10 text-fg-subtle">{t.canvasPasteUploading}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* 返回节点浮动按钮（D-1107） */}
              {isOutOfView && (
                <div className="absolute bottom-6 left-1/2 z-20 -translate-x-1/2">
                  <button
                    type="button"
                    data-testid="canvas-back-to-nodes"
                    className="btn btn-secondary shadow-menu animate-in fade-in zoom-in-95"
                    onClick={onBackToNodes}
                  >
                    {t.canvasBackToNodes}
                  </button>
                </div>
              )}

              {/* 粘贴图片资产类型选择轻浮层（D-1104） */}
              {pastePickerState && (
                <CanvasPasteTypePicker
                  anchor={pastePickerState.anchor}
                  onSelect={(assetType) => {
                    const items = pastePickerState.items;
                    setPastePickerState(null);
                    void executeMediaUploads(items, assetType);
                  }}
                  onCancel={() => setPastePickerState(null)}
                />
              )}

              {createMenu && nodeById.has(createMenu.sourceId) && (
                <ConnectedNodeMenu
                  key={`${createMenu.sourceId}:${createMenu.point.x}:${createMenu.point.y}`}
                  sourceTitle={nodeById.get(createMenu.sourceId)?.title ?? ""}
                  options={compatibleCreateKinds(
                    nodeById.get(createMenu.sourceId)?.kind ?? "track",
                  )}
                  screen={createMenu.screen}
                  busy={createConnectedNode.isPending}
                  failed={createConnectedNode.isError}
                  onClose={() => setCreateMenu(null)}
                  onCreate={(nodeType, details) =>
                    createConnectedNode.mutate({
                      sourceId: createMenu.sourceId,
                      nodeType,
                      position: createMenu.point,
                      ...details,
                    })
                  }
                />
              )}
            </>
          )}
          {viewPrefs.mode === "waterfall" && (
            <CanvasWaterfallView
              key={waterfallResetKey}
              projectId={projectId}
              groups={waterfallGroups}
              edges={waterfallEdges}
              density={viewPrefs.density}
              totalItemCount={waterfallItems.length}
              hasActiveFilter={hasActiveFilter}
              onClearFilters={() => {
                setFilterScenes(null);
                setFilterKinds(null);
                setKeyword("");
              }}
              cardDataOf={cardDataOf}
              primaryOf={primaryOf}
              mediaRatios={mediaRatios}
              srcOf={srcOf}
              placeholderRatioOf={placeholderRatioOf}
              onRatiosLearned={onRatiosLearned}
              selected={selected}
              hoveredId={hoveredId}
              onHoverChange={setHoveredId}
              onSelect={handleWaterfallSelect}
              onOpenLightbox={handleWaterfallPreview}
              onPrimaryAction={(id) => {
                const node = nodeById.get(id);
                if (node) runGenerate(node);
              }}
              onPreview={handleWaterfallPreview}
              onGeneratePrompt={(id) => {
                const node = nodeById.get(id);
                if (node) runGeneratePrompt(node);
              }}
              onConnect={(id) => setConnectPickerFor(id)}
              onDelete={(id) => deleteWaterfallCard(id)}
            />
          )}
          {connectPickerFor && nodeById.has(connectPickerFor) && (
            <div className="absolute bottom-16 left-3 z-40">
              <CanvasConnectPicker
                source={{
                  id: connectPickerFor,
                  kind: nodeById.get(connectPickerFor)?.kind ?? "asset",
                  refId: nodeById.get(connectPickerFor)?.refId ?? "",
                  title: nodeById.get(connectPickerFor)?.title ?? "",
                }}
                candidates={nodes.map((n) => ({
                  id: n.id,
                  kind: n.kind,
                  refId: n.refId,
                  title: n.title,
                }))}
                onConnect={(payload) => {
                  link.mutate(payload);
                  setConnectPickerFor(null);
                }}
                onClose={() => setConnectPickerFor(null)}
              />
            </div>
          )}
        </div>
        {contextMenu && (
          <div
            ref={contextMenuRef}
            role="menu"
            tabIndex={-1}
            data-testid="canvas-context-menu"
            className="absolute z-40 flex w-52 flex-col gap-1 rounded-xl border border-line bg-raised p-2 shadow-menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            <button
              role="menuitem"
              type="button"
              className="btn-ghost justify-start text-13"
              onClick={() => {
                fitView();
                setContextMenu(null);
              }}
            >
              {t.fitView}
            </button>
            <button
              role="menuitem"
              type="button"
              className="btn-ghost justify-start text-13"
              onClick={() => {
                arrange(layoutMode);
                setContextMenu(null);
              }}
            >
              {t.arrangeByType}
            </button>
            {contextMenu.nodeId && (
              <>
                <button
                  role="menuitem"
                  type="button"
                  className="btn-ghost justify-start text-13"
                  onClick={() => {
                    setClosedInspector(null);
                    setContextMenu(null);
                  }}
                >
                  {t.canvasEditNode}
                </button>
                <button
                  role="menuitem"
                  type="button"
                  className="btn-ghost btn-sm justify-start"
                  disabled={busy}
                  onClick={() => {
                    const node = nodeById.get(contextMenu.nodeId ?? "");
                    if (node) void runGenerate(node);
                    setContextMenu(null);
                  }}
                >
                  {t.regenerate}
                </button>
                <button
                  role="menuitem"
                  type="button"
                  className="btn-ghost btn-sm justify-start text-status-danger-fg"
                  disabled={busy}
                  onClick={() => {
                    void removeSelected();
                    setContextMenu(null);
                  }}
                >
                  {t.delete}
                </button>
              </>
            )}
            {!contextMenu.nodeId && (
              <button
                role="menuitem"
                type="button"
                className="btn-ghost btn-sm justify-start"
                disabled={busy}
                onClick={() => {
                  createStoryboard.mutate();
                  setContextMenu(null);
                }}
              >
                {t.newStoryboard}
              </button>
            )}
          </div>
        )}
        {shortcutOpen && (
          <CanvasShortcutOverlay
            labels={{
              title: t.canvasShortcutTitle,
              move: t.canvasShortcutMove,
              cycle: t.canvasShortcutCycle,
              toggle: t.canvasShortcutToggle,
              delete: t.canvasShortcutDelete,
              close: t.canvasShortcutClose,
            }}
            onClose={() => setShortcutOpen(false)}
          />
        )}

        {/* 检查器层 */}
        {soleNode && closedInspector !== soleNode.id && (
          <CanvasInspectorPanel width={viewPrefs.inspectorWidth} onWidthChange={setInspectorWidth}>
            <Inspector
              key={soleNode.id}
              draft={drafts.current[soleNode.id]}
              onDraft={(draft) => {
                drafts.current[soleNode.id] = draft;
              }}
              model={
                Object.prototype.hasOwnProperty.call(nodeModels, soleNode.id)
                  ? (nodeModels[soleNode.id] ?? null)
                  : (soleNode.model ?? null)
              }
              onModel={(model) =>
                setNodeModels((previous) => ({ ...previous, [soleNode.id]: model }))
              }
              authoringModel={authoringModels[soleNode.id] ?? null}
              onAuthoringModel={(model) =>
                setAuthoringModels((previous) => ({ ...previous, [soleNode.id]: model }))
              }
              node={soleNode}
              edges={nodeEdges}
              nodeById={nodeById}
              projectId={projectId}
              ratio={nodePreviewRatio(soleNode, ratio)}
              busy={busy}
              generationActive={isNodeGenerationTaskActive(taskRows, soleNode)}
              generationSubmitting={generate.isPending}
              promptActive={
                isObjectPromptTaskActive(taskRows, soleNode) || generatePrompt.isPending
              }
              promptSubmitting={generatePrompt.isPending}
              promptError={latestObjectPromptFailure(taskRows, {
                kind:
                  soleNode.kind === "track"
                    ? "video_track"
                    : soleNode.kind === "derived"
                      ? "derived_asset"
                      : soleNode.kind,
                id: soleNode.refId,
              })}
              audioActive={
                soleNode.kind === "storyboard" && isStoryboardAudioTaskActive(taskRows, soleNode)
              }
              audioSubmitting={generateAudio.isPending}
              editSubmitting={editImage.isPending}
              onClose={() => setClosedInspector(soleNode.id)}
              onGenerate={() => runGenerate(soleNode)}
              onGeneratePrompt={() => runGeneratePrompt(soleNode)}
              onGenerateAudio={() => generateAudio.mutate(soleNode.refId)}
              variationCount={variationCount.get(soleNode.refId) ?? 0}
              onAddVariation={(kind, name, prompt) =>
                addDerived.mutate({ baseId: soleNode.refId, kind, name, prompt })
              }
              onResync={() => resyncVariation.mutate(soleNode.refId)}
              onPromote={() => promoteVariation.mutate(soleNode.refId)}
              onDelete={removeSelected}
              onUnlink={(payload) => unlink.mutate(payload)}
              onSave={async (prompt, name) => {
                await savePrompt.mutateAsync({ node: soleNode, prompt, name });
                delete drafts.current[soleNode.id];
              }}
              onPreview={() =>
                soleNode.media.src &&
                setLightbox({
                  kind: soleNode.media.kind,
                  src: soleNode.media.src,
                  ratio: nodePreviewRatio(soleNode, ratio),
                })
              }
              onEdit={(instruction, candidateId) =>
                editImage.mutate({
                  kind: soleNode.kind,
                  id: soleNode.refId,
                  candidateId,
                  instruction,
                })
              }
              onSelectCandidate={(candidateId) => {
                if (soleNode.kind === "track") {
                  selectVideoCandidate.mutate({ trackId: soleNode.refId, candidateId });
                } else {
                  selectMediaCandidate.mutate(candidateId);
                }
              }}
              mentionCatalog={mentionCatalog}
            />
          </CanvasInspectorPanel>
        )}
      </div>

      {/* Agent 命令条：对当前选中节点说话 */}
      <div className="absolute bottom-3 left-3 z-20 w-80 max-w-[calc(100%-1.5rem)]">
        {agentOpen && (lastAssistant || agentBusy) && (
          <div className="result-surface result-content mb-1 max-h-48 overflow-y-auto rounded-xl border border-line p-2 text-11 shadow-menu">
            <div className="mb-1 flex items-center gap-1 text-fg-subtle">
              <Sparkles size={11} className={agentBusy ? "animate-pulse text-accent" : ""} />
              <span className="flex-1 font-medium">{t.agent}</span>
              {agentBusy && (
                <button type="button" className="btn-ghost btn-xs" onClick={cancelAgentTurn}>
                  {t.cancel}
                </button>
              )}
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => setAgentOpen(false)}
                aria-label={t.close}
                title={t.close}
              >
                <X size={11} />
              </button>
            </div>
            <p className="whitespace-pre-wrap">
              {lastAssistantText || (agentBusy ? `${t.generating}…` : "")}
            </p>
          </div>
        )}
        <div className="flex items-center gap-1 rounded-full border border-line bg-raised p-1 shadow-menu">
          <Sparkles size={14} className="ml-1 shrink-0 text-accent" />
          <input
            className="input flex-1 border-0 bg-transparent px-1 py-1 text-12 focus:ring-0"
            placeholder={t.askAgent}
            value={agentInput}
            onChange={(e) => setAgentInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                askAgent();
              }
            }}
          />
          <button
            type="button"
            className="btn btn-secondary px-2 py-1"
            disabled={agentBusy || !agentInput.trim()}
            onClick={askAgent}
            aria-label={t.askAgent}
          >
            <Send size={13} />
          </button>
        </div>
      </div>

      {/*
        媒体灯箱：遮罩层独占点击区（关掉预览），媒体本身不套按钮。
      */}
      {lightbox && (
        <div className="absolute inset-0 z-40 flex items-center justify-center p-8">
          {/* §2.5 / D-007：媒体放大预览遮罩用登记的 --mal-overlay-lightbox（两模式同值），
           不使用未登记的 bg-black/80 黑底透明度。 */}
          <button
            type="button"
            className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-lightbox)]"
            onClick={() => setLightbox(null)}
            aria-label={t.close}
          />
          <div className="relative z-10 max-h-full max-w-2xl">
            <MediaPreview
              projectId={projectId}
              src={lightbox.src}
              kind={lightbox.kind}
              ratio={lightbox.ratio}
              state="succeeded"
              frame="stage"
              className="max-h-full max-w-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** 把媒体候选按 `目标类型:目标 id:媒体类型` 分桶；节点投影按同一 key 取自己那组候选。 */
function groupMediaCandidates(candidates: MediaCandidate[]) {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}

/** 画布视口：`x`/`y` 是世界原点在视口内的位置（px），`scale` 是缩放系数。 */
interface ViewState {
  x: number;
  y: number;
  scale: number;
}

/** 右侧检查器面板：编辑单个节点的名字、提示词、模型，并触发该节点的生成/变体动作。 */
function Inspector({
  draft,
  onDraft,
  model,
  onModel,
  authoringModel,
  onAuthoringModel,
  node,
  edges,
  nodeById,
  projectId,
  ratio,
  busy,
  generationActive,
  generationSubmitting,
  promptActive,
  promptSubmitting,
  promptError,
  audioActive,
  audioSubmitting,
  editSubmitting,
  onClose,
  onGenerate,
  onGeneratePrompt,
  onAddVariation,
  onResync,
  onPromote,
  variationCount,
  onDelete,
  onUnlink,
  onSave,
  onPreview,
  onGenerateAudio,
  onEdit,
  onSelectCandidate,
  mentionCatalog,
}: {
  draft?: { prompt: string; name: string };
  onDraft: (draft: { prompt: string; name: string }) => void;
  model: string | null;
  onModel: (model: string | null) => void;
  authoringModel: string | null;
  onAuthoringModel: (model: string | null) => void;
  node: CanvasNode;
  edges: Edge[];
  nodeById: Map<string, CanvasNode>;
  projectId: string;
  ratio: string;
  busy: boolean;
  generationActive: boolean;
  generationSubmitting: boolean;
  promptActive: boolean;
  promptSubmitting: boolean;
  promptError: string | null;
  audioActive: boolean;
  audioSubmitting: boolean;
  editSubmitting: boolean;
  onClose: () => void;
  onGenerate: () => void;
  onGeneratePrompt: () => void;
  onAddVariation: (kind: string, name: string, prompt: string) => void;
  onResync: () => void;
  onPromote: () => void;
  variationCount: number;
  onDelete: () => void;
  onUnlink: (payload: Record<string, unknown>) => void;
  onSave: (prompt: string, name: string) => Promise<void>;
  onPreview: () => void;
  onGenerateAudio: () => void;
  onEdit: (instruction: string, candidateId: string) => void;
  onSelectCandidate: (candidateId: string) => void;
  /** 本集 + 跨集补查的资产目录：编辑框把 id 标记显示成资产名（存储原文不变）。 */
  mentionCatalog: AssetMentionCatalogItem[];
}) {
  const { t } = useI18n();
  const [name, setNameState] = useState(draft?.name ?? node.name);
  const [prompt, setPromptState] = useState(draft?.prompt ?? node.prompt);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const baseline = useRef({ name: node.name, prompt: node.prompt });
  const setName = (value: string) => {
    setNameState(value);
    onDraft({ name: value, prompt });
  };
  const setPrompt = (value: string) => {
    setPromptState(value);
    onDraft({ name, prompt: value });
  };
  useEffect(() => {
    if (prompt === baseline.current.prompt) setPromptState(node.prompt);
    if (name === baseline.current.name) setNameState(node.name);
    baseline.current = { name: node.name, prompt: node.prompt };
  }, [node.prompt, node.name, prompt, name]);
  const saveThen = async (action?: () => void) => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(prompt, name);
      action?.();
    } catch (error) {
      setSaveError(taskSubmissionErrorMessage(error, t));
    } finally {
      setSaving(false);
    }
  };
  const [instruction, setInstruction] = useState("");
  const editorCatalog = useMemo(
    () =>
      mentionCatalog.map((item) => ({
        id: item.assetId,
        type: item.type,
        name: item.name,
        assetKind: item.assetKind,
      })),
    [mentionCatalog],
  );
  const structuredView = canvasStructuredPromptView(prompt, mentionCatalog, t);
  const editableName = node.kind === "asset" || node.kind === "derived";
  const dirty = prompt !== node.prompt || (editableName && name !== node.name);
  // 指令改图（图生图）只对已有图片产物的图片类节点开放。
  const canEdit =
    (node.kind === "asset" || node.kind === "derived" || node.kind === "storyboard") &&
    node.media.kind === "image" &&
    !!node.media.src;
  // 精修路由按候选取来源：没有选中候选时入口保留但禁用。
  const editSource = refineEditCandidate(node.candidates);
  const generateLabel =
    node.kind === "track" ? t.generateVideo : node.media.src ? t.repaint : t.generateImage;
  const generateState = taskButtonState({
    label: generateLabel,
    activeLabel: t.generating,
    active: generationActive,
    submitting: generationSubmitting,
    disabled: busy || !canGenerateCanvasNode(node),
  });
  const editState = taskButtonState({
    label: t.applyEdit,
    activeLabel: t.generating,
    active: generationActive,
    submitting: editSubmitting,
    disabled: busy || !instruction.trim() || !editSource,
  });
  const promptState = taskButtonState({
    label: promptButtonLabel(t, Boolean(prompt.trim())),
    activeLabel: t.generating,
    active: promptActive,
    submitting: promptSubmitting,
    disabled: busy,
  });
  const audioState = taskButtonState({
    label: t.generateAudio,
    activeLabel: t.generating,
    active: audioActive,
    submitting: audioSubmitting,
    disabled: busy || !node.dialogue?.trim(),
  });

  return (
    <div className="flex w-full min-w-0 flex-col gap-3 p-3">
      <div className="flex items-center gap-2">
        <NodeKindDot kind={node.kind} />
        {node.index && (
          <span className="shrink-0 font-mono text-11 text-fg-subtle">{node.index}</span>
        )}
        <span className="flex-1 truncate text-14 font-medium text-fg-heading" title={node.title}>
          {node.title}
        </span>
        <button
          type="button"
          className="btn-ghost px-1.5 py-1"
          onClick={onClose}
          aria-label={t.close}
        >
          <X size={14} />
        </button>
      </div>

      {node.media.src && (
        // biome-ignore lint/a11y/useSemanticElements: cannot use <button> because video previews contain playback buttons.
        <div
          role="button"
          tabIndex={0}
          className="block w-full cursor-zoom-in"
          onClick={onPreview}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            onPreview();
          }}
        >
          <MediaPreview
            projectId={projectId}
            src={node.media.src}
            kind={node.media.kind}
            ratio={ratio}
            state={node.state}
            frame="card"
            className={canvasMediaFrameClass(node.state)}
          />
        </div>
      )}

      {(node.candidates ?? []).length > 0 && (
        <MediaCandidateStrip
          projectId={projectId}
          candidates={node.candidates ?? []}
          kind={node.kind === "track" ? "video" : "image"}
          ratio={ratio}
          onSelect={onSelectCandidate}
        />
      )}

      {canGenerateCanvasNode(node) && (
        <CanvasGenerationControls
          projectId={projectId}
          nodeKind={node.kind}
          nodeId={node.refId}
          model={model}
          onModel={onModel}
          authoringModel={authoringModel}
          onAuthoringModel={onAuthoringModel}
        />
      )}
      <CanvasCandidateDetails
        candidates={node.candidates ?? []}
        prompt={prompt}
        onApply={setPrompt}
      />
      {saveError && (
        <p role="alert" className="text-12 text-status-danger-fg">
          {saveError}
        </p>
      )}
      {editableName && (
        <label className="block space-y-1">
          <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.nameLabel}</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      )}

      <div className="block space-y-1">
        <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.prompt}</span>
        <MentionTextarea
          projectId={projectId}
          className={`input min-h-24 w-full resize-y font-mono ${
            node.kind === "asset" || node.kind === "derived" ? "text-10" : "text-11"
          }`}
          value={prompt}
          onChange={setPrompt}
          catalog={editorCatalog}
        />
      </div>
      <details>
        <summary className="cursor-pointer text-12 text-fg-muted">
          {t.canvasStructuredPrompt}
        </summary>
        {structuredView === null ? (
          <PromptSlotEditor text={prompt} onApply={setPrompt} />
        ) : (
          // 结构化 JSON 提示词无法拆进六个槽位：只读展示本地化小节，编辑走上面的提示词框。
          <pre
            data-testid="canvas-structured-prompt"
            className="max-h-48 overflow-auto whitespace-pre-wrap rounded-xl border border-line bg-panel p-3 text-12 text-fg-muted"
          >
            {structuredView}
          </pre>
        )}
      </details>
      <div className="flex gap-2">
        <button
          type="button"
          className="btn flex-1 justify-center text-12"
          disabled={busy || saving || !dirty}
          onClick={() => void saveThen()}
        >
          {t.save}
        </button>
      </div>
      {promptError && <p className="text-12 text-status-danger-fg">{promptError}</p>}

      {canEdit && (
        <label className="block space-y-1 border-t border-line pt-3">
          <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.editImage}</span>
          <textarea
            className="input min-h-12 resize-y text-11"
            placeholder={t.editImageHint}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary w-full justify-center text-12"
            disabled={editState.disabled}
            onClick={() => {
              if (!editSource) return;
              onEdit(instruction.trim(), editSource.id);
              setInstruction("");
            }}
          >
            {editState.busy ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />}
            {editState.label}
          </button>
        </label>
      )}

      <div className="flex flex-wrap gap-2 border-t border-line pt-3">
        <button
          type="button"
          className="btn-ghost bg-surface px-2 py-1.5 text-12"
          disabled={generateState.disabled || saving}
          onClick={() => void saveThen(onGenerate)}
        >
          {generateState.busy ? (
            <Loader2 size={13} className="animate-spin" />
          ) : node.kind === "track" ? (
            <Film size={13} />
          ) : node.media.src ? (
            <RefreshCw size={13} />
          ) : (
            <ImageIcon size={13} />
          )}
          {generateState.label}
        </button>
        {(node.kind === "track" ||
          node.kind === "asset" ||
          node.kind === "derived" ||
          node.kind === "storyboard") && (
          <button
            type="button"
            className="btn-ghost bg-surface px-2 py-1.5 text-12"
            disabled={promptState.disabled || saving}
            onClick={onGeneratePrompt}
          >
            {promptState.busy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Wand2 size={13} />
            )}
            {promptState.label}
          </button>
        )}
        {node.kind === "derived" && (
          <>
            <button
              type="button"
              className="btn-ghost bg-surface px-2 py-1.5 text-12"
              disabled={busy}
              onClick={onResync}
              title={t.resyncReference}
            >
              <RefreshCw size={13} />
              {t.resyncReference}
            </button>
            <button
              type="button"
              className="btn-ghost bg-surface px-2 py-1.5 text-12"
              disabled={busy || !node.media.src}
              onClick={onPromote}
              title={t.promoteVariation}
            >
              <ArrowUp size={13} />
              {t.promoteVariation}
            </button>
          </>
        )}
        {node.kind === "storyboard" && (
          <button
            type="button"
            className="btn-ghost bg-surface px-2 py-1.5 text-12"
            disabled={audioState.disabled}
            title={node.dialogue?.trim() ? undefined : t.empty}
            onClick={onGenerateAudio}
          >
            {audioState.busy ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Volume2 size={13} />
            )}
            {audioState.label}
          </button>
        )}
        <button
          type="button"
          className="btn-ghost btn-sm bg-surface text-status-danger-fg"
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={13} />
          {t.delete}
        </button>
      </div>

      {node.kind === "asset" && (
        <VariationCreator count={variationCount} busy={busy} onCreate={onAddVariation} />
      )}

      {node.kind === "storyboard" && node.audioPath && (
        <MediaPreview
          projectId={projectId}
          src={node.audioPath}
          kind="audio"
          ratio={ratio}
          state={node.audioState ?? "succeeded"}
          frame="card"
          className="w-full"
        />
      )}

      {node.kind === "storyboard" && (node.audioCandidates ?? []).length > 0 && (
        <MediaCandidateStrip
          projectId={projectId}
          storyboardId={node.refId}
          candidates={node.audioCandidates ?? []}
          kind="audio"
          ratio={ratio}
          onSelect={onSelectCandidate}
        />
      )}

      {edges.length > 0 && (
        <div className="space-y-1 border-t border-line pt-3">
          <p className="text-11 uppercase tracking-wide text-fg-subtle">{t.connect}</p>
          {edges.map((e) => {
            const otherId = e.from === node.id ? e.to : e.from;
            const other = nodeById.get(otherId);
            const isAsset = other?.kind === "asset" || other?.kind === "derived";
            const asset = isAsset ? resolveAssetConnectionDisplay(otherId, nodeById) : null;
            return (
              <div key={e.id} className="flex items-center gap-2 rounded-lg bg-surface px-2 py-1">
                <span className="flex-1 truncate text-11 text-fg-muted">
                  {asset ? <CanvasAssetConnectionLabel {...asset} /> : (other?.title ?? otherId)}
                </span>
                <button
                  type="button"
                  className="btn-ghost btn-xs text-status-danger-fg"
                  title={t.unlink}
                  disabled={busy}
                  onClick={() => e.payload && onUnlink(e.payload)}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const colForKind = (kind: NodeKind): "left" | "mid" | "right" =>
  kind === "storyboard" ? "mid" : kind === "track" ? "right" : "left";

const trackAspectColumn = (node: CanvasNode): "landscape" | "portrait" =>
  node.kind === "track" && node.aspectRatio === "9:16" ? "portrait" : "landscape";

/** 轨道的画幅解析梯子：轨道行自带的画幅 → 项目画幅 → 默认横画幅；非轨道节点返回 null。 */
function canvasTrackAspect(
  node: Pick<CanvasNode, "kind" | "aspectRatio" | "aspectSource">,
  projectRatio: string,
): { aspect: string; source: TrackAspectSource } | null {
  if (node.kind !== "track") return null;

  const trackAspect = node.aspectRatio?.trim();
  if (trackAspect) return { aspect: trackAspect, source: node.aspectSource ?? "track" };

  const projectAspect = projectRatio.trim();
  if (projectAspect) return { aspect: projectAspect, source: "project" };

  return { aspect: DEFAULT_VIDEO_RATIO, source: "default" };
}

// ── 自动布局几何 ─────────────────────────────────────────────────────────────────
/** 变体节点相对基础资产列向右缩进的像素数（px），让「基础 + 变体」看起来是一簇。 */
const VAR_INDENT = 28;

/**
 * 算出一张自动布局的位置表：变体始终缩进排在它基础资产的正下方（同一簇）。
 * `type` 把每种类型放进自己的列；`scene` 按分镜场次切成纵向带，资产与轨道跟随它们所连分镜的场次。
 * `promoMode` 时把竖屏轨单独分到第四列（见 `scopedLayout` 的 `splitTracks`）。
 */
function computeAutoLayout(
  nodes: CanvasNode[],
  edges: Edge[],
  ratio: string,
  mode: LayoutMode,
  splitTracks = false,
): Record<string, XY> {
  const pos: Record<string, XY> = {};

  // 变体按基础资产分组，保持节点（即创建）顺序。
  const variationsByBase = new Map<string, CanvasNode[]>();
  for (const n of nodes) {
    if (n.kind === "derived" && n.baseAssetId) {
      const arr = variationsByBase.get(n.baseAssetId) ?? [];
      arr.push(n);
      variationsByBase.set(n.baseAssetId, arr);
    }
  }
  const placed = new Set<string>();

  /** 放一个基础资产和它缩进的变体，返回这一簇之后的下一个 y。 */
  const placeAssetCluster = (base: CanvasNode, y: number): number => {
    pos[base.id] = { x: COL_X.left, y };
    placed.add(base.id);
    let next = y + nodeDimensions(base, ratio).height + ROW_GAP;
    for (const v of variationsByBase.get(base.refId) ?? []) {
      pos[v.id] = { x: COL_X.left + VAR_INDENT, y: next };
      placed.add(v.id);
      next += nodeDimensions(v, ratio).height + ROW_GAP;
    }
    return next;
  };

  /** 在给定范围内排一遍：左列资产簇、中列分镜、右列轨道（promo 时竖屏轨另起一列），返回该范围的最大列高。 */
  const scopedLayout = (scope: CanvasNode[], top: number): number => {
    let leftY = top;
    for (const n of scope) if (n.kind === "asset") leftY = placeAssetCluster(n, leftY);
    // 基础资产不在本范围内的变体，以及其他散落的左列节点，按原顺序继续往下放
    for (const n of scope) {
      if (placed.has(n.id) || colForKind(n.kind) !== "left") continue;
      pos[n.id] = { x: COL_X.left + (n.kind === "derived" ? VAR_INDENT : 0), y: leftY };
      placed.add(n.id);
      leftY += nodeDimensions(n, ratio).height + ROW_GAP;
    }
    let midY = top;
    let rightY = top;
    let portraitY = top;
    for (const n of scope) {
      if (n.kind === "storyboard") {
        pos[n.id] = { x: COL_X.mid, y: midY };
        midY += nodeDimensions(n, ratio).height + ROW_GAP;
      } else if (n.kind === "track") {
        if (splitTracks && trackAspectColumn(n) === "portrait") {
          pos[n.id] = { x: COL_X.portrait, y: portraitY };
          portraitY += nodeDimensions(n, ratio).height + ROW_GAP;
        } else {
          pos[n.id] = { x: COL_X.right, y: rightY };
          rightY += nodeDimensions(n, ratio).height + ROW_GAP;
        }
      }
    }
    return Math.max(leftY, midY, rightY, portraitY);
  };

  if (mode === "type") {
    scopedLayout(nodes, 40);
    return pos;
  }

  const sceneByNode = buildSceneMap(nodes, edges);
  // 变体跟随其基础资产的场次，保证同一簇落在同一条带里。
  for (const n of nodes) {
    if (n.kind === "derived" && n.baseAssetId) {
      const baseScene = sceneByNode.get(`as:${n.baseAssetId}`);
      if (baseScene != null) sceneByNode.set(n.id, baseScene);
    }
  }
  const scenes = [...new Set(nodes.map((n) => sceneByNode.get(n.id) ?? 0))].sort((a, b) => a - b);
  let bandTop = 40;
  for (const scene of scenes) {
    const scope = nodes.filter((n) => (sceneByNode.get(n.id) ?? 0) === scene && !placed.has(n.id));
    bandTop = scopedLayout(scope, bandTop) + ROW_GAP * 2;
  }
  return pos;
}

/** 给每个节点定一个场次号：分镜用自己的 `sceneNo`，资产与轨道跟随所连分镜的场次，取不到记 0。 */
function buildSceneMap(nodes: CanvasNode[], edges: Edge[]): Map<string, number> {
  const sceneByNode = new Map<string, number>();
  const sbScene = new Map<string, number>();
  for (const n of nodes) {
    if (n.kind === "storyboard" && n.sceneNo != null) {
      sbScene.set(n.id, n.sceneNo);
      sceneByNode.set(n.id, n.sceneNo);
    }
  }
  for (const e of edges) {
    if (e.kind === "storyboard_asset") {
      const scene = sbScene.get(e.from); // from = 分镜，to = 资产/衍生
      if (scene != null && !sceneByNode.has(e.to)) sceneByNode.set(e.to, scene);
    } else if (e.kind === "track_storyboard") {
      const scene = sbScene.get(e.to); // from = 轨道，to = 分镜
      if (scene != null && !sceneByNode.has(e.from)) sceneByNode.set(e.from, scene);
    }
  }
  return sceneByNode;
}

/** 派生资产能表示的变体类别；与 `assets/[assetId]/derive` 的取值保持一致。 */
const VARIATION_KINDS = [
  "outfit",
  "expression",
  "injured",
  "age",
  "time_of_day",
  "damaged",
  "pose",
  "other",
] as const;

/**
 * 为基础资产建一张变体：选类别、填名字，可选补一句提示词备注。
 * 变体的参考图由服务端沿用基础资产，生成时不会跑偏。
 */
function VariationCreator({
  count,
  busy,
  onCreate,
}: {
  count: number;
  busy: boolean;
  onCreate: (kind: string, name: string, prompt: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<string>("outfit");
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");

  return (
    <div className="space-y-2 border-t border-line pt-3">
      <button
        type="button"
        className="btn-ghost btn-sm w-full justify-start bg-surface"
        onClick={() => setOpen((v) => !v)}
      >
        <Plus size={13} />
        {t.addDerived}
        {count > 0 && <span className="ml-auto text-status-warning-fg">◇ {count}</span>}
      </button>
      {open && (
        <div className="space-y-2 rounded-xl bg-surface p-2">
          <select className="input text-12" value={kind} onChange={(e) => setKind(e.target.value)}>
            {VARIATION_KINDS.map((k) => (
              <option key={k} value={k}>
                {(t as Record<string, string>)[`variationKind_${k}`] ?? k}
              </option>
            ))}
          </select>
          <input
            className="input text-12"
            placeholder={t.nameLabel}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            className="input text-12 min-h-16 resize-y"
            placeholder={t.prompt}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary w-full justify-center text-12"
            disabled={busy || !name.trim()}
            onClick={() => {
              onCreate(kind, name.trim(), prompt.trim());
              setName("");
              setPrompt("");
              setOpen(false);
            }}
          >
            {t.create}
          </button>
        </div>
      )}
    </div>
  );
}

/** 节点类型的小圆点色标，颜色映射来自 `canvasGraph.nodeKindColor`。 */
function NodeKindDot({ kind }: { kind: NodeKind }) {
  return <span className={["h-2 w-2 shrink-0 rounded-full", nodeKindColor(kind)].join(" ")} />;
}

/** 拖线落到空白处弹出的建节点菜单：选类型（变体要多填名字与类别）后调 `onCreate`。 */
function ConnectedNodeMenu({
  sourceTitle,
  options,
  screen,
  busy,
  failed,
  onClose,
  onCreate,
}: {
  sourceTitle: string;
  options: CanvasCreateNodeKind[];
  screen: XY;
  busy: boolean;
  failed: boolean;
  onClose: () => void;
  onCreate: (
    nodeType: CanvasCreateNodeKind,
    details?: { name?: string; variationKind?: string },
  ) => void;
}) {
  const { t } = useI18n();
  const [variationOpen, setVariationOpen] = useState(false);
  const [name, setName] = useState("");
  const [variationKind, setVariationKind] = useState("other");
  return (
    <div
      className="absolute z-40 max-h-[calc(100%-1rem)] w-56 space-y-2 overflow-y-auto rounded-xl border border-line bg-raised p-2 shadow-menu"
      style={{ left: screen.x, top: screen.y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-12 font-medium text-fg-heading">{t.createConnectedNode}</p>
          <p className="truncate text-10 text-fg-subtle" title={sourceTitle}>
            {sourceTitle}
          </p>
        </div>
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={onClose}
          aria-label={t.close}
          title={t.close}
        >
          <X size={12} />
        </button>
      </div>
      {!variationOpen && (
        <div className="grid gap-1">
          {options.map((option) => (
            <button
              key={option}
              type="button"
              className="btn-ghost btn-sm w-full justify-start"
              disabled={busy}
              onClick={() => {
                if (option === "derived") setVariationOpen(true);
                else onCreate(option);
              }}
            >
              <Plus size={12} />
              {option === "derived"
                ? t.addDerived
                : option === "storyboard"
                  ? t.newStoryboard
                  : t.videoTracks}
            </button>
          ))}
        </div>
      )}
      {variationOpen && (
        <div className="space-y-2">
          <input
            className="input"
            value={name}
            placeholder={t.nameLabel}
            onChange={(event) => setName(event.target.value)}
          />
          <select
            className="input"
            value={variationKind}
            onChange={(event) => setVariationKind(event.target.value)}
          >
            {[
              "outfit",
              "expression",
              "injured",
              "age",
              "time_of_day",
              "damaged",
              "pose",
              "other",
            ].map((kind) => (
              <option key={kind} value={kind}>
                {t[`variationKind_${kind}` as keyof typeof t]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn w-full justify-center text-12"
            disabled={busy || !name.trim()}
            onClick={() => onCreate("derived", { name: name.trim(), variationKind })}
          >
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
            {t.create}
          </button>
        </div>
      )}
      {failed && <p className="text-11 text-status-danger-fg">{t.state_failed}</p>}
    </div>
  );
}

/** 工具栏的「新建资产」下拉：类型、名字、提示词三项；名字为空则提交按钮禁用。 */
function NewAssetButton({
  onCreate,
  disabled,
}: {
  onCreate: (v: { type: string; name: string; prompt: string }) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [type, setType] = useState("character");
  const [prompt, setPrompt] = useState("");
  return (
    <div className="relative">
      <button
        type="button"
        className="btn btn-secondary px-2 py-1.5 text-12"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Plus size={14} />
        {t.newAsset}
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-1 w-56 space-y-2 rounded-xl border border-line bg-raised p-2 shadow-menu">
          <input
            className="input"
            placeholder={t.nameLabel}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
            {["character", "scene", "prop", "clip", "audio"].map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <input
            className="input"
            placeholder={t.prompt}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <button
            type="button"
            className="btn w-full justify-center"
            disabled={!name}
            onClick={() => {
              onCreate({ type, name, prompt });
              setName("");
              setPrompt("");
              setOpen(false);
            }}
          >
            {t.create}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 检查器连接列表显示用：把资产/衍生节点收成展示信息。
 * 衍生资产没有自己的 `assetType`，按基础资产取；其他类型返回 null，调用方改显示标题。
 */
function resolveAssetConnectionDisplay(
  nodeId: string,
  nodeById: Map<string, CanvasNode>,
): AssetConnectionDisplay | null {
  const node = nodeById.get(nodeId);
  if (!node || (node.kind !== "asset" && node.kind !== "derived")) return null;
  const assetType =
    node.kind === "derived" && node.baseAssetId
      ? nodeById.get(`as:${node.baseAssetId}`)?.assetType
      : node.assetType;
  return {
    assetId: node.refId,
    assetKind: node.kind === "derived" ? "derived_asset" : "asset",
    name: node.name,
    assetType,
  };
}
