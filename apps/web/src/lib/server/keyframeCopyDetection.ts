/**
 * 首帧「设定板复制品」廉价检测（D-219）：判断分镜首帧是否把角色 / 场景设定板直接贴进了画面。
 *
 * 纯函数：只接收已解码的灰度像素，不读文件、不联网、不抛错；解码（ffmpeg 缩成灰度原始像素）由调用方负责。
 * 三项指标各自独立，至少两项同时命中才判 `copy_suspected`（D-221：单项命中只记入 metrics）：
 * - M1 `layout_pasted`：画面有且仅有两条横贯整幅的强水平边界（上下带 + 中间贴一块板）。
 * - M2 `reference_copied`：某个窗口与整张设定板的 dHash 汉明距离与 SSIM 同时达标。
 * - M3 `turnaround_copied`：设定板切出的面板里，至少 `panelHitsMin` 块能在画面中找到近似拷贝。
 *
 * 所有阈值是保守初值，属于自评：必须用 `scripts/calibrate-keyframe-copy.mjs` 在人工标注样本上
 * 校准后再接入门禁（D-220），不要凭感觉改默认值。
 *
 * D-314 在同一模块追加两项与参考板无关的版式检查，并把两类证据并入 `evaluateKeyframeGate`：
 * - `split_panels`：横贯整幅的强水平边界把画面分成统计显著不同的区域（上下分屏、模型自绘的版式图）。
 * - `text_band`：大面积高对比细笔画区域（说明栏、乱码表格）。
 * 这类图没有合法用途，所以任一项命中即 `layout_suspected`；复制检测仍要求两项同时命中。
 */

/** 8 位灰度图；`data` 长度必须等于 `width * height`。 */
export interface GrayImage {
  width: number;
  height: number;
  data: ArrayLike<number>;
}

export interface KeyframeCopyReference {
  id: string;
  image: GrayImage;
}

export interface KeyframeCopyThresholds {
  /** 检测前把图缩到的最长边（像素）；调用方给更大的图也只是白算。 */
  workSize: number;
  /** M1：行边界两侧亮度差超过该值（灰度级）才算「强」。 */
  layoutEdgeStrength: number;
  /** M1：强边界必须横贯的画宽比例。 */
  layoutCrossFraction: number;
  /** M1：上下各忽略的画高比例；左右各忽略的画宽比例也用它（边缘噪点竖条，D-221）。 */
  edgeMargin: number;
  /** M1：中间区域宽高比与参考板宽高比的最大相对差；`null` 不校验（见 metrics.layout.middleAspectRelDiff）。 */
  layoutAspectTolerance: number | null;
  /** M2：dHash 汉明距离上限（64 位）。 */
  referenceHammingMax: number;
  /** M2：SSIM 下限。 */
  referenceSsimMin: number;
  /** M2：整板放置搜索的 NCC 下限（覆盖 dHash 对「板被裁剪后贴入」失效的情形）。 */
  referenceNccMin: number;
  /** M3：单个面板的 NCC 下限。 */
  panelNccMin: number;
  /** 放置搜索用的缩图最长边；越大越准越慢。 */
  placementSize: number;
  /** M3：命中面板数下限。 */
  panelHitsMin: number;
  /** 面板切分：列标准差低于最大值的该比例视为静区。 */
  panelQuietFraction: number;
  /** 面板切分：面板最小宽度占板宽的比例。 */
  panelMinWidthFraction: number;
  /** 滑窗步长占画高 / 画宽的比例。 */
  windowStepFraction: number;
  /** 低纹理保护：窗口或参考灰度标准差低于该值时 dHash 不稳定，记 inconclusive。 */
  minTextureStd: number;
}

export const DEFAULT_KEYFRAME_COPY_THRESHOLDS: KeyframeCopyThresholds = {
  workSize: 128,
  layoutEdgeStrength: 10,
  layoutCrossFraction: 0.9,
  edgeMargin: 0.03,
  layoutAspectTolerance: null,
  referenceHammingMax: 10,
  referenceSsimMin: 0.75,
  referenceNccMin: 0.5,
  panelNccMin: 0.65,
  placementSize: 72,
  panelHitsMin: 2,
  panelQuietFraction: 0.25,
  panelMinWidthFraction: 0.08,
  windowStepFraction: 0.02,
  minTextureStd: 6,
};

export type KeyframeCopyVerdict = "copy_suspected" | "clear" | "inconclusive";

