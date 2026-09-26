import { describe, expect, it } from "vitest";
import {
  canvasEdgePath,
  canvasNodeDimensions,
  compatibleCreateKinds,
  connectionPayload,
  nodePortCapabilities,
} from "./canvasGraph";

describe("canvas graph contract", () => {
  it("regression: exposes directional input and output ports（2026-06-21）", () => {
    expect(nodePortCapabilities("asset")).toEqual({ input: false, output: true });
    expect(nodePortCapabilities("derived")).toEqual({ input: true, output: true });
    expect(nodePortCapabilities("storyboard")).toEqual({ input: true, output: true });
    expect(nodePortCapabilities("track")).toEqual({ input: true, output: false });
  });

  it("only allows forward business connections", () => {
    expect(
      connectionPayload(
        { kind: "asset", refId: "asset_1" },
        { kind: "storyboard", refId: "board_1" },
      ),
    ).toEqual({
      type: "storyboard_asset",
      storyboardId: "board_1",
      assetId: "asset_1",
      assetKind: "asset",
    });
    expect(
      connectionPayload(
        { kind: "storyboard", refId: "board_1" },
        { kind: "track", refId: "track_1" },
      ),
    ).toEqual({
      type: "track_storyboard",
      videoTrackId: "track_1",
      storyboardId: "board_1",
    });
    expect(
      connectionPayload(
        { kind: "track", refId: "track_1" },
        { kind: "storyboard", refId: "board_1" },
      ),
    ).toBeNull();
  });

  it("offers only compatible downstream node types on an empty drop", () => {
    expect(compatibleCreateKinds("asset")).toEqual(["derived", "storyboard"]);
    expect(compatibleCreateKinds("derived")).toEqual(["storyboard"]);
    // operation/resource/gate/note 未接入服务端 CreateBody（只收 derived|storyboard|track），
    // 菜单不再提供（2026-09-26 全仓审查：提供即 400）。
    expect(compatibleCreateKinds("storyboard")).toEqual(["track"]);
    expect(compatibleCreateKinds("track")).toEqual([]);
    expect(compatibleCreateKinds("group")).toEqual([]);
  });

  it("renders a horizontal cubic curve between ports", () => {
    expect(canvasEdgePath({ x: 10, y: 20 }, { x: 210, y: 120 })).toBe(
      "M 10 20 C 110 20, 110 120, 210 120",
    );
    expect(canvasEdgePath({ x: 210, y: 20 }, { x: 10, y: 120 })).toBe(
      "M 210 20 C 310 20, -90 120, 10 120",
    );
  });

  it("regression: 16:9 asset nodes keep storyboard-like media area in portrait projects（2026-06-29）", () => {
    const storyboard = canvasNodeDimensions({ previewRatio: "9:16", projectRatio: "9:16" });
    const asset = canvasNodeDimensions({ previewRatio: "16:9", projectRatio: "9:16" });

    expect(storyboard).toEqual({ width: 168, mediaHeight: 299, height: 363 });
    expect(asset).toEqual({ width: 299, mediaHeight: 168, height: 232 });
    expect(asset.width).toBeGreaterThan(storyboard.width);
    expect(asset.width * asset.mediaHeight).toBe(storyboard.width * storyboard.mediaHeight);
  });

  it("regression: node port anchors can use each node's real center（2026-06-29）", () => {
    const asset = canvasNodeDimensions({ previewRatio: "16:9", projectRatio: "9:16" });
    const oldGlobalPortraitHeight = canvasNodeDimensions({
      previewRatio: "9:16",
      projectRatio: "9:16",
    }).height;

    expect(asset.height / 2).toBe(116);
    expect(asset.height / 2).not.toBe(oldGlobalPortraitHeight / 2);
  });
});
