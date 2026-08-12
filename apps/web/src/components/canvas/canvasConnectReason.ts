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

const INVALID_REASONS: Record<CanvasNodeKind, Record<CanvasNodeKind, ConnectReasonKey | null>> = {
  asset: {
    asset: "assetToAsset",
    derived: "assetToDerived",
    storyboard: null,
    track: "assetToTrack",
  },
  derived: {
    asset: "derivedToAsset",
    derived: "derivedToDerived",
    storyboard: null,
    track: "derivedToTrack",
  },
  storyboard: {
    asset: "storyboardToAsset",
    derived: "storyboardToDerived",
    storyboard: "storyboardToStoryboard",
    track: null,
  },
  track: {
    asset: "trackToAsset",
    derived: "trackToDerived",
    storyboard: "trackToStoryboard",
    track: "trackToTrack",
  },
};

export function invalidConnectReason(
  fromKind: CanvasNodeKind,
  toKind: CanvasNodeKind,
): ConnectReasonKey | null {
  return INVALID_REASONS[fromKind][toKind];
}