export type KeyframeCopyReasonCode =
  | "invalid_candidate"
  | "no_references"
  | "invalid_reference"
  | "low_texture";

export interface LayoutMetric {
  /** 贯穿边界的行位置，占画高比例。 */
  boundaries: number[];
  /** 恰好两条边界时，中间区域宽高比相对参考板宽高比的相对差；否则为 null。 */
  middleAspectRelDiff: number | null;
  hit: boolean;
}

export interface ReferenceMetric {
  referenceId: string;
  /** M2：最小汉明距离、最大 SSIM 与整板放置搜索的最大 NCC；纹理不足时为 null。 */
  minHamming: number | null;
  maxSsim: number | null;
  maxNcc: number | null;
  referenceCopied: boolean;
  /** M3：切出的面板数、命中的面板数与每块的最大 NCC（纹理不足记 -1）。 */
  panelCount: number;
  panelHits: number;
  panelNcc: number[];
  turnaroundCopied: boolean;
  lowTexture: boolean;
}

export interface KeyframeCopyResult {
  verdict: KeyframeCopyVerdict;
  /** 命中数最多（其次距离最近）的参考板；没有命中任何指标时也给出最接近的一张。 */
  referenceId: string | null;
  reasons: KeyframeCopyReasonCode[];
  metrics: { layout: LayoutMetric | null; references: ReferenceMetric[] };
}

function isValidImage(img: GrayImage | null | undefined): img is GrayImage {
  return (
    !!img &&
    Number.isInteger(img.width) &&
    Number.isInteger(img.height) &&
    img.width >= 8 &&
    img.height >= 8 &&
    img.data.length === img.width * img.height
  );
}

/** 带 noUncheckedIndexedAccess 的像素读取；越界按 0，正常路径不会触发。 */
function at(a: ArrayLike<number>, i: number): number {
  return a[i] ?? 0;
}

/** 双线性采样；坐标按像素中心，越界取边缘。 */
function sample(img: GrayImage, x: number, y: number): number {
  const fx = Math.min(Math.max(x - 0.5, 0), img.width - 1);
  const fy = Math.min(Math.max(y - 0.5, 0), img.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, img.width - 1);
  const y1 = Math.min(y0 + 1, img.height - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const d = img.data;
  const w = img.width;
  const top = at(d, y0 * w + x0) * (1 - tx) + at(d, y0 * w + x1) * tx;
  const bottom = at(d, y1 * w + x0) * (1 - tx) + at(d, y1 * w + x1) * tx;
  return top * (1 - ty) + bottom * ty;
}

/** 把区域 [x, y, w, h]（源像素坐标）重采样成 outW x outH，每个目标格做 3x3 子采样取平均。 */
function resampleRegion(
  img: GrayImage,
  x: number,
  y: number,
  w: number,
  h: number,
  outW: number,
  outH: number,
): Float32Array {
  const out = new Float32Array(outW * outH);
  const sub = 3;
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      let sum = 0;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          sum += sample(
            img,
            x + ((ox + (sx + 0.5) / sub) / outW) * w,
            y + ((oy + (sy + 0.5) / sub) / outH) * h,
          );
        }
      }
      out[oy * outW + ox] = sum / (sub * sub);
    }
  }
  return out;
}

/** 缩到最长边不超过 `workSize`；不放大。 */
function normalizeSize(img: GrayImage, workSize: number): GrayImage {
  const longest = Math.max(img.width, img.height);
  if (longest <= workSize) return img;
  const scale = workSize / longest;
  const w = Math.max(8, Math.round(img.width * scale));
  const h = Math.max(8, Math.round(img.height * scale));
  return { width: w, height: h, data: resampleRegion(img, 0, 0, img.width, img.height, w, h) };
}

function stdOf(values: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += at(values, i);
  const mean = sum / values.length;
  let sq = 0;
  for (let i = 0; i < values.length; i++) sq += (at(values, i) - mean) ** 2;
  return Math.sqrt(sq / values.length);
}

/** 9x8 缩放后逐行比较相邻列，得到 64 位 dHash（以 0 / 1 数组表示）。 */
function dHashBits(cells: Float32Array): Uint8Array {
  const bits = new Uint8Array(64);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      bits[r * 8 + c] = at(cells, r * 9 + c) > at(cells, r * 9 + c + 1) ? 1 : 0;
    }
  }
  return bits;
}

