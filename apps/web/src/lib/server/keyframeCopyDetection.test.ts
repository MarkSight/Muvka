import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEYFRAME_COPY_THRESHOLDS,
  type GrayImage,
  detectKeyframeCopy,
  detectKeyframeLayout,
  evaluateKeyframeGate,
  measureLayout,
  measureSplitPanels,
  measureTextBand,
  splitPanels,
} from "./keyframeCopyDetection";

/** 用确定性函数合成灰度图，保证单元测试可重复、不依赖真实图片。 */
function makeImage(
  width: number,
  height: number,
  pixel: (x: number, y: number) => number,
): GrayImage {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = Math.max(0, Math.min(255, Math.round(pixel(x, y))));
    }
  }
  return { width, height, data };
}

/** 平滑纹理：几组不同频率与相位的正弦叠加，缩放后仍保留结构。 */
function texture(seed: number, x: number, y: number): number {
  return (
    Math.sin(x * (0.21 + seed * 0.07) + seed) * 28 +
    Math.sin(y * (0.17 + seed * 0.05) + seed * 2) * 28 +
    Math.sin((x + y) * (0.09 + seed * 0.03)) * 20
  );
}

/** 设定板：渐变灰底 + 三块互不相同的纹理面板，面板之间是安静的底色。 */
function makeBoard(): GrayImage {
  const panels: Array<[number, number]> = [
    [10, 40],
    [65, 95],
    [120, 150],
  ];
  return makeImage(160, 90, (x, y) => {
    const base = 165 - y * 0.15;
    const index = panels.findIndex(([a, b]) => x >= a && x < b);
    if (index < 0 || y < 8 || y > 82) return base;
    return 90 + texture(index + 1, x, y);
  });
}

/** 把整张板按「cover」裁进 w x h 的带：缩放到高度铺满，水平居中裁剪（真实坏图的形态）。 */
function coverCrop(board: GrayImage, w: number, h: number): GrayImage {
  const scale = h / board.height;
  const scaledW = board.width * scale;
  const left = (scaledW - w) / 2;
  return makeImage(w, h, (x, y) => {
    const sx = Math.min(board.width - 1, Math.floor((x + left) / scale));
    const sy = Math.min(board.height - 1, Math.floor(y / scale));
    return board.data[sy * board.width + sx] ?? 0;
  });
}

/** 竖屏画面：上下带是与板无关的纹理，中间带贴设定板（可替换成无关内容）。 */
function makePastedCandidate(middle: GrayImage | null): GrayImage {
  const w = 72;
  const h = 128;
  const top = 26;
  const bottom = 102;
  return makeImage(w, h, (x, y) => {
    if (y < top) return 70 + (((x * 7 + y * 13) % 11) - 5) * 2;
    if (y >= bottom) return 55 + (((x * 5 + y * 3) % 9) - 4) * 2;
    if (middle) return middle.data[(y - top) * middle.width + x] ?? 0;
    return 175 + (((x * 3 + y * 11) % 13) - 6) * 2;
  });
}

/** 正常单人场景：竖直渐变背景 + 一个人形椭圆 + 稀疏柔和纹理，没有贯穿全幅的水平边界。 */
function makeNormalScene(): GrayImage {
  return makeImage(72, 128, (x, y) => {
    const dx = (x - 36) / 14;
    const dy = (y - 70) / 40;
    const body = dx * dx + dy * dy < 1 ? -70 : 0;
    return 120 + y * 0.2 + body + Math.sin(x * 2.1 + y * 0.4) * Math.cos(y * 1.7 - x * 0.3) * 25;
  });
}

const board = makeBoard();
const references = [{ id: "sheet_1", image: board }];

