export type CanvasNodeKind = "asset" | "derived" | "storyboard" | "track";
export type CanvasCreateNodeKind = "derived" | "storyboard" | "track";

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
};

const EDGE_KIND_COLORS: Record<CanvasNodeKind, string> = {
  asset: "stroke-sky-400 text-sky-400",
  derived: "stroke-amber-400 text-amber-400",
  storyboard: "stroke-emerald-400 text-emerald-400",
  track: "stroke-blue-400 text-blue-400",
};

export function nodeKindColor(kind: CanvasNodeKind): string {
  return NODE_KIND_COLORS[kind];
}

export function edgeKindColor(toKind: CanvasNodeKind): string {
  return EDGE_KIND_COLORS[toKind];
}

export function nodePortCapabilities(kind: CanvasNodeKind) {
  return {
    input: kind === "derived" || kind === "storyboard" || kind === "track",
    output: kind === "asset" || kind === "derived" || kind === "storyboard",
  };
}

export function compatibleCreateKinds(kind: CanvasNodeKind): CanvasCreateNodeKind[] {
  if (kind === "asset") return ["derived", "storyboard"];
  if (kind === "derived") return ["storyboard"];
  if (kind === "storyboard") return ["track"];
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
