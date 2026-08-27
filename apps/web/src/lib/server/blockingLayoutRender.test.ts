import { describe, expect, it } from "vitest";
import { renderBlockingLayout } from "./blockingLayoutRender";

const blocking = {
  version: 1 as const,
  stage: { widthM: 10, depthM: 8 },
  actors: [
    { id: "a1", assetId: null, label: "旁白者", x: 1, y: 2, facingDeg: 90 },
    { id: "a2", assetId: "asset-1", label: "配角", x: -3, y: -1, facingDeg: 180 },
  ],
  camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium" as const, endPose: null },
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe("renderBlockingLayout (D-012)", () => {
  it("produces a valid PNG signature", () => {
    const bytes = renderBlockingLayout(blocking);
    expect(Array.from(bytes.slice(0, 8))).toEqual(PNG_SIGNATURE);
  });

  it("is deterministic: identical blocking renders byte-identical bitmaps", () => {
    const first = renderBlockingLayout(blocking);
    const second = renderBlockingLayout(blocking);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
  });

  it("renders differently for different actor positions (not a static placeholder)", () => {
    const moved = {
      ...blocking,
      actors: [{ ...blocking.actors[0]!, x: 4, y: 3 }, blocking.actors[1]!],
    };
    const original = renderBlockingLayout(blocking);
    const changed = renderBlockingLayout(moved);
    expect(Buffer.from(original).equals(Buffer.from(changed))).toBe(false);
  });
});
