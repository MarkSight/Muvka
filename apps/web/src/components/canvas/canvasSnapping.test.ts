import { describe, expect, it } from "vitest";
import {
  SNAP_FAST_VELOCITY,
  SNAP_THRESHOLD_SCREEN_PX,
  computeSnapGuides,
  resolveEndpointBinding,
} from "./canvasSnapping";

describe("canvas snapping", () => {
  it("regression: 不同宽度右边缘贴合保持正确左上角（2026-09-11）", () => {
    const guides = computeSnapGuides(
      { id: "dragged", x: 253, y: 500, width: 50, height: 60 },
      [{ id: "other", x: 100, y: 100, width: 200, height: 80 }],
      1,
    );
    expect(guides[0]?.snapPosition?.x).toBe(250);
    expect(guides[0]?.from.x).toBe(300);
  });
  it("regression: 中心贴合不把右边缘误当中心（2026-09-11）", () => {
    const guides = computeSnapGuides(
      { id: "dragged", x: 173, y: 500, width: 50, height: 60 },
      [{ id: "other", x: 100, y: 100, width: 200, height: 80 }],
      1,
    );
    expect(guides[0]?.snapPosition?.x).toBe(175);
  });
  it("converts the screen threshold to world units", () => {
    const other = { id: "other", x: 100, y: 200, width: 100, height: 80 };
    expect(SNAP_THRESHOLD_SCREEN_PX).toBe(8);
    expect(
      computeSnapGuides({ id: "dragged", x: 103, y: 200, width: 100, height: 80 }, [other], 1)[0]
        ?.kind,
    ).toBe("edge");
    expect(
      computeSnapGuides({ id: "dragged", x: 105, y: 205, width: 100, height: 80 }, [other], 2),
    ).toEqual([]);
  });

  it("keeps edge alignment ahead of anchors", () => {
    const guides = computeSnapGuides(
      { id: "dragged", x: 101, y: 100, width: 100, height: 80 },
      [{ id: "other", x: 100, y: 140, width: 100, height: 80 }],
      1,
    );
    expect(guides).toHaveLength(1);
    expect(guides[0]?.kind).toBe("edge");
    expect(guides[0]?.snapPosition).toEqual({ x: 100, y: 100 });
  });

  it("uses center binding for fast drags and precise binding otherwise", () => {
    const fast = [
      { pointerId: 1, clientX: 0, clientY: 0, x: 0, y: 0, t: 0 },
      { pointerId: 1, clientX: 10, clientY: 0, x: 10, y: 0, t: 10 },
    ];
    expect(resolveEndpointBinding(fast, false, { id: "target", x: 40, y: 50 })).toEqual({
      mode: "center",
      point: { x: 40, y: 50 },
    });
    expect(SNAP_FAST_VELOCITY).toBe(800);
    expect(
      resolveEndpointBinding(
        [
          { pointerId: 1, clientX: 0, clientY: 0, x: 0, y: 0, t: 0 },
          { pointerId: 1, clientX: 2, clientY: 0, x: 2, y: 0, t: 100 },
        ],
        false,
        { id: "target", x: 40, y: 50 },
      ),
    ).toEqual({ mode: "precise", point: { x: 2, y: 0 } });
    expect(resolveEndpointBinding(fast, true, { id: "target", x: 40, y: 50 })?.mode).toBe(
      "precise",
    );
    expect(resolveEndpointBinding(fast, false, null)).toBeNull();
  });
});