describe("detectKeyframeCopy", () => {
  it("把设定板 cover 裁剪后贴进上下带之间的画面判为疑似复制", () => {
    const result = detectKeyframeCopy(makePastedCandidate(coverCrop(board, 72, 76)), references);
    expect(result.verdict).toBe("copy_suspected");
    expect(result.referenceId).toBe("sheet_1");
    expect(result.metrics.layout?.hit).toBe(true);
    expect(result.metrics.layout?.boundaries).toHaveLength(2);
    expect(result.metrics.references[0]?.referenceCopied).toBe(true);
  });

  it("正常单人场景判 clear，且不命中任何指标", () => {
    const result = detectKeyframeCopy(makeNormalScene(), references);
    expect(result.verdict).toBe("clear");
    expect(result.metrics.layout?.hit).toBe(false);
    expect(result.metrics.references[0]?.referenceCopied).toBe(false);
    expect(result.metrics.references[0]?.turnaroundCopied).toBe(false);
  });

  it("只有版式命中（中间带是无关内容）时不判疑似，D-221", () => {
    const result = detectKeyframeCopy(makePastedCandidate(null), references);
    expect(result.metrics.layout?.hit).toBe(true);
    expect(result.metrics.references[0]?.referenceCopied).toBe(false);
    expect(result.verdict).toBe("clear");
  });

  it("只有 M2 命中（整板直接当画面、没有分带）时单项命中不判疑似", () => {
    const candidate = coverCrop(board, 72, 40);
    const result = detectKeyframeCopy(candidate, references, { panelNccMin: 2 });
    expect(result.metrics.layout?.hit).toBe(false);
    expect(result.metrics.references[0]?.referenceCopied).toBe(true);
    expect(result.verdict).toBe("clear");
  });

  it("阈值可注入：把 NCC 门槛抬到不可达后，同一张坏图变 clear", () => {
    const candidate = makePastedCandidate(coverCrop(board, 72, 76));
    const strict = detectKeyframeCopy(candidate, references, {
      referenceNccMin: 2,
      panelNccMin: 2,
      referenceHammingMax: -1,
    });
    expect(strict.metrics.layout?.hit).toBe(true);
    expect(strict.verdict).toBe("clear");
  });

  it("不合法输入不抛错，返回 inconclusive 与原因码", () => {
    const broken = { width: 10, height: 10, data: new Uint8Array(5) };
    expect(detectKeyframeCopy(broken, references).reasons).toContain("invalid_candidate");
    expect(detectKeyframeCopy(broken, references).verdict).toBe("inconclusive");
    const noRefs = detectKeyframeCopy(makeNormalScene(), []);
    expect(noRefs.verdict).toBe("inconclusive");
    expect(noRefs.reasons).toContain("no_references");
    const badRef = detectKeyframeCopy(makeNormalScene(), [{ id: "x", image: broken }]);
    expect(badRef.reasons).toEqual(expect.arrayContaining(["invalid_reference", "no_references"]));
  });

  it("参考与候选都是纯色时低纹理保护生效，判 inconclusive", () => {
    const flat = makeImage(72, 128, () => 128);
    const flatBoard = makeImage(160, 90, () => 140);
    const result = detectKeyframeCopy(flat, [{ id: "flat", image: flatBoard }]);
    expect(result.verdict).toBe("inconclusive");
    expect(result.reasons).toContain("low_texture");
  });
});

describe("measureLayout", () => {
  it("忽略左右边缘 3% 以内的噪点竖条，仍识别贯穿边界", () => {
    const image = makeImage(100, 100, (x, y) => {
      if (x < 3 || x >= 97) return (x * 37 + y * 11) % 2 ? 255 : 0;
      return y < 20 || y >= 80 ? 60 : 180;
    });
    const layout = measureLayout(image, null);
    expect(layout.boundaries).toHaveLength(2);
    expect(layout.hit).toBe(true);
  });

  it("只有一条贯穿边界不算版式命中", () => {
    const image = makeImage(100, 100, (_x, y) => (y < 50 ? 60 : 180));
    expect(measureLayout(image, null).hit).toBe(false);
  });

  it("设置 layoutAspectTolerance 后，中间带宽高比与参考板不符则不命中", () => {
    const image = makeImage(100, 100, (_x, y) => (y < 20 || y >= 80 ? 60 : 180));
    const loose = measureLayout(image, 100 / 60, DEFAULT_KEYFRAME_COPY_THRESHOLDS);
    expect(loose.middleAspectRelDiff).toBeCloseTo(0, 1);
    const strict = { ...DEFAULT_KEYFRAME_COPY_THRESHOLDS, layoutAspectTolerance: 0.1 };
    expect(measureLayout(image, 100 / 60, strict).hit).toBe(true);
    expect(measureLayout(image, 1, strict).hit).toBe(false);
  });
});