function hamming(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

/** 8x8 分块 SSIM 的均值；两张图尺寸必须相同。 */
function blockSsim(a: Float32Array, b: Float32Array, w: number, h: number): number {
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const block = 8;
  let total = 0;
  let count = 0;
  for (let by = 0; by + block <= h; by += block) {
    for (let bx = 0; bx + block <= w; bx += block) {
      let sa = 0;
      let sb = 0;
      for (let y = 0; y < block; y++) {
        for (let x = 0; x < block; x++) {
          const i = (by + y) * w + bx + x;
          sa += at(a, i);
          sb += at(b, i);
        }
      }
      const n = block * block;
      const ma = sa / n;
      const mb = sb / n;
      let va = 0;
      let vb = 0;
      let cov = 0;
      for (let y = 0; y < block; y++) {
        for (let x = 0; x < block; x++) {
          const i = (by + y) * w + bx + x;
          va += (at(a, i) - ma) ** 2;
          vb += (at(b, i) - mb) ** 2;
          cov += (at(a, i) - ma) * (at(b, i) - mb);
        }
      }
      va /= n - 1;
      vb /= n - 1;
      cov /= n - 1;
      total += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
      count++;
    }
  }
  return count === 0 ? 0 : total / count;
}

/** 合并相邻的候选行（同一条边界往往跨 2～3 行），取每组中边界最强的一行。 */
function pickBoundaries(rows: { y: number; strength: number }[]): number[] {
  const picked: number[] = [];
  let group: { y: number; strength: number }[] = [];
  const flush = () => {
    if (group.length === 0) return;
    picked.push(group.reduce((best, r) => (r.strength > best.strength ? r : best)).y);
    group = [];
  };
  for (const row of rows) {
    if (group.length > 0 && row.y - (group[group.length - 1]?.y ?? 0) > 2) flush();
    group.push(row);
  }
  flush();
  return picked;
}

/**
 * M1：找横贯整幅的强水平边界。
 * 每个边界位置比较上下各 2 行的列均值，差值超过 `layoutEdgeStrength` 的列占比达到 `layoutCrossFraction` 才算贯穿；
 * 左右各 `edgeMargin` 的列不参与（修复后的合格图也会带边缘噪点竖条，D-221）。
 */
export function measureLayout(
  image: GrayImage,
  referenceAspect: number | null,
  t: KeyframeCopyThresholds = DEFAULT_KEYFRAME_COPY_THRESHOLDS,
): LayoutMetric {
  const { width: w, height: h, data } = image;
  const x0 = Math.floor(w * t.edgeMargin);
  const x1 = w - x0;
  const yMin = Math.max(2, Math.ceil(h * t.edgeMargin));
  const yMax = Math.min(h - 2, Math.floor(h * (1 - t.edgeMargin)));
  const rows: { y: number; strength: number }[] = [];
  for (let y = yMin; y <= yMax; y++) {
    let crossing = 0;
    for (let x = x0; x < x1; x++) {
      const above = (at(data, (y - 2) * w + x) + at(data, (y - 1) * w + x)) / 2;
      const below = (at(data, y * w + x) + at(data, (y + 1) * w + x)) / 2;
      if (Math.abs(above - below) >= t.layoutEdgeStrength) crossing++;
    }
    const fraction = crossing / (x1 - x0);
    if (fraction >= t.layoutCrossFraction) rows.push({ y, strength: fraction });
  }
  const ys = pickBoundaries(rows);
  const boundaries = ys.map((y) => y / h);
  let middleAspectRelDiff: number | null = null;
  if (ys.length === 2 && referenceAspect && referenceAspect > 0) {
    const middleAspect = w / ((ys[1] ?? 0) - (ys[0] ?? 0));
    middleAspectRelDiff = Math.abs(middleAspect - referenceAspect) / referenceAspect;
  }
  const aspectOk =
    t.layoutAspectTolerance === null ||
    (middleAspectRelDiff !== null && middleAspectRelDiff < t.layoutAspectTolerance);
  return { boundaries, middleAspectRelDiff, hit: ys.length === 2 && aspectOk };
}

/**
 * 把设定板按竖直方向的「静区」切成面板（特写 / 正 / 侧 / 背）。
 * 设定板背景常是连续渐变灰，面板间没有硬边，所以用列标准差找静区，而不是找贯穿边界。
 * 返回面板在板图上的像素区间 [x0, x1)。
 */
export function splitPanels(
  board: GrayImage,
  t: KeyframeCopyThresholds = DEFAULT_KEYFRAME_COPY_THRESHOLDS,
): Array<[number, number]> {
  const { width: w, height: h, data } = board;
  const colStd = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const col = new Float32Array(h);
    for (let y = 0; y < h; y++) col[y] = at(data, y * w + x);
    colStd[x] = stdOf(col);
  }
  const maxStd = Math.max(...colStd);
  if (maxStd <= 0) return [];
  const quiet = Array.from(colStd, (s) => s < maxStd * t.panelQuietFraction);
  const minWidth = Math.max(4, Math.round(w * t.panelMinWidthFraction));
  const minGap = Math.max(2, Math.round(w * 0.015));
  const panels: Array<[number, number]> = [];
  let start = -1;
  let quietRun = 0;
  for (let x = 0; x <= w; x++) {
    const isQuiet = x === w ? true : quiet[x];
    if (!isQuiet) {
      if (start < 0) start = x;
      quietRun = 0;
    } else if (start >= 0) {
      quietRun++;
      if (quietRun >= minGap || x === w) {
        const end = x - quietRun + 1;
        if (end - start >= minWidth) panels.push([start, end]);
        start = -1;
      }
    }
  }
  return panels;
}

