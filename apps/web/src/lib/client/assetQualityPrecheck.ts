/**
 * 上传素材的客户端画质预检（D-022 / L8）：对像素数据跑纯启发式——背景复杂度、清晰度（最短边）、遮挡。
 *
 * 全部只是警告，不阻断上传。遮挡检查在客户端没有可靠能力，恒报 `undetected` 而不是伪造「通过」；
 * 图片解不出像素时整份结果同样是 `undetected`（L8-3），解码失败不会被误读成「图片有问题」。
 * @see docs/designs/2026-08-12-资产柜与引用反查.md（D-022、L8 上传质量预检）
 */

/**
 * 归一化亮度方差阈值：超过就认为背景复杂到要提示一致性风险。
 * 归一化方差上限是 0.25（像素只有 0 与 255 两种取值时），所以 0.15 落在纯色背景与满对比图案之间。
 */
export const PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD = 0.15;
/** 最短边低于这个值（单位 px）判为低分辨率。 */
export const PRECHECK_MIN_EDGE_PX = 768;

/** 单项检查的结论；`undetected` 是「没能力判定」，不等于通过，也不等于失败。 */
export type PrecheckLevel = "pass" | "warn" | "undetected";

/** 背景复杂度检查结果。 */
export interface BackgroundComplexityCheck {
  level: PrecheckLevel;
  /** 归一化亮度方差，取值域 [0, 0.25]；越大越花。 */
  estimatedComplexity: number;
}

/** 清晰度检查结果。 */
export interface ClarityCheck {
  level: PrecheckLevel;
  /** 图像的最短边，单位 px。 */
  shortestEdgePx: number;
}

/** 遮挡检查结果；客户端没有判定能力，`level` 与 `note` 恒为 `undetected`。 */
export interface OcclusionCheck {
  level: PrecheckLevel;
  note: "undetected";
}

/** 一次预检的三项结论与总判定。 */
export interface AssetQualityPrecheckResult {
  backgroundComplexity: BackgroundComplexityCheck;
  clarity: ClarityCheck;
  occlusion: OcclusionCheck;
  /** 任一单项 warn 即 warn；背景与清晰度都通过则 pass；只有解码失败才是 undetected。 */
  overall: PrecheckLevel;
}

/**
 * 预检界面要展示的 i18n key。
 * 单独的纯类型加纯函数，让 warn/pass/undetected 的判定不开 DOM 也能单测（D-023）。
 */
export type PrecheckWarningKey =
  | "precheckBackgroundComplexity"
  | "precheckLowResolution"
  | "precheckUndetected";

/**
 * 把预检结果翻成要展示的警告 key，顺序是背景复杂、分辨率低、未检测。
 *
 * `pass` 返回空数组；`undetected` 只给未检测提示；warn 时先列命中的 warn 项，再无条件追加未检测提示
 * ——遮挡那一项永远没有结论。
 */
export function precheckWarningKeys(result: AssetQualityPrecheckResult): PrecheckWarningKey[] {
  if (result.overall === "pass") return [];
  if (result.overall === "undetected") return ["precheckUndetected"];
  const keys: PrecheckWarningKey[] = [];
  if (result.backgroundComplexity.level === "warn") keys.push("precheckBackgroundComplexity");
  if (result.clarity.level === "warn") keys.push("precheckLowResolution");
  keys.push("precheckUndetected");
  return keys;
}

/**
 * 对已解码的像素跑三项预检。
 *
 * `image` 为 null（解码失败或拿不到像素）时返回整份 `undetected`。遮挡恒为 `undetected`；
 * `overall` 在背景或清晰度任一 warn 时为 warn，否则 pass，不会返回 undetected。
 * 只读像素，不改上传状态、不阻断上传。
 */
export function precheckAssetImage(image: ImageData | null): AssetQualityPrecheckResult {
  if (!image) return undetectedResult();

  const backgroundComplexity = analyzeBackgroundComplexity(image);
  const clarity = analyzeClarity(image.width, image.height);
  const occlusion: OcclusionCheck = { level: "undetected", note: "undetected" };

  const overall: PrecheckLevel =
    backgroundComplexity.level === "warn" || clarity.level === "warn" ? "warn" : "pass";

  return { backgroundComplexity, clarity, occlusion, overall };
}

/** 按最短边判清晰度；单位 px，阈值见 `PRECHECK_MIN_EDGE_PX`。 */
export function analyzeClarity(width: number, height: number): ClarityCheck {
  const shortestEdgePx = Math.min(width, height);
  return {
    shortestEdgePx,
    level: shortestEdgePx < PRECHECK_MIN_EDGE_PX ? "warn" : "pass",
  };
}

/**
 * 把图像降到 16×16 网格，逐格算亮度方差再取平均，得到归一化复杂度。
 *
 * 亮度按 BT.601 系数 0.299/0.587/0.114 加权；格内方差用 `E[x²] - E[x]²` 一次遍历算出。
 * 空格子跳过；整图一个格子都没取到时复杂度按 0 算（不判 warn）。
 */
export function analyzeBackgroundComplexity(image: ImageData): BackgroundComplexityCheck {
  const { data, width, height } = image;
  // 降采样到粗网格，逐格估算亮度方差。
  const grid = 16;
  const cellW = Math.max(1, Math.floor(width / grid));
  const cellH = Math.max(1, Math.floor(height / grid));
  let varianceSum = 0;
  let cells = 0;
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      let sum = 0;
      let sumSq = 0;
      let n = 0;
      for (let y = gy * cellH; y < Math.min(height, (gy + 1) * cellH); y++) {
        for (let x = gx * cellW; x < Math.min(width, (gx + 1) * cellW); x++) {
          const i = (y * width + x) * 4;
          const lum =
            0.299 * (data[i] ?? 0) + 0.587 * (data[i + 1] ?? 0) + 0.114 * (data[i + 2] ?? 0);
          sum += lum;
          sumSq += lum * lum;
          n++;
        }
      }
      if (n === 0) continue;
      const mean = sum / n;
      varianceSum += sumSq / n - mean * mean;
      cells++;
    }
  }
  const estimatedComplexity = cells === 0 ? 0 : varianceSum / cells / (255 * 255);
  return {
    estimatedComplexity,
    level: estimatedComplexity > PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD ? "warn" : "pass",
  };
}

/** 解码失败时的整份未检测结果；数值字段填 0，界面只看 `level`。 */
function undetectedResult(): AssetQualityPrecheckResult {
  return {
    backgroundComplexity: { level: "undetected", estimatedComplexity: 0 },
    clarity: { level: "undetected", shortestEdgePx: 0 },
    occlusion: { level: "undetected", note: "undetected" },
    overall: "undetected",
  };
}
