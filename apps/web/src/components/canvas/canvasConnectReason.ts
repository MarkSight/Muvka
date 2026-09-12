import type { CanvasNodeKind } from "./canvasGraph";

export type ConnectReasonKey =
  | "assetToAsset"
  | "assetToDerived"
  | "assetToTrack"
  | "derivedToAsset"
  | "derivedToDerived"
  | "derivedToTrack"
  | "storyboardToAsset"
  | "storyboardToDerived"
  | "storyboardToStoryboard"
  | "trackToAsset"
  | "trackToDerived"
  | "trackToStoryboard"
  | "trackToTrack";

// 视听创作方案 (Audio-Visual Creative Plan) node kinds connect through the
// operation-graph's own port/edge validation (`connectionPayload` /
// `nodePortCapabilities` in canvasGraph.ts), which is the authoritative gate.
// This table only supplies human-readable reason TEXT for the legacy
// asset/derived/storyboard/track canvas — the new kinds have no specific
// reason copy yet, so they fall back to `null` (blocked with no message).
const NO_REASON: Record<"resource" | "operation" | "gate" | "group" | "note", null> = {
  resource: null,
  operation: null,
  gate: null,
  group: null,
  note: null,
};

const INVALID_REASONS: Record<CanvasNodeKind, Record<CanvasNodeKind, ConnectReasonKey | null>> = {
  asset: {
    asset: "assetToAsset",
    derived: "assetToDerived",
    storyboard: null,
    track: "assetToTrack",
    ...NO_REASON,
  },
  derived: {
    asset: "derivedToAsset",
    derived: "derivedToDerived",
    storyboard: null,
    track: "derivedToTrack",
    ...NO_REASON,
  },
  storyboard: {
    asset: "storyboardToAsset",
    derived: "storyboardToDerived",
    storyboard: "storyboardToStoryboard",
    track: null,
    ...NO_REASON,
  },
  track: {
    asset: "trackToAsset",
    derived: "trackToDerived",
    storyboard: "trackToStoryboard",
    track: "trackToTrack",
    ...NO_REASON,
  },
  resource: { asset: null, derived: null, storyboard: null, track: null, ...NO_REASON },
  operation: { asset: null, derived: null, storyboard: null, track: null, ...NO_REASON },
  gate: { asset: null, derived: null, storyboard: null, track: null, ...NO_REASON },
  group: { asset: null, derived: null, storyboard: null, track: null, ...NO_REASON },
  note: { asset: null, derived: null, storyboard: null, track: null, ...NO_REASON },
};

export function invalidConnectReason(
  fromKind: CanvasNodeKind,
  toKind: CanvasNodeKind,
): ConnectReasonKey | null {
  return INVALID_REASONS[fromKind][toKind];
}