interface WholeBoardMatch {
  hamming: number | null;
  ssim: number | null;
  ncc: number | null;
  lowTexture: boolean;
}

/** M2 的 dHash / SSIM 部分：窗口宽取画宽、高按板宽高比，沿纵向滑动（板被整张贴入时有效）。 */
function matchWholeBoardHash(
  candidate: GrayImage,
  board: GrayImage,
  t: KeyframeCopyThresholds,
): { hamming: number; ssim: number } | null {
  const aspect = board.width / board.height;
  const winW = candidate.width;
  const winH = Math.min(candidate.height, winW / aspect);
  const boardCells = resampleRegion(board, 0, 0, board.width, board.height, 9, 8);
  if (stdOf(boardCells) < t.minTextureStd) return null;
  const target = dHashBits(boardCells);
  const ssimW = 64;
  const ssimH = Math.max(8, Math.round(ssimW / aspect));
  const boardSsim = resampleRegion(board, 0, 0, board.width, board.height, ssimW, ssimH);
  let minHamming = 64;
  let maxSsim = -1;
  let valid = 0;
  const step = Math.max(1, candidate.height * t.windowStepFraction);
  for (let y = 0; y + winH <= candidate.height + 1e-6; y += step) {
    const cells = resampleRegion(candidate, 0, y, winW, winH, 9, 8);
    if (stdOf(cells) < t.minTextureStd) continue;
    valid++;
    minHamming = Math.min(minHamming, hamming(dHashBits(cells), target));
    const win = resampleRegion(candidate, 0, y, winW, winH, ssimW, ssimH);
    maxSsim = Math.max(maxSsim, blockSsim(win, boardSsim, ssimW, ssimH));
  }
  return valid === 0 ? null : { hamming: minHamming, ssim: maxSsim };
}

/** 减去 (2r+1) 见方的盒式模糊，去掉缓慢的亮度渐变，避免平滑背景之间的伪相关。 */
function highPass(data: ArrayLike<number>, w: number, h: number, r: number): Float32Array {
  const horizontal = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let n = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) {
        sum += at(data, y * w + k);
        n++;
      }
      horizontal[y * w + x] = sum / n;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let n = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) {
        sum += at(horizontal, k * w + x);
        n++;
      }
      out[y * w + x] = at(data, y * w + x) - sum / n;
    }
  }
  return out;
}

/**
 * 放置搜索：把模板按若干缩放档放到候选图的各个位置，取重叠区灰度 NCC 的最大值。
 * 真实坏图里设定板不是整张贴入而是被「cover 裁剪」后贴进中间带，dHash 对这种裁剪不稳，NCC 对缩放后的
 * 局部重叠更稳。`templateScales` 以模板高占候选画高的比例表示；重叠区至少覆盖模板的 `minTemplateOverlap`
 * 与候选的 `minCandidateOverlap`（取较小者满足即可，面板要求前者高、整板要求后者高）。
 */