describe("splitPanels", () => {
  it("按静区把设定板切成三块面板", () => {
    expect(splitPanels(board)).toHaveLength(3);
  });
});

/** 上下两半内容统计完全不同的分屏图（n=141 形态）：上半亮纹理，下半暗纹理。 */
function makeSplitScreen(boundaryY = 64): GrayImage {
  return makeImage(72, 128, (x, y) =>
    y < boundaryY ? 175 + texture(1, x, y) * 0.5 : 60 + texture(2, x, y) * 0.5,
  );
}

/** 文字带：平滑背景上若干行细笔画（2px 深色笔画、3px 间隔），模拟说明栏 / 乱码表格。 */
function makeTextBand(amplitude: number, from = 150, to = 230): GrayImage {
  return makeImage(144, 256, (x, y) => {
    const base = 190 + y * 0.05;
    if (y < from || y >= to) return base;
    const phase = (x + Math.floor(y / 3) * 3) % 5;
    return phase < 2 ? base - amplitude : base;
  });
}

describe("measureSplitPanels（D-314 split_panels）", () => {
  it("上下内容统计显著不同的分屏命中，不要求与任何参考板相似", () => {
    const metric = measureSplitPanels(makeSplitScreen());
    expect(metric.hit).toBe(true);
    expect(metric.boundaries).toHaveLength(1);
    expect(metric.boundaries[0]).toBeCloseTo(0.5, 1);
    expect(metric.regionDistance).toBeGreaterThan(0.35);
  });

  it("正常单人场景不命中", () => {
    const metric = measureSplitPanels(makeNormalScene());
    expect(metric.hit).toBe(false);
    expect(metric.boundaries).toEqual([]);
  });

  it("边界贴近画面边缘（区域不足 20%）时不算分屏", () => {
    expect(measureSplitPanels(makeSplitScreen(12)).hit).toBe(false);
  });

  it("区域差异门槛可注入：抬到不可达后同一张分屏不再命中", () => {
    const metric = measureSplitPanels(makeSplitScreen(), { splitRegionDistanceMin: 2 });
    expect(metric.boundaries).toHaveLength(1);
    expect(metric.hit).toBe(false);
  });

  it("三带版式（上下带 + 中间贴板）同样命中", () => {
    const image = makeImage(72, 128, (x, y) => {
      if (y < 30) return 70 + (((x * 7 + y * 13) % 11) - 5) * 2;
      if (y >= 100) return 200 + (((x * 5 + y * 3) % 9) - 4) * 2;
      return 130 + texture(3, x, y) * 0.3;
    });
    expect(measureSplitPanels(image).hit).toBe(true);
  });
});

describe("measureTextBand（D-314 text_band）", () => {
  it("大面积高对比细笔画区域命中，并给出占比与带高", () => {
    const metric = measureTextBand(makeTextBand(150));
    expect(metric.hit).toBe(true);
    expect(metric.textBlockRatio).toBeGreaterThan(0.2);
    expect(metric.bandHeightFraction).toBeGreaterThan(0.25);
  });

  it("低对比笔画（振幅 20）不命中", () => {
    expect(measureTextBand(makeTextBand(20)).hit).toBe(false);
  });

  it("正常单人场景不命中", () => {
    expect(measureTextBand(makeNormalScene()).hit).toBe(false);
  });

  it("文字带只占一小条（4 行）时低于面积门槛，不命中；门槛可注入", () => {
    const thin = makeTextBand(150, 150, 158);
    expect(measureTextBand(thin).hit).toBe(false);
    expect(measureTextBand(thin, { textBandAreaMin: 0.01 }).hit).toBe(true);
  });
});

