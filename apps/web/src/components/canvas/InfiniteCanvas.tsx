"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { type MediaCandidate, MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { MentionTextarea } from "@/components/MentionTextarea";
import { PromptSlotEditor } from "@/components/PromptSlotEditor";
import { useAgentConversations } from "@/components/agent/useAgentConversations";
import { api } from "@/lib/api";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import { confirmRegenerate, promptGenerationMode } from "@/lib/client/promptGeneration";
import {
  type TaskLike,
  isEquivalentTaskActive,
  latestObjectPromptFailure,
  promptButtonLabel,
  taskButtonState,
} from "@/lib/client/taskButtons";
import {
  invalidateTaskSubmissionQueries,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { TrackAspectSource } from "@/lib/server/trackAspect";
import { useChat } from "@ai-sdk/react";
import { isActiveGenerationState } from "@markartland/shared/enums";
import { DEFAULT_VIDEO_RATIO, assetSheetAspectForType } from "@markartland/shared/projectOptions";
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
import { CanvasAssetConnectionLabel } from "./CanvasAssetConnectionLabel";
import { CanvasCandidateDetails } from "./CanvasCandidateDetails";
import type { CanvasCardData } from "./CanvasCard";
import { CanvasConnectPicker } from "./CanvasConnectPicker";
import { CanvasGenerationControls } from "./CanvasGenerationControls";
import { CanvasInspectorPanel } from "./CanvasInspectorPanel";
import { CanvasShortcutOverlay } from "./CanvasShortcutOverlay";
import { CanvasSnapGuides } from "./CanvasSnapGuides";
import { CanvasToolbar } from "./CanvasToolbar";
import { CanvasWaterfallView } from "./CanvasWaterfallView";
import { nextCandidateId } from "./canvasCandidateCycle";
import { CanvasCheckpointSaver, CanvasCommandStack } from "./canvasCommandStack";
import { type ConnectReasonKey, invalidConnectReason } from "./canvasConnectReason";
import {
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
import {
  type CanvasPointerSample,
  type DisposeCanvasPointerSession,
  beginCanvasPointerSession,
} from "./canvasPointerSession";
import { resolveRegenerateFlow } from "./canvasRegenerateGate";
import { relationHighlight } from "./canvasRelationHighlight";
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
import { bindCanvasWheel, fitCanvasBounds, wheelZoomFactor, zoomCanvasAt } from "./canvasViewport";
import { groupWaterfallItems } from "./canvasWaterfallGrouping";

/*
 * Infinite canvas for one script episode. Nodes are a live view over the
 * episode's assets, storyboards, and video tracks; edges are the real
 * storyboard→asset and track→storyboard associations. Only node positions and
 * the viewport are persisted (per episode). Every action dispatches the same
 * generation/link/CRUD workflows used elsewhere in the app, so the canvas is a
 * full editing surface — not a read-only view.
 */

type NodeKind = CanvasNodeKind;

interface CanvasNode {
  id: string; // `${prefix}:${refId}`, prefix: as|da|sb|tr|rs|op|gt|gr|nt
  kind: NodeKind;
  refId: string;
  title: string;
  /** short positional code (e.g. "1-2" scene-shot, "#3" track) shown as a dim
   *  chip before the title; assets have real names and omit it */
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
  /** storyboard dialogue line + its generated audio (TTS) */
  dialogue?: string;
  audioPath?: string | null;
  audioState?: string;
  /** promo workbench delivery aspect; legacy tracks leave this unset */
  aspectRatio?: string | null;
  /** Optional resolved source supplied by a track view; absent legacy rows use the same ladder locally. */
  aspectSource?: TrackAspectSource | null;
  /** storyboard scene number, used by the "by scene" auto-layout */
  sceneNo?: number;
  /** stable creation timestamp; used as a tiebreaker sort key (waterfall view) */
  createdAt: number;
  /** production order for storyboard/track; used as a stable sort key (waterfall view) */
  orderIndex?: number;

  // ── 视听创作方案 (Audio-Visual Creative Plan) properties ──────────────
  /** Whether this node's output has native audio (H3/Seedance native audio+video).
   *  true = output contains embedded audio stream; false/undefined = no audio or
   *  legacy audio (TTS/lipsync). Read from model mode/deployment snapshot. */
  hasNativeAudio?: boolean;
  /** Operation sub-kind for "operation" nodes: prepare | generate | assess |
   *  repair | compose | deliver */
  operationKind?: "prepare" | "generate" | "assess" | "repair" | "compose" | "deliver";
  /** Gate sub-kind for "gate" nodes: material | model | review | quality */
  gateKind?: "material" | "model" | "review" | "quality";
  /** Resource sub-kind for "resource" nodes: image | video | audio */
  resourceKind?: "image" | "video" | "audio";
  /** Model mode for native audio+video generation: h3_fl2va, h3_ref2va,
   *  seedance_text, seedance_reference, seedance_edit, seedance_extend */
  nativeMode?: string;
  /** Deployment binding id used for this operation (e.g. "h3.local.comfy.fl2va") */
  deploymentId?: string;
  /** Whether this is a legacy-only node type (tts_generation, video_lipsync,
   *  standalone voice_binding) — new graphs must not create these. */
  legacyOnly?: boolean;
}

type LayoutMode = "type" | "scene";

/**
 * The badge vocabulary is the UI projection of resolveTrackAspect's source
 * union. `satisfies` makes adding/removing a resolver layer a compile-time
 * change in this owner instead of a silently stale label map.
 */
export const TRACK_ASPECT_SOURCE_BADGES = {
  request: "canvasAspectSource_request",
  track: "canvasAspectSource_track",
  project: "canvasAspectSource_project",
  default: "canvasAspectSource_default",
} satisfies Record<TrackAspectSource, keyof Dict>;

const TRACK_ASPECT_LOOKUP_DEPTH = {
  request: 1,
  track: 2,
  project: 3,
  default: 4,
} satisfies Record<TrackAspectSource, number>;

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

interface Edge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  /** body sent to DELETE /canvas/link to remove this edge; absent for
   *  structural edges (asset→variation) that are not user-removable */
  payload?: Record<string, unknown>;
}

interface XY {
  x: number;
  y: number;
}

interface CanvasLocalState {
  positions: Record<string, XY>;
  viewport: ViewState;
  selection: string[];
}

interface AssetConnectionDisplay {
  assetId: string;
  assetKind: "asset" | "derived_asset";
  name: string;
  assetType?: string;
}

interface CanvasLightboxItem {
  kind: MediaKind;
  src: string;
  ratio: string;
}

const COL_X: Record<"left" | "mid" | "right" | "portrait", number> = {
  left: 40,
  mid: 460,
  right: 780,
  portrait: 1120,
};
const ROW_GAP = 60;
const NODE_CLICK_MOVE_THRESHOLD = 4;
const CANVAS_HISTORY_LIMIT = 80;

const activeCanvasTasksRefetch = activeOnlyQueryRefetchInterval<{ tasks: TaskLike[] }>(
  1500,
  (data) => data?.tasks,
);

function nodePreviewRatio(node: CanvasNode, projectRatio: string): string {
  if (node.kind === "asset" && node.assetType !== "clip" && node.assetType !== "audio")
    return assetSheetAspectForType(node.assetType);
  if (node.kind === "derived") return assetSheetAspectForType(null);
  return projectRatio;
}

function nodeDimensions(node: CanvasNode, projectRatio: string) {
  return canvasNodeDimensions({
    previewRatio: nodePreviewRatio(node, projectRatio),
    projectRatio,
  });
}

interface AssetRow {
  id: string;
  type: string;
  name: string;
  prompt: string;
  generationState: string;
  generatedImagePath: string | null;
  referenceImagePath: string | null;
  filePath: string | null;
  createdAt: number;
}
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
interface StoryboardRow {
  id: string;
  sceneNo: number;
  order: number;
  visualPrompt: string;
  subtitle: string;
  imagePath: string | null;
  generationState: string;
  audioPath: string | null;
  audioState: string;
}
interface StoryboardAssetLink {
  storyboardId: string;
  assetId: string;
  assetKind?: string;
  order?: number;
}
interface TrackRow {
  model?: string | null;
  id: string;
  order: number;
  prompt: string;
  state: string;
  selectedCandidateId: string | null;
  storyboardImagePath: string | null;
  aspectRatio?: string | null;
  aspectSource?: TrackAspectSource | null;
}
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
interface TrackStoryboardLink {
  videoTrackId: string;
  storyboardId: string;
}

function canGenerateCanvasNode(node: CanvasNode): boolean {
  if (node.kind === "asset") return node.assetType !== "clip" && node.assetType !== "audio";
  // 视听创作方案 nodes are always actionable if they have an operation kind
  if (node.kind === "operation") return true;
  if (node.legacyOnly) return false;
  return true;
}

function nodeTaskTarget(node: CanvasNode): { type: string; kind: string; id: string } {
  if (node.kind === "asset")
    return { type: "asset_image_generation", kind: "asset", id: node.refId };
  if (node.kind === "derived")
    return { type: "derived_asset_generation", kind: "derived_asset", id: node.refId };
  if (node.kind === "storyboard")
    return { type: "storyboard_image_generation", kind: "storyboard", id: node.refId };
  if (node.kind === "operation") {
    // Native audio+video operation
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
 * The canvas must use the same prompt-generation entrypoint as every other
 * surface. Keep request construction separate from the mutation so the
 * inspector cannot grow a page-local prompt template or a task-type bypass.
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
 * Runs the selected-node submission sequence without allowing one rejected
 * request to prevent later eligible nodes from reaching their existing owner.
 * The caller decides how to surface the collected failures.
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
  // The pannable transform layer. During a drag we write its transform
  // directly (rAF-throttled) instead of calling setView per mousemove, so the
  // whole node tree (each node renders a MediaPreview) doesn't reconcile every
  // frame. React state is committed once on mouseup.
  const transformRef = useRef<HTMLDivElement>(null);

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
        };
      }>(`/api/projects/${projectId}/canvas/${episodeId}`),
  });
  const tasksQ = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: activeCanvasTasksRefetch,
  });
  const taskRows = tasksQ.data?.tasks ?? [];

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
      const sbName = desc
        ? interpolateMessage(t.canvasStoryboardNodeWithDesc, { index: sbIndex, desc })
        : interpolateMessage(t.canvasStoryboardNodeName, { index: sbIndex });
      nodes.push({
        id: `sb:${s.id}`,
        kind: "storyboard",
        refId: s.id,
        title: sbName,
        index: sbIndex,
        subtitle: s.visualPrompt,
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
    // Structural base→variation edges (display-only; not user-removable).
    for (const d of assetsQ.data?.derivedAssets ?? []) {
      const from = `as:${d.baseAssetId}`;
      const to = `da:${d.id}`;
      if (ids.has(from) && ids.has(to))
        edges.push({ id: `${from}~>${to}`, from, to, kind: "asset_variation" });
    }

    return { nodes, edges };
  }, [assetsQ.data, storyboards.data, tracksQ.data, t]);

  const [layoutMode, setLayoutMode] = useState<LayoutMode>("type");
  const autoPos = useMemo(
    () => computeAutoLayout(nodes, edges, ratio, layoutMode, promoMode),
    [nodes, edges, ratio, layoutMode, promoMode],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const saved = layoutQ.data?.layout?.positions ?? {};
  const [overrides, setOverrides] = useState<Record<string, XY>>({});
  const posOf = useCallback(
    (id: string): XY => overrides[id] ?? saved[id] ?? autoPos[id] ?? { x: 40, y: 40 },
    [overrides, saved, autoPos],
  );

  /* ── viewport ─────────────────────────────────────────────────────────── */
  const [view, setView] = useState<ViewState>({ x: 0, y: 0, scale: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const screenToWorld = useCallback((clientX: number, clientY: number): XY => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    const v = viewRef.current;
    const left = rect?.left ?? 0;
    const top = rect?.top ?? 0;
    return { x: (clientX - left - v.x) / v.scale, y: (clientY - top - v.y) / v.scale };
  }, []);

  /* ── selection ────────────────────────────────────────────────────────── */
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selectedList = useMemo(() => [...selected], [selected]);
  const soleNode = selectedList.length === 1 ? nodeById.get(selectedList[0] ?? "") : undefined;
  const historyRef = useRef<CanvasCommandStack<CanvasLocalState> | null>(null);
  const [, refreshHistory] = useState(0);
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
  const [closedInspector, setClosedInspector] = useState<string | null>(null);
  const [nodeModels, setNodeModels] = useState<Record<string, string | null>>({});
  const [authoringModels, setAuthoringModels] = useState<Record<string, string | null>>({});
  const drafts = useRef<Record<string, { prompt: string; name: string }>>({});
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    nodeId: string | null;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const seeded = useRef(false);

  /* ── waterfall view: mode/density/panel-width preference, filters, media
   * ratios ──────────────────────────────────────────────────────────────
   * View preferences are read from the same layout blob as positions/
   * viewport (D-002) and share one serial debounced writer
   * (canvasLayoutPersistence.ts), so position and preference patches cannot
   * overwrite each other. Scene/kind/keyword filters are
   * intentionally NOT persisted (they're a transient browsing context).
   */
  const [viewPrefs, setViewPrefsState] = useState<CanvasViewPrefs>(() => parseViewPrefs(undefined));
  const [mediaRatios, setMediaRatios] = useState<Record<string, number>>({});
  const [filterScenes, setFilterScenes] = useState<number[] | null>(null);
  const [filterKinds, setFilterKinds] = useState<CanvasNodeKind[] | null>(null);
  const [keyword, setKeyword] = useState("");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [waterfallResetKey, setWaterfallResetKey] = useState(0);

  const viewWriterRef = useRef<ReturnType<typeof createLayoutWriter> | null>(null);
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

  /* ── waterfall projection: nodes/edges never leave this file; the waterfall
   * modules only receive the plain contract defined in canvasViewModel.ts
   * (D-028/D-029/D-030) ─────────────────────────────────────────────────── */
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
  // Nodes hidden by an active filter are also hidden in the graph view
  // (design要点⑤), but every existing interaction (marquee, keyboard nav,
  // drag, fitView bounds) keeps operating on the full node set — filtering
  // is render-only, so B1–B3 mechanics are unchanged.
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

  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSave = useRef<CanvasLocalState | null>(null);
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
  const flushPersist = useCallback(() => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    const pending = pendingSave.current;
    pendingSave.current = null;
    if (pending) void saverRef.current?.enqueue(pending);
  }, []);
  const persist = useCallback(
    (state: CanvasLocalState) => {
      pendingSave.current = state;
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flushPersist, 600);
    },
    [flushPersist],
  );

  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [pointer, setPointer] = useState<XY | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
  const [shortcutOpen, setShortcutOpen] = useState(false);
  const [marquee, setMarquee] = useState<{ a: XY; b: XY } | null>(null);
  const [lightbox, setLightbox] = useState<CanvasLightboxItem | null>(null);
  const inputTargetRef = useRef<string | null>(null);
  const [connectTarget, setConnectTarget] = useState<{
    id: string;
    valid: boolean;
    reason: ReturnType<typeof invalidConnectReason>;
  } | null>(null);
  const [createMenu, setCreateMenu] = useState<{
    sourceId: string;
    point: XY;
    screen: XY;
  } | null>(null);
  const activePointerSession = useRef<DisposeCanvasPointerSession | null>(null);

  useEffect(
    () => () => {
      activePointerSession.current?.();
      activePointerSession.current = null;
      flushPersist();
      void viewWriterRef.current?.flush().catch(() => {});
    },
    [flushPersist],
  );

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

  const setAndPersistView = (next: ViewState) => {
    const state = recordLocalState(localState(), localState({ ...saved, ...overrides }, next));
    persist(state);
  };

  const startPan = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    setCreateMenu(null);
    setContextMenu(null);
    // Shift-drag on empty space draws a marquee selection instead of panning.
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
    const paint = () => {
      frame = 0;
      const el = transformRef.current;
      if (el) el.style.transform = `translate(${last.x}px, ${last.y}px) scale(${last.scale})`;
    };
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

  const boundsAt = (node: CanvasNode, position: XY): NodeBounds => {
    const dimensions = nodeDimensions(node, ratio);
    return {
      id: node.id,
      x: position.x,
      y: position.y,
      width: dimensions.width,
      height: dimensions.height,
    };
  };

  const startDrag = (e: React.PointerEvent<HTMLDivElement>, id: string) => {
    e.stopPropagation();
    if (e.button !== 0 || !e.isPrimary) return;
    const control = (e.target as Element).closest(
      "button, input, textarea, select, a, [role='button'], [contenteditable='true']",
    );
    if (control && control !== e.currentTarget) return;
    setCreateMenu(null);
    const modifier = e.shiftKey || e.metaKey || e.ctrlKey;
    // Drag the whole current selection if the grabbed node is part of it.
    const group = !modifier && selected.has(id) && selected.size > 1 ? [...selected] : [id];
    const startScreen = { x: e.clientX, y: e.clientY };
    const startWorld = screenToWorld(e.clientX, e.clientY);
    const origins = new Map(group.map((nid) => [nid, posOf(nid)]));
    const latest = new Map(origins);
    const beforeDrag = localState();
    const snapEligible = group.length === 1;
    let lastScreen = startScreen;
    let moved = false;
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
          // Restore original positions without creating a history entry.
          setOverrides(beforeDrag.positions);
        }
      },
    });
  };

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
  const wheelHandlerRef = useRef<(event: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (event) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextMenu(null);
    const next = zoomCanvasAt(
      viewRef.current,
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      wheelZoomFactor(event.deltaY, event.deltaMode, rect.height),
    );
    const state = recordLocalState(localState(), localState(undefined, next), "viewport:wheel");
    persist(state);
  };
  useEffect(() => {
    if (viewPrefs.mode !== "graph" || !surfaceRef.current) return;
    return bindCanvasWheel(surfaceRef.current, (event) => wheelHandlerRef.current(event));
  }, [viewPrefs.mode]);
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
  const zoomCenter = (factor: number) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (rect)
      setAndPersistView(
        zoomCanvasAt(viewRef.current, { x: rect.width / 2, y: rect.height / 2 }, factor),
      );
  };

  /* ── auto-layout: switch arrangement / tidy ──────────────────────────── */
  const arrange = (mode: LayoutMode) => {
    setLayoutMode(mode);
    const pos = computeAutoLayout(nodes, edges, ratio, mode, promoMode);
    setOverrides(pos); // overrides win over saved → the arrangement shows at once
    const state = recordLocalState(localState(), localState({ ...saved, ...pos }));
    persist(state);
  };

  /* ── actions ──────────────────────────────────────────────────────────── */
  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["canvas-storyboards", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-assets", projectId, episodeId] });
    queryClient.invalidateQueries({ queryKey: ["canvas-tracks", projectId, episodeId] });
    invalidateTaskSubmissionQueries(queryClient, projectId);
  }, [projectId, episodeId, queryClient]);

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
      // 视听创作方案: operation and resource node generation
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
      return api(`/api/projects/${projectId}/assets/generate`, {
        method: "POST",
        json:
          node.kind === "derived"
            ? { assetIds: [], derivedAssetIds: [node.refId], model: nodeModels[node.id] ?? null }
            : { assetIds: [node.refId], model: nodeModels[node.id] ?? null },
      });
    },
    [projectId, nodeModels, savePrompt.mutateAsync],
  );

  const generate = useMutation({
    mutationFn: generateOne,
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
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

  // A node already carries a result when it has generated media (a track's
  // result is specifically a video; the image fallback is just its first frame).
  const nodeHasResult = (node: CanvasNode) =>
    node.kind === "track" ? node.media.kind === "video" && !!node.media.src : !!node.media.src;
  // Regenerating over an existing result overwrites good content — confirm
  // first, matching the delete guard. A first-time generation runs straight
  // through.
  const regenerateFlow = resolveRegenerateFlow(undefined);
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
      !(await confirm(t.regenerateConfirm))
    )
      return;
    generate.mutate(node);
  };
  const runGenerateSelected = async () => {
    const overwrites = selectedGeneratableNodes.some(nodeHasResult);
    if (overwrites && !(await confirm(t.regenerateConfirm))) return;
    generateSelected.mutate();
  };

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

  const generateAudio = useMutation({
    mutationFn: (storyboardRefId: string) =>
      api(`/api/projects/${projectId}/storyboards/tts`, {
        method: "POST",
        json: { storyboardIds: [storyboardRefId] },
      }),
    onSuccess: invalidate,
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  const selectMediaCandidate = useMutation({
    mutationFn: (candidateId: string) =>
      api(`/api/projects/${projectId}/media-candidates/${candidateId}`, { method: "PATCH" }),
    onSuccess: () => {
      setOperationMessage(null);
      invalidate();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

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

  const editImage = useMutation({
    mutationFn: (input: { kind: NodeKind; id: string; instruction: string }) =>
      api(`/api/projects/${projectId}/canvas/edit`, {
        method: "POST",
        json: {
          kind: input.kind,
          id: input.id,
          instruction: input.instruction,
          model:
            nodeModels[
              `${input.kind === "asset" ? "as" : input.kind === "derived" ? "da" : "sb"}:${input.id}`
            ] ?? null,
        },
      }),
    onSuccess: invalidate,
  });

  /* ── agent command bar: drive the project agent on the selection ──────── */
  const agentConversations = useAgentConversations(projectId, 1);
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
  const askAgent = async () => {
    const text = agentInput.trim();
    if (!text || agentBusy) return;
    // Give the shared project agent the canvas context so it targets the right
    // episode and the nodes the user has selected.
    const ctx: string[] = [`episode ${episodeId}`];
    if (selected.size > 0) {
      ctx.push(
        `selected: ${[...selected]
          .map((id) => {
            const n = nodeById.get(id);
            return n ? `${n.kind} "${n.title}" (id ${n.refId})` : id;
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

  const addDerived = useMutation({
    mutationFn: (input: { baseId: string; kind: string; name: string; prompt: string }) =>
      api(`/api/projects/${projectId}/assets/${input.baseId}/derive`, {
        method: "POST",
        json: { kind: input.kind, name: input.name, prompt: input.prompt },
      }),
    onSuccess: invalidate,
  });

  const resyncVariation = useMutation({
    mutationFn: (derivedRefId: string) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedRefId}`, {
        method: "PATCH",
        json: { resyncReference: true },
      }),
    onSuccess: invalidate,
  });

  const promoteVariation = useMutation({
    mutationFn: (derivedRefId: string) =>
      api(`/api/projects/${projectId}/assets/derived/${derivedRefId}/promote`, { method: "POST" }),
    onSuccess: invalidate,
  });

  const link = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "POST", json: body }),
    onSuccess: invalidate,
  });

  const unlink = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/projects/${projectId}/canvas/link`, { method: "DELETE", json: body }),
    onSuccess: invalidate,
  });

  const deleteNodes = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        const node = nodeById.get(id);
        if (node)
          await api(`/api/projects/${projectId}/canvas/node`, {
            method: "DELETE",
            json: { kind: node.kind, id: node.refId },
          });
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
      // Keep remaining selection so the user can retry on failed items.
    },
  });

  const removeSelected = useCallback(async () => {
    if (selected.size === 0) return;
    if (
      !(await confirm({
        title: t.deleteCanvasNodesTitle,
        message: `${t.deleteCanvasNodesBody}\n${t.selectedCount}: ${selected.size}`,
        confirmLabel: t.delete,
        destructive: true,
      }))
    )
      return;
    deleteNodes.mutate([...selected]);
  }, [
    selected,
    confirm,
    deleteNodes,
    t.delete,
    t.deleteCanvasNodesBody,
    t.deleteCanvasNodesTitle,
    t.selectedCount,
  ]);

  function tryLink(fromId: string, toId: string): boolean {
    const from = nodeById.get(fromId);
    const to = nodeById.get(toId);
    if (!from || !to) return false;
    const payload = connectionPayload(from, to);
    if (!payload) return false;
    link.mutate(payload);
    return true;
  }

  const undoCanvas = useCallback(() => {
    const state = historyRef.current?.undo();
    if (!state) return;
    applyLocalState(state);
    persist(state);
  }, [applyLocalState, persist]);
  const redoCanvas = useCallback(() => {
    const state = historyRef.current?.redo();
    if (!state) return;
    applyLocalState(state);
    persist(state);
  }, [applyLocalState, persist]);

  // Canvas-local undo/redo never synthesizes an inverse for business writes.
  // Delete/Backspace continues to dispatch the confirmed server command.
  // One owner handles all canvas shortcuts. Editable controls keep native
  // keyboard behavior.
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

  const inputAnchor = (id: string): XY => {
    const p = posOf(id);
    const node = nodeById.get(id);
    const dimensions = node
      ? nodeDimensions(node, ratio)
      : canvasNodeDimensions({ previewRatio: ratio, projectRatio: ratio });
    return { x: p.x, y: p.y + dimensions.height / 2 };
  };
  const outputAnchor = (id: string): XY => {
    const p = posOf(id);
    const node = nodeById.get(id);
    const dimensions = node
      ? nodeDimensions(node, ratio)
      : canvasNodeDimensions({ previewRatio: ratio, projectRatio: ratio });
    return { x: p.x + dimensions.width, y: p.y + dimensions.height / 2 };
  };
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
  const selectedGenerateState = taskButtonState({
    label: `${t.generateSelected} (${selectedGeneratableNodes.length})`,
    activeLabel: t.generating,
    active: selectedGenerationActive,
    submitting: generateSelected.isPending,
    disabled: selectedGeneratableNodes.length === 0,
  });

  // Variation counts per base asset, for the node badge.
  const variationCount = new Map<string, number>();
  for (const n of nodes) {
    if (n.kind === "derived" && n.baseAssetId)
      variationCount.set(n.baseAssetId, (variationCount.get(n.baseAssetId) ?? 0) + 1);
  }

  // Only removable association edges appear in the inspector's unlink list;
  // structural base→variation edges are managed by deleting the variation.
  const nodeEdges = soleNode
    ? edges.filter(
        (e) => e.kind !== "asset_variation" && (e.from === soleNode.id || e.to === soleNode.id),
      )
    : [];

  /* ── waterfall card wiring: every write still goes through the existing
   * mutations above (D-030) — CanvasCard/CanvasWaterfallView only ever see
   * typed callbacks, never a mutation or `@/lib/api` call directly. ────── */
  useEffect(() => {
    liveMediaSrcKeysRef.current = nodes
      .map((n) => n.media.src)
      .filter((src): src is string => !!src);
  }, [nodes]);

  const srcOf = useCallback((id: string) => nodeById.get(id)?.media.src ?? null, [nodeById]);
  const placeholderRatioOf = useCallback(
    (id: string) => placeholderRatioById.get(id) ?? 9 / 16,
    [placeholderRatioById],
  );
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
  const primaryOf = useCallback(
    (id: string) => {
      const node = nodeById.get(id);
      if (!node) return { busy: false, disabled: true, label: "" };
      // 视听创作方案 node labels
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
  const [connectPickerFor, setConnectPickerFor] = useState<string | null>(null);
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
    // 视听创作方案 node kind filters (T-E06-F01-036)
    { kind: "resource", label: t.canvasKindResource },
    { kind: "operation", label: t.canvasKindOperation },
    { kind: "gate", label: t.canvasKindGate },
    { kind: "group", label: t.canvasKindGroup },
    { kind: "note", label: t.canvasKindNote },
  ];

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
  const onToolbarFit = () => {
    if (viewPrefs.mode === "waterfall") {
      setWaterfallResetKey((value) => value + 1);
    } else {
      fitView();
    }
  };

  // Relation highlight is shared by both views (D-012): a hovered or
  // selected node's direct upstream/downstream lights up, everything else
  // stays dimmed. Selection takes priority over hover.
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
            className="btn-ghost px-1 text-xs"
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
          className="btn-ghost text-xs"
          onClick={() => setClosedInspector(null)}
        >
          {t.canvasEditNode}
        </button>
      )}
      <button
        type="button"
        className="btn-ghost bg-panel px-2 py-1.5 text-xs"
        disabled={!historyRef.current?.canUndo}
        onClick={undoCanvas}
        title={t.canvasUndo}
        aria-label={t.canvasUndo}
      >
        <Undo2 size={14} />
      </button>
      <button
        type="button"
        className="btn-ghost bg-panel px-2 py-1.5 text-xs"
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
            className="btn px-2 py-1.5 text-xs"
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
          <button
            type="button"
            className="btn-ghost btn-sm bg-panel text-status-danger-fg"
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
        className="btn-ghost bg-panel px-2 py-1.5 text-xs"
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
          className="btn-ghost bg-panel px-2 py-1.5 text-xs"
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

              {/* pannable surface */}
              <div
                ref={surfaceRef}
                className="h-full w-full touch-none cursor-grab overscroll-none active:cursor-grabbing"
                data-testid="canvas-surface"
                onPointerDown={startPan}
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
                  {/* edges */}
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

                  {/* marquee */}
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

                  {/* nodes */}
                  {graphNodes.map((node) => {
                    const p = posOf(node.id);
                    const isSel = selected.has(node.id);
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
                                className="w-full"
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
                </div>
              </div>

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
              className="btn-ghost justify-start text-xs"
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
              className="btn-ghost justify-start text-xs"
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
                  className="btn-ghost justify-start text-xs"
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

        {/* inspector */}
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
              onEdit={(instruction) =>
                editImage.mutate({ kind: soleNode.kind, id: soleNode.refId, instruction })
              }
              onSelectCandidate={(candidateId) => {
                if (soleNode.kind === "track") {
                  selectVideoCandidate.mutate({ trackId: soleNode.refId, candidateId });
                } else {
                  selectMediaCandidate.mutate(candidateId);
                }
              }}
            />
          </CanvasInspectorPanel>
        )}
      </div>

      {/* agent command bar — acts on the current selection */}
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
            className="btn px-2 py-1"
            disabled={agentBusy || !agentInput.trim()}
            onClick={askAgent}
            aria-label={t.askAgent}
          >
            <Send size={13} />
          </button>
        </div>
      </div>

      {/* media lightbox */}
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

function groupMediaCandidates(candidates: MediaCandidate[]) {
  const map = new Map<string, MediaCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate.targetKind || !candidate.targetId || !candidate.mediaKind) continue;
    const key = `${candidate.targetKind}:${candidate.targetId}:${candidate.mediaKind}`;
    map.set(key, [...(map.get(key) ?? []), candidate]);
  }
  return map;
}

interface ViewState {
  x: number;
  y: number;
  scale: number;
}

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
  onEdit: (instruction: string) => void;
  onSelectCandidate: (candidateId: string) => void;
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
  const editableName = node.kind === "asset" || node.kind === "derived";
  const dirty = prompt !== node.prompt || (editableName && name !== node.name);
  // Instruction edit (image-to-image) applies to image nodes that already have
  // a result to refine.
  const canEdit =
    (node.kind === "asset" || node.kind === "derived" || node.kind === "storyboard") &&
    node.media.kind === "image" &&
    !!node.media.src;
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
    disabled: busy || !instruction.trim(),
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
            className="w-full"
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
        />
      </div>
      <details>
        <summary className="cursor-pointer text-12 text-fg-muted">
          {t.canvasStructuredPrompt}
        </summary>
        <PromptSlotEditor text={prompt} onApply={setPrompt} />
      </details>
      <div className="flex gap-2">
        <button
          type="button"
          className="btn flex-1 justify-center text-xs"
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
            className="btn w-full justify-center text-xs"
            disabled={editState.disabled}
            onClick={() => {
              onEdit(instruction.trim());
              setInstruction("");
            }}
          >
            {editState.busy ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />}
            {editState.label}
          </button>
        </label>
      )}

      <div className="flex flex-wrap gap-2 border-t border-edge pt-3">
        <button
          type="button"
          className="btn-ghost bg-surface px-2 py-1.5 text-xs"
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
            className="btn-ghost bg-surface px-2 py-1.5 text-xs"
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
              className="btn-ghost bg-surface px-2 py-1.5 text-xs"
              disabled={busy}
              onClick={onResync}
              title={t.resyncReference}
            >
              <RefreshCw size={13} />
              {t.resyncReference}
            </button>
            <button
              type="button"
              className="btn-ghost bg-surface px-2 py-1.5 text-xs"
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
            className="btn-ghost bg-surface px-2 py-1.5 text-xs"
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

/** indent of a variation node from its base asset's column */
const VAR_INDENT = 28;

/**
 * Auto-layout positions. Variations always sit clustered directly under their
 * base asset (indented). "type" stacks each kind in its own column; "scene"
 * groups nodes into vertical bands per storyboard scene (assets and tracks
 * inherit the scene of the storyboard they connect to).
 */
function computeAutoLayout(
  nodes: CanvasNode[],
  edges: Edge[],
  ratio: string,
  mode: LayoutMode,
  splitTracks = false,
): Record<string, XY> {
  const pos: Record<string, XY> = {};

  // Variations grouped by their base, preserving node (creation) order.
  const variationsByBase = new Map<string, CanvasNode[]>();
  for (const n of nodes) {
    if (n.kind === "derived" && n.baseAssetId) {
      const arr = variationsByBase.get(n.baseAssetId) ?? [];
      arr.push(n);
      variationsByBase.set(n.baseAssetId, arr);
    }
  }
  const placed = new Set<string>();

  // Place a base asset followed by its variations (indented); returns next y.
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

  const scopedLayout = (scope: CanvasNode[], top: number): number => {
    let leftY = top;
    for (const n of scope) if (n.kind === "asset") leftY = placeAssetCluster(n, leftY);
    // variations whose base is absent from this scope, plus any other left node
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
  // Variations follow their base's scene so they stay in the same band.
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

/** Map each node to a scene number: storyboards by their own scene, assets and
 * tracks by the scene of the storyboard they connect to (else 0). */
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
      const scene = sbScene.get(e.from); // from = storyboard, to = asset/derived
      if (scene != null && !sceneByNode.has(e.to)) sceneByNode.set(e.to, scene);
    } else if (e.kind === "track_storyboard") {
      const scene = sbScene.get(e.to); // from = track, to = storyboard
      if (scene != null && !sceneByNode.has(e.from)) sceneByNode.set(e.from, scene);
    }
  }
  return sceneByNode;
}

/** Variation types a derived asset can represent (mirrors the derive route). */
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

/** Create a new variation of the selected base asset: pick a kind, name it,
 *  and optionally add a prompt note. The variation inherits the base image as
 *  its reference (server-side) so generation stays on-model. */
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
            className="btn w-full justify-center text-12"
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

function NodeKindDot({ kind }: { kind: NodeKind }) {
  return <span className={["h-2 w-2 shrink-0 rounded-full", nodeKindColor(kind)].join(" ")} />;
}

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
        className="btn px-2 py-1.5 text-xs"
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