function placementNcc(
  candidate: GrayImage,
  template: GrayImage,
  templateScales: number[],
  minTemplateOverlap: number,
  minCandidateOverlap: number,
  minStd: number,
): number | null {
  const cw = candidate.width;
  const ch = candidate.height;
  const cd = highPass(candidate.data, cw, ch, 3);
  let best: number | null = null;
  for (const hFrac of templateScales) {
    const th = Math.max(4, Math.round(ch * hFrac));
    const tw = Math.max(4, Math.round(th * (template.width / template.height)));
    const t = highPass(
      resampleRegion(template, 0, 0, template.width, template.height, tw, th),
      tw,
      th,
      3,
    );
    const step = 2;
    for (let oy = -th + 4; oy <= ch - 4; oy += step) {
      const y0 = Math.max(0, oy);
      const y1 = Math.min(ch, oy + th);
      for (let ox = -tw + 4; ox <= cw - 4; ox += step) {
        const x0 = Math.max(0, ox);
        const x1 = Math.min(cw, ox + tw);
        const area = (x1 - x0) * (y1 - y0);
        if (area < minTemplateOverlap * tw * th && area < minCandidateOverlap * cw * ch) continue;
        if (area < 64) continue;
        let sa = 0;
        let sb = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            sa += at(cd, y * cw + x);
            sb += at(t, (y - oy) * tw + (x - ox));
          }
        }
        const ma = sa / area;
        const mb = sb / area;
        let va = 0;
        let vb = 0;
        let cov = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const da = at(cd, y * cw + x) - ma;
            const db = at(t, (y - oy) * tw + (x - ox)) - mb;
            va += da * da;
            vb += db * db;
            cov += da * db;
          }
        }
        if (Math.sqrt(va / area) < minStd || Math.sqrt(vb / area) < minStd) continue;
        const ncc = cov / Math.sqrt(va * vb);
        if (best === null || ncc > best) best = ncc;
      }
    }
  }
  return best;
}

/** 整板放置搜索的缩放档（模板高 / 候选画高）。 */
const BOARD_SCALES = [0.3, 0.4, 0.5, 0.6, 0.75, 1];
/** 面板放置搜索的缩放档：面板在板上占满板高，贴入后一般变小。 */
const PANEL_SCALES = [0.25, 0.35, 0.5, 0.65, 0.8];

function matchWholeBoard(
  candidate: GrayImage,
  board: GrayImage,
  placementCandidate: GrayImage,
  t: KeyframeCopyThresholds,
): WholeBoardMatch {
  const hash = matchWholeBoardHash(candidate, board, t);
  const ncc = placementNcc(placementCandidate, board, BOARD_SCALES, 1, 0.3, t.minTextureStd);
  if (!hash && ncc === null) return { hamming: null, ssim: null, ncc: null, lowTexture: true };
  return { hamming: hash?.hamming ?? null, ssim: hash?.ssim ?? null, ncc, lowTexture: false };
}

/** M3：每个面板整块放入候选图后的最大 NCC（纹理不足的面板返回 null）。 */
function matchPanels(
  placementCandidate: GrayImage,
  board: GrayImage,
  panels: Array<[number, number]>,
  t: KeyframeCopyThresholds,
): Array<number | null> {
  return panels.map(([px0, px1]) => {
    const pw = px1 - px0;
    const cells = resampleRegion(board, px0, 0, pw, board.height, 9, 8);
    if (stdOf(cells) < t.minTextureStd) return null;
    const panel: GrayImage = {
      width: pw,
      height: board.height,
      data: resampleRegion(board, px0, 0, pw, board.height, pw, board.height),
    };
    return placementNcc(placementCandidate, panel, PANEL_SCALES, 0.9, 2, t.minTextureStd);
  });
}

/**
 * 检测候选首帧是否是设定板复制品。永不抛错：输入不合法时返回 `inconclusive` 和原因码。
 * 多张参考板时逐张比较，取命中指标最多的一张作为 `referenceId`。
 */
