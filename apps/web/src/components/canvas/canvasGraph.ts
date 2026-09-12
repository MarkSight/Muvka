/**
 * Canvas node kinds.
 *
 * Legacy kinds (asset, derived, storyboard, track) are the original
 * image→storyboard→video pipeline. New "视听创作方案" (Audio-Visual
 * Creative Plan) kinds for native audio+video production:
 *
 * - resource: reference images, reference video, reference audio
 * - operation: prepare / generate / assess / repair / compose / deliver
 * - gate: material, model, review, quality checkpoints
 * - group: narrative unit container
 * - note: user annotations (not provider-visible)
 *
 * Old tts_generation, video_lipsync, and standalone voice_binding node
 * types are retained as legacy-only; new graphs must not create them.
 */
export type CanvasNodeKind =
  | "asset"
  | "derived"
  | "storyboard"
  | "track"
  // 视听创作方案 (Audio-Visual Creative Plan) node kinds
  | "resource"
  | "operation"
  | "gate"
  | "group"
  | "note";

export type CanvasCreateNodeKind =
  | "derived"
  | "storyboard"
  | "track"
  | "resource"
  | "operation"
  | "gate"
  | "group"
  | "note";

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasNodeDimensionsInput {
  previewRatio: string;
  projectRatio: string;
  baseWidth?: number;
  chromeHeight?: number;
}

export interface CanvasNodeDimensions {
  width: number;
  mediaHeight: number;
  height: number;
}

export const CANVAS_NODE_BASE_WIDTH = 168;
export const CANVAS_NODE_CHROME_HEIGHT = 64;

const NODE_KIND_COLORS: Record<CanvasNodeKind, string> = {
  asset: "bg-sky-500",
  derived: "bg-amber-500",
  storyboard: "bg-emerald-500",
  track: "bg-blue-500",
  // 视听创作方案 node kinds
  resource: "bg-violet-500",
  operation: "bg-fuchsia-500",
  gate: "bg-rose-500",
  group: "bg-teal-500",
  note: "bg-zinc-500",
};

const EDGE_KIND_COLORS: Record<CanvasNodeKind, string> = {
  asset: "stroke-sky-400 text-sky-400",
  derived: "stroke-amber-400 text-amber-400",
  storyboard: "stroke-emerald-400 text-emerald-400",
  track: "stroke-blue-400 text-blue-400",
  resource: "stroke-violet-400 text-violet-400",
  operation: "stroke-fuchsia-400 text-fuchsia-400",
  gate: "stroke-rose-400 text-rose-400",
  group: "stroke-teal-400 text-teal-400",
  note: "stroke-zinc-400 text-zinc-400",
};

export function nodeKindColor(kind: CanvasNodeKind): string {
  return NODE_KIND_COLORS[kind];
}

export function edgeKindColor(toKind: CanvasNodeKind): string {
  return EDGE_KIND_COLORS[toKind];
}

export function nodePortCapabilities(kind: CanvasNodeKind) {
  return {
    input:
      kind === "derived" ||
      kind === "storyboard" ||
      kind === "track" ||
      kind === "operation" ||
      kind === "gate" ||
      kind === "group",
    output:
      kind === "asset" ||
      kind === "derived" ||
      kind === "storyboard" ||
      kind === "resource" ||
      kind === "operation" ||
      kind === "gate",
  };
}

export function compatibleCreateKinds(kind: CanvasNodeKind): CanvasCreateNodeKind[] {
  if (kind === "asset") return ["derived", "storyboard"];
  if (kind === "derived") return ["storyboard"];
  if (kind === "storyboard") return ["track", "operation"];
  if (kind === "resource") return ["operation"];
  if (kind === "operation") return ["operation", "gate"];
  if (kind === "gate") return ["operation"];
  if (kind === "group") return ["resource", "operation", "gate", "note"];
  return [];
}

export function connectionPayload(
  from: { kind: CanvasNodeKind; refId: string },
  to: { kind: CanvasNodeKind; refId: string },
): Record<string, unknown> | null {
  if ((from.kind === "asset" || from.kind === "derived") && to.kind === "storyboard") {
    return {
      type: "storyboard_asset",
      storyboardId: to.refId,
      assetId: from.refId,
      assetKind: from.kind === "derived" ? "derived_asset" : "asset",
    };
  }
  if (from.kind === "storyboard" && to.kind === "track") {
    return {
      type: "track_storyboard",
      videoTrackId: to.refId,
      storyboardId: from.refId,
    };
  }
  // 视听创作方案 connections
  if (from.kind === "resource" && to.kind === "operation") {
    return {
      type: "operation_material",
      operationId: to.refId,
      materialId: from.refId,
      role: "reference",
    };
  }
  if (from.kind === "operation" && to.kind === "operation") {
    return {
      type: "operation_flow",
      fromOperationId: from.refId,
      toOperationId: to.refId,
    };
  }
  if (from.kind === "operation" && to.kind === "gate") {
    return {
      type: "operation_gate",
      operationId: from.refId,
      gateId: to.refId,
    };
  }
  if (from.kind === "gate" && to.kind === "operation") {
    return {
      type: "gate_downstream",
      gateId: from.refId,
      operationId: to.refId,
    };
  }
  return null;
}

export function canvasEdgePath(from: CanvasPoint, to: CanvasPoint): string {
  const controlOffset = Math.max(48, Math.abs(to.x - from.x) * 0.5);
  return `M ${from.x} ${from.y} C ${from.x + controlOffset} ${from.y}, ${to.x - controlOffset} ${to.y}, ${to.x} ${to.y}`;
}

export function canvasNodeDimensions({
  previewRatio,
  projectRatio,
  baseWidth = CANVAS_NODE_BASE_WIDTH,
  chromeHeight = CANVAS_NODE_CHROME_HEIGHT,
}: CanvasNodeDimensionsInput): CanvasNodeDimensions {
  const previewAspect = aspectHeight(previewRatio);
  const projectAspect = aspectHeight(projectRatio);
  const projectMediaArea = baseWidth * (baseWidth * projectAspect);
  const width = Math.max(baseWidth, Math.round(Math.sqrt(projectMediaArea / previewAspect)));
  const mediaHeight = Math.round(width * previewAspect);
  return { width, mediaHeight, height: mediaHeight + chromeHeight };
}

function aspectHeight(ratio: string): number {
  const [w, h] = ratio.split(":").map(Number);
  return w && h && w > 0 && h > 0 ? h / w : 9 / 16;
}
