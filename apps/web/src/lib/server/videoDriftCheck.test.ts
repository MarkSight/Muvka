import { describe, expect, it } from "vitest";
import { type DriftFrame, checkVideoDrift } from "./videoDriftCheck";

type Rgb = [number, number, number];

/** 用确定性函数合成 RGB 帧，保证单元测试可重复、不依赖真实视频。 */
function makeFrame(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Rgb,
): DriftFrame {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const i = (y * width + x) * 3;
      data[i] = Math.max(0, Math.min(255, Math.round(r)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return { width, height, data };
}

/** 场景 A：平滑正弦纹理，随 `shift` 缓慢平移，模拟同一镜头里的正常运动。 */
function sceneA(shift: number, mean = 128): DriftFrame {
  return makeFrame(48, 84, (x, y) => {
    const v = mean + 60 * Math.sin((x + shift) * 0.31) * Math.cos(y * 0.23);
    return [v, v * 0.95, v * 0.9];
  });
}

/** 场景 B：与 A 无关的另一种结构（斜条纹 + 反相），模拟硬切后的画面。 */
function sceneB(): DriftFrame {
  return makeFrame(48, 84, (x, y) => {
    const v = 128 + 70 * Math.sin((x - y) * 0.57) * Math.sin(y * 0.41 + 1);
    return [255 - v, v, 255 - v * 0.8];
  });
}

/** 平滑背景 + 画面中上部一块「上半身」色块，用来模拟换装。 */
function withTorso(torso: Rgb): DriftFrame {
  return makeFrame(48, 84, (x, y) => {
    const inTorso = x >= 14 && x < 34 && y >= 14 && y < 50;
    if (inTorso) return torso;
    const g = 150 + y * 0.3 + Math.sin(x * 0.2) * 6;
    return [g, g, g];
  });
}

function flat(v: number): DriftFrame {
  return makeFrame(48, 84, () => [v, v, v]);
}

describe("checkVideoDrift", () => {
  it("同一镜头内缓慢运动的帧序列不触发任何标记", () => {
    const result = checkVideoDrift({ frames: [0, 2, 4, 6].map((s) => sceneA(s)), motionScore: 12 });
    expect(result.flags).toEqual([]);
    expect(result.verdict).toBe("clear");
    expect(result.metrics.pairs).toHaveLength(3);
    for (const pair of result.metrics.pairs) expect(pair.ncc).toBeGreaterThan(0.7);
  });

  it("hard_cut_inside：相邻抽帧 NCC 低且 dHash 距离大时命中，并指出切点", () => {
    const frames = [sceneA(0), sceneA(2), sceneB(), sceneB()];
    const result = checkVideoDrift({ frames });
    expect(result.flags).toContain("hard_cut_inside");
    expect(result.metrics.hardCutPairs).toEqual([1]);
    expect(result.verdict).toBe("flagged");
  });

  it("hard_cut_inside 要求 NCC 与 dHash 同时命中，任一项阈值抬到不可达就不命中", () => {
    const frames = [sceneA(0), sceneB()];
    expect(checkVideoDrift({ frames }, { hardCutNccMax: -2 }).flags).not.toContain(
      "hard_cut_inside",
    );
    expect(checkVideoDrift({ frames }, { hardCutHammingMin: 65 }).flags).not.toContain(
      "hard_cut_inside",
    );
    expect(checkVideoDrift({ frames }).flags).toContain("hard_cut_inside");
  });

  it("costume_shift：首末帧上半身区域色彩分布差异大、而相邻帧并未硬切", () => {
    const grey: Rgb = [128, 130, 140];
    const dark: Rgb = [28, 28, 34];
    const frames = [withTorso(grey), withTorso(grey), withTorso(grey), withTorso(dark)];
    const result = checkVideoDrift({ frames });
    expect(result.flags).toContain("costume_shift");
    expect(result.metrics.costumeShift).toBeGreaterThan(0.5);
  });

  it("上半身区域不变时不报 costume_shift", () => {
    const grey: Rgb = [128, 130, 140];
    const result = checkVideoDrift({ frames: [withTorso(grey), withTorso(grey)] });
    expect(result.flags).not.toContain("costume_shift");
    expect(result.metrics.costumeShift).toBeCloseTo(0, 5);
  });

  it("too_dark：平均亮度低于 8 的抽帧至少 2 张才命中", () => {
    const two = checkVideoDrift({ frames: [flat(3), flat(5), flat(120)] });
    expect(two.flags).toContain("too_dark");
    expect(two.metrics.darkFrames).toBe(2);
    const one = checkVideoDrift({ frames: [flat(3), flat(120), flat(110)] });
    expect(one.flags).not.toContain("too_dark");
  });

  it("near_static：motionScore 低于 3 才命中；未提供时不判", () => {
    const frames = [sceneA(0), sceneA(1)];
    expect(checkVideoDrift({ frames, motionScore: 1.4 }).flags).toContain("near_static");
    expect(checkVideoDrift({ frames, motionScore: 3 }).flags).not.toContain("near_static");
    expect(checkVideoDrift({ frames, motionScore: null }).flags).not.toContain("near_static");
    expect(checkVideoDrift({ frames }).flags).not.toContain("near_static");
    expect(checkVideoDrift({ frames, motionScore: 5 }, { nearStaticMotionMax: 6 }).flags).toContain(
      "near_static",
    );
  });

  it("单帧不做相邻与首末比较，也不抛错", () => {
    const result = checkVideoDrift({ frames: [sceneA(0)] });
    expect(result.metrics.pairs).toEqual([]);
    expect(result.metrics.costumeShift).toBeNull();
    expect(result.verdict).toBe("clear");
  });

  it("不合法输入返回 inconclusive 与原因码，不抛错", () => {
    expect(checkVideoDrift({ frames: [] }).verdict).toBe("inconclusive");
    expect(checkVideoDrift({ frames: [] }).reasons).toContain("no_frames");
    const broken: DriftFrame = { width: 10, height: 10, data: new Uint8Array(5) };
    const result = checkVideoDrift({ frames: [sceneA(0), broken] });
    expect(result.verdict).toBe("inconclusive");
    expect(result.reasons).toContain("invalid_frame");
  });

  it("帧尺寸不同时按统一小图比较，不抛错", () => {
    const small = makeFrame(24, 42, (x, y) => {
      const v = 128 + 60 * Math.sin(x * 0.62) * Math.cos(y * 0.46);
      return [v, v * 0.95, v * 0.9];
    });
    const result = checkVideoDrift({ frames: [sceneA(0), small] });
    expect(result.verdict).not.toBe("inconclusive");
    expect(result.flags).not.toContain("hard_cut_inside");
  });
});