export function detectKeyframeCopy(
  candidateInput: GrayImage,
  referencesInput: KeyframeCopyReference[],
  options: Partial<KeyframeCopyThresholds> = {},
): KeyframeCopyResult {
  const t = { ...DEFAULT_KEYFRAME_COPY_THRESHOLDS, ...options };
  const empty = { layout: null, references: [] };
  try {
    if (!isValidImage(candidateInput)) {
      return {
        verdict: "inconclusive",
        referenceId: null,
        reasons: ["invalid_candidate"],
        metrics: empty,
      };
    }
    const refs = referencesInput.filter((r) => isValidImage(r.image));
    const reasons: KeyframeCopyReasonCode[] = [];
    if (refs.length < referencesInput.length) reasons.push("invalid_reference");
    if (refs.length === 0) {
      reasons.push("no_references");
      return { verdict: "inconclusive", referenceId: null, reasons, metrics: empty };
    }
    const candidate = normalizeSize(candidateInput, t.workSize);
    const placementCandidate = normalizeSize(candidateInput, t.placementSize);
    const layouts = refs.map((r) => measureLayout(candidate, r.image.width / r.image.height, t));
    const references: ReferenceMetric[] = [];
    let best: { score: number; hits: number; index: number } | null = null;
    refs.forEach((ref, index) => {
      const board = normalizeSize(ref.image, t.workSize);
      const whole = matchWholeBoard(candidate, board, placementCandidate, t);
      const hashHit =
        whole.hamming !== null &&
        whole.ssim !== null &&
        whole.hamming <= t.referenceHammingMax &&
        whole.ssim >= t.referenceSsimMin;
      const referenceCopied = hashHit || (whole.ncc !== null && whole.ncc >= t.referenceNccMin);
      const panels = splitPanels(board, t);
      const panelNcc = matchPanels(placementCandidate, board, panels, t);
      const panelHits = panelNcc.filter((d) => d !== null && d >= t.panelNccMin).length;
      const turnaroundCopied = panelHits >= t.panelHitsMin;
      references.push({
        referenceId: ref.id,
        minHamming: whole.hamming,
        maxSsim: whole.ssim,
        maxNcc: whole.ncc,
        referenceCopied,
        panelCount: panels.length,
        panelHits,
        panelNcc: panelNcc.map((d) => d ?? -1),
        turnaroundCopied,
        lowTexture: whole.lowTexture,
      });
      const hits =
        (layouts[index]?.hit ? 1 : 0) + (referenceCopied ? 1 : 0) + (turnaroundCopied ? 1 : 0);
      const score = hits * 1000 + (whole.ncc ?? 0) * 100 - (whole.hamming ?? 64) / 100;
      if (!best || score > best.score) best = { score, hits, index };
    });
    const chosen = best as { score: number; hits: number; index: number } | null;
    const chosenIndex = chosen?.index ?? 0;
    const layout = layouts[chosenIndex] ?? null;
    if (chosen && chosen.hits >= 2) {
      return {
        verdict: "copy_suspected",
        referenceId: refs[chosenIndex]?.id ?? null,
        reasons,
        metrics: { layout, references },
      };
    }
    if (references.every((r) => r.lowTexture)) reasons.push("low_texture");
    return {
      verdict: references.every((r) => r.lowTexture) ? "inconclusive" : "clear",
      referenceId: refs[chosenIndex]?.id ?? null,
      reasons,
      metrics: { layout, references },
    };
  } catch {
    return {
      verdict: "inconclusive",
      referenceId: null,
      reasons: ["invalid_candidate"],
      metrics: empty,
    };
  }
}

export interface KeyframeLayoutThresholds {
  /** 版式检查前把图缩到的最长边（像素），分屏用。 */
  workSize: number;
  /** 文字带检查的最长边；笔画太细，缩得过小会糊成灰块，所以比 `workSize` 大。 */
  textWorkSize: number;
  /** 分屏边界：行两侧亮度差下限（灰度级）。 */
  splitEdgeStrength: number;
  /** 分屏边界必须横贯的画宽比例。 */
  splitCrossFraction: number;
  /** 上下各忽略的画高比例；左右各忽略的画宽比例也用它。 */
  edgeMargin: number;
  /** 每条边界上下各取这么高（占画高比例）的窗口比较；离上下边缘不足一个窗口的边界不参与。 */
  splitMinRegionFraction: number;
  /** 相邻区域亮度直方图的全变差距离（0..1）下限，越大越要求两块内容不同。 */
  splitRegionDistanceMin: number;
  /** 文字带：分块边长（像素，作用在 `textWorkSize` 图上）。 */
  blockSize: number;
  /** 文字带：相邻像素亮度差达到该值才算一次强边缘。 */
  strokeEdgeStrength: number;
  /** 文字带：一条笔画的两个反向强边缘最多相距的像素数。 */
  strokeMaxWidth: number;
  /** 文字带：一个块内至少有多少条笔画才算文字块。 */
  strokesPerBlockMin: number;
  /** 文字带：某一块行里文字块占比达到该值，才计入「带高」。 */
  textRowCoverageMin: number;
  /** 文字带：文字块占全图块数的比例下限（命中面积门槛）。 */
  textBandAreaMin: number;
}

