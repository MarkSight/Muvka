/**
 * 视频片内漂移与跳切检测（D-315）：对一段已入库视频抽出的 4～8 帧做只读检查，
 * 给候选附上证据（片内硬切、疑似换装、过暗、近静止），供 QA 报告使用，不自动拒收。
 *
 * 纯函数：只接收已解码的 RGB 帧与调用方算好的 `motionScore`，不读文件、不联网、不抛错；抽帧由调用方负责。
 * 人脸级「换脸」没有模型可用，不做。所有阈值是自评初值，误报偏高（尤其 `costume_shift`），
 * 必须在真实片段上校准后才能用于任何拦截，所以全部可注入。
 */

/** 8 位 RGB 交错帧；`data` 长度必须等于 `width * height * 3`。 */
export interface DriftFrame {
  width: number;
  height: number;
  data: ArrayLike<number>;
}

export type VideoDriftFlag = "hard_cut_inside" | "costume_shift" | "too_dark" | "near_static";

export type VideoDriftReason = "no_frames" | "invalid_frame";

export interface VideoDriftThresholds {
  /** 相邻抽帧灰度 NCC 低于该值才可能是硬切。 */
  hardCutNccMax: number;
  /** 相邻抽帧 64 位 dHash 汉明距离高于该值才可能是硬切；与 NCC 须同时满足。 */
  hardCutHammingMin: number;
  /** 首末帧上半身区域色彩直方图的全变差距离（0..1）高于该值报 `costume_shift`。 */
  costumeShiftMin: number;
  /** 上半身区域占画面的范围（比例）：[x0, x1, y0, y1]。 */
  torsoRegion: readonly [number, number, number, number];
  /** 平均亮度（0..255）低于该值的抽帧算过暗。 */
  darkLumaMax: number;
  /** 过暗抽帧至少这么多张才报 `too_dark`。 */
  darkFramesMin: number;
  /** 调用方给出的 motionScore 低于该值报 `near_static`。 */
  nearStaticMotionMax: number;
  /** 比较前统一缩到的小图边长。 */
  compareSize: number;
}

export const DEFAULT_VIDEO_DRIFT_THRESHOLDS: VideoDriftThresholds = {
  hardCutNccMax: 0.5,
  hardCutHammingMin: 24,
  costumeShiftMin: 0.5,
  torsoRegion: [0.25, 0.75, 0.15, 0.6],
  darkLumaMax: 8,
  darkFramesMin: 2,
  nearStaticMotionMax: 3,
  compareSize: 32,
};

export interface VideoDriftInput {
  frames: readonly DriftFrame[];
  /** 调用方在整段视频上算出的运动分；缺失或 null 时不判 `near_static`。 */
  motionScore?: number | null;
}

export interface DriftPairMetric {
  /** 相邻两帧的序号 `[from, to]`。 */
  from: number;
  to: number;
  ncc: number;
  hamming: number;
}

export interface VideoDriftMetrics {
  pairs: DriftPairMetric[];
  /** 命中硬切的 `from` 帧序号。 */
  hardCutPairs: number[];
  /** 首末帧上半身区域色彩距离；少于 2 帧时为 null。 */
  costumeShift: number | null;
  meanLuma: number[];
  darkFrames: number;
  motionScore: number | null;
}

export interface VideoDriftResult {
  verdict: "flagged" | "clear" | "inconclusive";
  flags: VideoDriftFlag[];
  reasons: VideoDriftReason[];
  metrics: VideoDriftMetrics;
}

const EMPTY_METRICS: VideoDriftMetrics = {
  pairs: [],
  hardCutPairs: [],
  costumeShift: null,
  meanLuma: [],
  darkFrames: 0,
  motionScore: null,
};

function isValidFrame(frame: DriftFrame | null | undefined): frame is DriftFrame {
  return (
    !!frame &&
    Number.isInteger(frame.width) &&
    Number.isInteger(frame.height) &&
    frame.width >= 2 &&
    frame.height >= 2 &&
    frame.data.length === frame.width * frame.height * 3
  );
}

function luma(frame: DriftFrame, x: number, y: number): number {
  const i = (y * frame.width + x) * 3;
  return (
    0.299 * (frame.data[i] ?? 0) +
    0.587 * (frame.data[i + 1] ?? 0) +
    0.114 * (frame.data[i + 2] ?? 0)
  );
}

/** 把整帧灰度按面积平均缩成 outW x outH；各帧尺寸不同也能比较。 */
function grayThumb(frame: DriftFrame, outW: number, outH: number): Float32Array {
  const out = new Float32Array(outW * outH);
  for (let oy = 0; oy < outH; oy++) {
    const y0 = Math.floor((oy * frame.height) / outH);
    const y1 = Math.max(y0 + 1, Math.floor(((oy + 1) * frame.height) / outH));
    for (let ox = 0; ox < outW; ox++) {
      const x0 = Math.floor((ox * frame.width) / outW);
      const x1 = Math.max(x0 + 1, Math.floor(((ox + 1) * frame.width) / outW));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y1, frame.height); y++) {
        for (let x = x0; x < Math.min(x1, frame.width); x++) {
          sum += luma(frame, x, y);
          n++;
        }
      }
      out[oy * outW + ox] = n === 0 ? 0 : sum / n;
    }
  }
  return out;
}