describe("detectKeyframeLayout / evaluateKeyframeGate（D-314 门证据）", () => {
  it("分屏图单项命中即 layout_suspected", () => {
    const result = detectKeyframeLayout(makeSplitScreen());
    expect(result.verdict).toBe("layout_suspected");
    expect(result.metrics?.splitPanels.hit).toBe(true);
    expect(result.metrics?.textBand.hit).toBe(false);
  });

  it("只有文字带命中也是 layout_suspected", () => {
    const result = detectKeyframeLayout(makeTextBand(150));
    expect(result.verdict).toBe("layout_suspected");
    expect(result.metrics?.textBand.hit).toBe(true);
  });

  it("正常图 clear；不合法输入 inconclusive 且不抛错", () => {
    expect(detectKeyframeLayout(makeNormalScene()).verdict).toBe("clear");
    const broken = { width: 10, height: 10, data: new Uint8Array(5) };
    const result = detectKeyframeLayout(broken);
    expect(result.verdict).toBe("inconclusive");
    expect(result.reasons).toContain("invalid_candidate");
  });

  it("门证据把复制检测与版式检查并在同一结构里，suspicions 列出全部命中", () => {
    const pasted = makePastedCandidate(coverCrop(board, 72, 76));
    const gate = evaluateKeyframeGate(pasted, references);
    expect(gate.copy.verdict).toBe("copy_suspected");
    expect(gate.layout.verdict).toBe("layout_suspected");
    expect(gate.suspicions).toEqual(["layout_suspected", "copy_suspected"]);
    expect(gate.verdict).toBe("layout_suspected");
  });

  it("只有复制命中时 verdict 为 copy_suspected", () => {
    const pasted = makePastedCandidate(coverCrop(board, 72, 76));
    const gate = evaluateKeyframeGate(pasted, references, {
      layout: { splitRegionDistanceMin: 2, textBandAreaMin: 2 },
    });
    expect(gate.suspicions).toEqual(["copy_suspected"]);
    expect(gate.verdict).toBe("copy_suspected");
  });

  it("正常图 clear；没有参考板时仍能做版式检查", () => {
    const gate = evaluateKeyframeGate(makeNormalScene(), references);
    expect(gate.verdict).toBe("clear");
    expect(gate.suspicions).toEqual([]);
    const noRefs = evaluateKeyframeGate(makeSplitScreen(), []);
    expect(noRefs.copy.verdict).toBe("inconclusive");
    expect(noRefs.verdict).toBe("layout_suspected");
  });
});

/**
 * 可选冒烟：设 `KEYFRAME_COPY_FIXTURE_MANIFEST` 指向校准脚本用的 manifest.json（含人工标注，真实图不入库）时，
 * 用 sharp 解码后跑全部样本，断言「合格图全不判疑似」。没设环境变量或没有 sharp 时整组跳过。
 * 坏图检出率不在这里断言：它是需要人工看的校准结论，见 `scripts/calibrate-keyframe-copy.mjs`。
 */
const manifestPath = process.env.KEYFRAME_COPY_FIXTURE_MANIFEST;
describe.skipIf(!manifestPath)("真实图冒烟（可选）", () => {
  it("人工标注为合格的图不被判为疑似复制", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, resolve } = await import("node:path");
    const { createRequire } = await import("node:module");
    const sharp = createRequire(import.meta.url)("sharp");
    const manifest = JSON.parse(readFileSync(manifestPath as string, "utf8"));
    const base = dirname(resolve(manifestPath as string));
    const decode = async (file: string): Promise<GrayImage> => {
      const { data, info } = await sharp(resolve(base, file))
        .resize({ width: 256, height: 256, fit: "inside", withoutEnlargement: true })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      return { width: info.width, height: info.height, data: new Uint8Array(data) };
    };
    const refs = await Promise.all(
      (manifest.references as { id: string; file: string }[]).map(async (r) => ({
        id: r.id,
        image: await decode(r.file),
      })),
    );
    const falseAlarms: string[] = [];
    for (const sample of manifest.samples as { file: string; label: string }[]) {
      if (sample.label !== "good") continue;
      const result = detectKeyframeCopy(await decode(sample.file), refs);
      if (result.verdict === "copy_suspected") falseAlarms.push(sample.file);
    }
    expect(falseAlarms).toEqual([]);
  }, 120_000);
});