export const DEFAULT_KEYFRAME_LAYOUT_THRESHOLDS: KeyframeLayoutThresholds = {
  workSize: 128,
  textWorkSize: 256,
  splitEdgeStrength: 6,
  splitCrossFraction: 0.97,
  edgeMargin: 0.03,
  splitMinRegionFraction: 0.2,
  splitRegionDistanceMin: 0.35,
  blockSize: 8,
  strokeEdgeStrength: 60,
  strokeMaxWidth: 4,
  strokesPerBlockMin: 6,
  textRowCoverageMin: 0.3,
  textBandAreaMin: 0.12,
};

export interface SplitPanelsMetric {
  /** 贯穿边界的行位置，占画高比例。 */
  boundaries: number[];
  /** 相邻合格区域之间亮度直方图距离的最大值；没有合格的相邻区域时为 null。 */
  regionDistance: number | null;
  hit: boolean;
}

export interface TextBandMetric {
  /** 文字块占全图块数的比例。 */
  textBlockRatio: number;
  /** 连续文字块行的最大高度占画高的比例。 */
  bandHeightFraction: number;
  hit: boolean;
}

const HIST_BINS = 16;

function luminanceHistogram(
  image: GrayImage,
  yStart: number,
  yEnd: number,
  x0: number,
  x1: number,
): Float32Array {
  const hist = new Float32Array(HIST_BINS);
  let n = 0;
  for (let y = yStart; y < yEnd; y++) {
    for (let x = x0; x < x1; x++) {
      const gray = at(image.data, y * image.width + x);
      const bin = Math.min(HIST_BINS - 1, Math.floor((gray / 256) * HIST_BINS));
      hist[bin] = at(hist, bin) + 1;
      n++;
    }
  }
  if (n > 0) for (let i = 0; i < HIST_BINS; i++) hist[i] = at(hist, i) / n;
  return hist;
}

function totalVariation(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(at(a, i) - at(b, i));
  return sum / 2;
}

/** D-314 `split_panels`：强水平边界把画面切成亮度统计显著不同的区域。输入须是合法图。 */
export function measureSplitPanels(
  imageInput: GrayImage,
  options: Partial<KeyframeLayoutThresholds> = {},
): SplitPanelsMetric {
  const t = { ...DEFAULT_KEYFRAME_LAYOUT_THRESHOLDS, ...options };
  const image = normalizeSize(imageInput, t.workSize);
  const layout = measureLayout(image, null, {
    ...DEFAULT_KEYFRAME_COPY_THRESHOLDS,
    layoutEdgeStrength: t.splitEdgeStrength,
    layoutCrossFraction: t.splitCrossFraction,
    edgeMargin: t.edgeMargin,
    layoutAspectTolerance: null,
  });
  const h = image.height;
  const x0 = Math.floor(image.width * t.edgeMargin);
  const x1 = image.width - x0;
  // 每条边界各自与上下相邻的 `splitMinRegionFraction` 画高窗口比较，互不干扰：
  // 版式图的说明栏或窗框常在别处产生多余边界，若按「相邻边界之间」切区域会把真正的缝切碎。
  const span = Math.ceil(t.splitMinRegionFraction * h);
  let regionDistance: number | null = null;
  for (const boundary of layout.boundaries) {
    const b = Math.round(boundary * h);
    if (b < span || b + span > h) continue;
    const distance = totalVariation(
      luminanceHistogram(image, b - span, b, x0, x1),
      luminanceHistogram(image, b, b + span, x0, x1),
    );
    regionDistance = Math.max(regionDistance ?? 0, distance);
  }
  return {
    boundaries: layout.boundaries,
    regionDistance,
    hit: regionDistance !== null && regionDistance >= t.splitRegionDistanceMin,
  };
}

/** 统计一行里「强边缘 + 反向强边缘（间隔不超过 maxWidth）」构成的笔画数。 */
function countStrokes(
  image: GrayImage,
  y: number,
  xStart: number,
  xEnd: number,
  t: KeyframeLayoutThresholds,
): number {
  let strokes = 0;
  let pendingSign = 0;
  let pendingAt = 0;
  for (let x = xStart; x + 1 < xEnd; x++) {
    const d = at(image.data, y * image.width + x + 1) - at(image.data, y * image.width + x);
    if (Math.abs(d) < t.strokeEdgeStrength) continue;
    const sign = d > 0 ? 1 : -1;
    if (pendingSign !== 0 && sign !== pendingSign && x - pendingAt <= t.strokeMaxWidth) {
      strokes++;
      pendingSign = 0;
    } else {
      pendingSign = sign;
      pendingAt = x;
    }
  }
  return strokes;
}