function ncc(a: Float32Array, b: Float32Array): number {
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < a.length; i++) {
    ma += a[i] ?? 0;
    mb += b[i] ?? 0;
  }
  ma /= a.length;
  mb /= b.length;
  let va = 0;
  let vb = 0;
  let cov = 0;
  for (let i = 0; i < a.length; i++) {
    const da = (a[i] ?? 0) - ma;
    const db = (b[i] ?? 0) - mb;
    va += da * da;
    vb += db * db;
    cov += da * db;
  }
  // 两张都是纯色时没有结构可比，视为相同；只有一张纯色则视为完全不相关。
  if (va === 0 && vb === 0) return 1;
  if (va === 0 || vb === 0) return 0;
  return cov / Math.sqrt(va * vb);
}

/** 9x8 小图逐行比较相邻列得到 64 位 dHash，返回两帧的汉明距离。 */
function dHashDistance(a: DriftFrame, b: DriftFrame): number {
  const ca = grayThumb(a, 9, 8);
  const cb = grayThumb(b, 9, 8);
  let n = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const bitA = (ca[r * 9 + c] ?? 0) > (ca[r * 9 + c + 1] ?? 0);
      const bitB = (cb[r * 9 + c] ?? 0) > (cb[r * 9 + c + 1] ?? 0);
      if (bitA !== bitB) n++;
    }
  }
  return n;
}

const COLOR_BINS = 4;

/** 区域内 RGB 各通道 4 档联合直方图（64 格），已归一化。 */
function regionColorHistogram(
  frame: DriftFrame,
  region: readonly [number, number, number, number],
): Float32Array {
  const [rx0, rx1, ry0, ry1] = region;
  const x0 = Math.max(0, Math.floor(rx0 * frame.width));
  const x1 = Math.min(frame.width, Math.max(x0 + 1, Math.ceil(rx1 * frame.width)));
  const y0 = Math.max(0, Math.floor(ry0 * frame.height));
  const y1 = Math.min(frame.height, Math.max(y0 + 1, Math.ceil(ry1 * frame.height)));
  const hist = new Float32Array(COLOR_BINS ** 3);
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * frame.width + x) * 3;
      const bin = (v: number) =>
        Math.min(COLOR_BINS - 1, Math.floor(((v ?? 0) / 256) * COLOR_BINS));
      const idx =
        bin(frame.data[i] ?? 0) * COLOR_BINS * COLOR_BINS +
        bin(frame.data[i + 1] ?? 0) * COLOR_BINS +
        bin(frame.data[i + 2] ?? 0);
      hist[idx] = (hist[idx] ?? 0) + 1;
      n++;
    }
  }
  if (n > 0) for (let i = 0; i < hist.length; i++) hist[i] = (hist[i] ?? 0) / n;
  return hist;
}

function totalVariation(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / 2;
}

/** 对一段视频的抽帧做片内漂移 / 跳切检查；永不抛错，输入不合法时返回 `inconclusive`。 */
export function checkVideoDrift(
  input: VideoDriftInput,
  options: Partial<VideoDriftThresholds> = {},
): VideoDriftResult {
  const t = { ...DEFAULT_VIDEO_DRIFT_THRESHOLDS, ...options };
  try {
    const frames = input.frames;
    if (frames.length === 0) {
      return { verdict: "inconclusive", flags: [], reasons: ["no_frames"], metrics: EMPTY_METRICS };
    }
    if (!frames.every((f) => isValidFrame(f))) {
      return {
        verdict: "inconclusive",
        flags: [],
        reasons: ["invalid_frame"],
        metrics: EMPTY_METRICS,
      };
    }
    const flags: VideoDriftFlag[] = [];
    const thumbs = frames.map((f) => grayThumb(f, t.compareSize, t.compareSize));
    const pairs: DriftPairMetric[] = [];
    const hardCutPairs: number[] = [];
    for (let i = 0; i + 1 < frames.length; i++) {
      const pair: DriftPairMetric = {
        from: i,
        to: i + 1,
        ncc: ncc(thumbs[i] as Float32Array, thumbs[i + 1] as Float32Array),
        hamming: dHashDistance(frames[i] as DriftFrame, frames[i + 1] as DriftFrame),
      };
      pairs.push(pair);
      if (pair.ncc < t.hardCutNccMax && pair.hamming > t.hardCutHammingMin) hardCutPairs.push(i);
    }
    if (hardCutPairs.length > 0) flags.push("hard_cut_inside");

    let costumeShift: number | null = null;
    if (frames.length >= 2) {
      costumeShift = totalVariation(
        regionColorHistogram(frames[0] as DriftFrame, t.torsoRegion),
        regionColorHistogram(frames[frames.length - 1] as DriftFrame, t.torsoRegion),
      );
      if (costumeShift > t.costumeShiftMin) flags.push("costume_shift");
    }

    const meanLuma = thumbs.map((th) => th.reduce((a, b) => a + b, 0) / th.length);
    const darkFrames = meanLuma.filter((m) => m < t.darkLumaMax).length;
    if (darkFrames >= t.darkFramesMin) flags.push("too_dark");

    const motionScore = input.motionScore ?? null;
    if (motionScore !== null && motionScore < t.nearStaticMotionMax) flags.push("near_static");

    return {
      verdict: flags.length > 0 ? "flagged" : "clear",
      flags,
      reasons: [],
      metrics: { pairs, hardCutPairs, costumeShift, meanLuma, darkFrames, motionScore },
    };
  } catch {
    return {
      verdict: "inconclusive",
      flags: [],
      reasons: ["invalid_frame"],
      metrics: EMPTY_METRICS,
    };
  }
}
