/**
 * Client-side upload quality precheck (D-022 / L8): pure heuristics over pixel
 * data — background complexity, clarity (shortest edge) and occlusion.
 *
 * All checks are non-blocking warnings only. The occlusion check has no
 * reliable client capability, so it always reports `undetected` rather than
 * faking a "pass"; the same `undetected` level is used when an image cannot be
 * decoded (L8-3), so a decode failure is never misread as "image is bad".
 */

/** Normalized [0,1] luminance-variance estimate above which the background is
 * considered busy enough to warn about consistency. Max possible normalized
 * variance is 0.25 (binary 0/255), so 0.15 sits between a flat background and
 * a full-contrast pattern. */
export const PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD = 0.15;
/** Shortest edge (px) below which the image is flagged as low resolution. */
export const PRECHECK_MIN_EDGE_PX = 768;

export type PrecheckLevel = "pass" | "warn" | "undetected";

export interface BackgroundComplexityCheck {
  level: PrecheckLevel;
  estimatedComplexity: number;
}

export interface ClarityCheck {
  level: PrecheckLevel;
  shortestEdgePx: number;
}

export interface OcclusionCheck {
  level: PrecheckLevel;
  note: "undetected";
}

export interface AssetQualityPrecheckResult {
  backgroundComplexity: BackgroundComplexityCheck;
  clarity: ClarityCheck;
  occlusion: OcclusionCheck;
  /** warn if any check warns; pass if bg+clarity were computed and cleared;
   * undetected only when the image could not be decoded. */
  overall: PrecheckLevel;
}

/** i18n keys the precheck UI renders for a result. Pure so the warn/pass/
 * undetected decision is unit-testable without a DOM (D-023). */
export type PrecheckWarningKey =
  | "precheckBackgroundComplexity"
  | "precheckLowResolution"
  | "precheckUndetected";

export function precheckWarningKeys(result: AssetQualityPrecheckResult): PrecheckWarningKey[] {
  if (result.overall === "pass") return [];
  if (result.overall === "undetected") return ["precheckUndetected"];
  const keys: PrecheckWarningKey[] = [];
  if (result.backgroundComplexity.level === "warn") keys.push("precheckBackgroundComplexity");
  if (result.clarity.level === "warn") keys.push("precheckLowResolution");
  keys.push("precheckUndetected");
  return keys;
}

export function precheckAssetImage(image: ImageData | null): AssetQualityPrecheckResult {
  if (!image) return undetectedResult();

  const backgroundComplexity = analyzeBackgroundComplexity(image);
  const clarity = analyzeClarity(image.width, image.height);
  const occlusion: OcclusionCheck = { level: "undetected", note: "undetected" };

  const overall: PrecheckLevel =
    backgroundComplexity.level === "warn" || clarity.level === "warn" ? "warn" : "pass";

  return { backgroundComplexity, clarity, occlusion, overall };
}

export function analyzeClarity(width: number, height: number): ClarityCheck {
  const shortestEdgePx = Math.min(width, height);
  return {
    shortestEdgePx,
    level: shortestEdgePx < PRECHECK_MIN_EDGE_PX ? "warn" : "pass",
  };
}

export function analyzeBackgroundComplexity(image: ImageData): BackgroundComplexityCheck {
  const { data, width, height } = image;
  // Downsample to a coarse grid and estimate per-cell luminance variance.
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

function undetectedResult(): AssetQualityPrecheckResult {
  return {
    backgroundComplexity: { level: "undetected", estimatedComplexity: 0 },
    clarity: { level: "undetected", shortestEdgePx: 0 },
    occlusion: { level: "undetected", note: "undetected" },
    overall: "undetected",
  };
}
