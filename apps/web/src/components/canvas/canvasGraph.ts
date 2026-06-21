export type CanvasNodeKind = "asset" | "derived" | "storyboard" | "track";
export type CanvasCreateNodeKind = "derived" | "storyboard" | "track";

export interface CanvasPoint {
  x: number;
  y: number;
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