/** D-314 `text_band`：高对比细笔画密集的文字块占画面的面积与连续带高。输入须是合法图。 */
export function measureTextBand(
  imageInput: GrayImage,
  options: Partial<KeyframeLayoutThresholds> = {},
): TextBandMetric {
  const t = { ...DEFAULT_KEYFRAME_LAYOUT_THRESHOLDS, ...options };
  const image = normalizeSize(imageInput, t.textWorkSize);
  const cols = Math.floor(image.width / t.blockSize);
  const rows = Math.floor(image.height / t.blockSize);
  if (cols === 0 || rows === 0) return { textBlockRatio: 0, bandHeightFraction: 0, hit: false };
  let textBlocks = 0;
  let bestRun = 0;
  let run = 0;
  for (let by = 0; by < rows; by++) {
    let rowHits = 0;
    for (let bx = 0; bx < cols; bx++) {
      let strokes = 0;
      for (let y = by * t.blockSize; y < (by + 1) * t.blockSize; y++) {
        strokes += countStrokes(image, y, bx * t.blockSize, (bx + 1) * t.blockSize, t);
      }
      if (strokes >= t.strokesPerBlockMin) rowHits++;
    }
    textBlocks += rowHits;
    run = rowHits / cols >= t.textRowCoverageMin ? run + 1 : 0;
    bestRun = Math.max(bestRun, run);
  }
  const textBlockRatio = textBlocks / (cols * rows);
  return {
    textBlockRatio,
    bandHeightFraction: (bestRun * t.blockSize) / image.height,
    hit: textBlockRatio >= t.textBandAreaMin,
  };
}

export type KeyframeLayoutVerdict = "layout_suspected" | "clear" | "inconclusive";

export interface KeyframeLayoutResult {
  verdict: KeyframeLayoutVerdict;
  reasons: Array<"invalid_candidate">;
  metrics: { splitPanels: SplitPanelsMetric; textBand: TextBandMetric } | null;
}

/** 版式检查：任一项命中即 `layout_suspected`。永不抛错，输入不合法时返回 `inconclusive`。 */
export function detectKeyframeLayout(
  candidate: GrayImage,
  options: Partial<KeyframeLayoutThresholds> = {},
): KeyframeLayoutResult {
  try {
    if (!isValidImage(candidate)) {
      return { verdict: "inconclusive", reasons: ["invalid_candidate"], metrics: null };
    }
    const splitPanels = measureSplitPanels(candidate, options);
    const textBand = measureTextBand(candidate, options);
    return {
      verdict: splitPanels.hit || textBand.hit ? "layout_suspected" : "clear",
      reasons: [],
      metrics: { splitPanels, textBand },
    };
  } catch {
    return { verdict: "inconclusive", reasons: ["invalid_candidate"], metrics: null };
  }
}

export type KeyframeGateVerdict = "layout_suspected" | "copy_suspected" | "clear" | "inconclusive";

/** 首帧门证据：复制检测与版式检查放在一起，调用方只需持久化这一份。 */
export interface KeyframeGateEvidence {
  verdict: KeyframeGateVerdict;
  /** 全部命中的怀疑项，版式在前；`verdict` 取其第一项。 */
  suspicions: Array<"layout_suspected" | "copy_suspected">;
  copy: KeyframeCopyResult;
  layout: KeyframeLayoutResult;
}

export function evaluateKeyframeGate(
  candidate: GrayImage,
  references: KeyframeCopyReference[],
  options: {
    copy?: Partial<KeyframeCopyThresholds>;
    layout?: Partial<KeyframeLayoutThresholds>;
  } = {},
): KeyframeGateEvidence {
  const copy = detectKeyframeCopy(candidate, references, options.copy);
  const layout = detectKeyframeLayout(candidate, options.layout);
  const suspicions: KeyframeGateEvidence["suspicions"] = [];
  if (layout.verdict === "layout_suspected") suspicions.push("layout_suspected");
  if (copy.verdict === "copy_suspected") suspicions.push("copy_suspected");
  // 没有怀疑项时沿用复制检测的结论：参考缺失或低纹理的 inconclusive 不能被版式的 clear 盖掉。
  const verdict: KeyframeGateVerdict = suspicions[0] ?? copy.verdict;
  return { verdict, suspicions, copy, layout };
}
