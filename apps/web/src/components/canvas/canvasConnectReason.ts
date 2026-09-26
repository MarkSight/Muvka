/**
 * 非法连线的原因文案 key 表：拖到非法目标时用来解释「为什么不能连」。
 *
 * 定位：只给旧管线（asset/derived/storyboard/track）提供人话文案；合法方向返回 null，
 *   而判定合法性本身不在这里——`canvasGraph.ts` 的 `connectionPayload`/`nodePortCapabilities`
 *   才是权威闸门，本表只是同一判断的文案投影。视听创作方案的新种类还没有专属文案，
 *   一律返回 null（即「拦住但不给理由」）。
 */
import type { CanvasNodeKind } from "./canvasGraph";

/** 非法连线的文案 key；`null` 表示合法方向，或该组合暂时没有理由文案。 */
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

// 视听创作方案的新种类还没有专属理由文案，统一落回 `null`（拦住但不给提示）。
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

/**
 * 查一对连线方向对应的理由 key；合法方向与没有文案的组合都返回 null。
 *
 * 纯查表，不做合法性判断；调用方只有在 `connectionPayload` 返回 null 时才展示理由。
 */
export function invalidConnectReason(
  fromKind: CanvasNodeKind,
  toKind: CanvasNodeKind,
): ConnectReasonKey | null {
  return INVALID_REASONS[fromKind][toKind];
}
