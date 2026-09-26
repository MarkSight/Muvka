/**
 * 生成目标的三级可用性判定与排序：先判断某个候选能不能做这件事，再在能做的里面排先后。
 *
 * 数据通道：生成意图 `GenerationIntent` + 候选目标 `GenerationCandidate` → `evaluateFit`／
 * `rankCandidates` → 调用方按 `best`／`usable`／`rejected` 选目标。
 * 三级含义：`cannot` 是硬门（缺必需输入、要人声但模型无音频、风格域不可达）；`can` 是能做但有折损
 * （输入被裁剪或落位）；`preferred` 是干净命中且风格精确匹配。`cannot` 的分数固定 0，只有可用目标
 * 参与排序。
 * 边界：不碰 provider、不发请求、不读环境；可行性判断全部委托 `project`。
 * 诊断文本：`Fit.reasons` 面向开发者与 agent，UI 只展示「可用／需换模型」这类友好结论，不直接渲染。
 * 现状：仓库内只有 `__tests__/project.test.ts` 覆盖本模块，产品代码尚未接线（2026-09-25 全仓检索）。
 */
import type { GenerationCandidate, GenerationIntent, StyleTarget } from "@markartland/shared";
import { artStyleFamily } from "@markartland/shared";
import { type ProjectionResult, project } from "./project.js";

/** 可用性档位：`cannot` 不可用、`can` 有折损可用、`preferred` 干净命中。 */
export type FitTier = "cannot" | "can" | "preferred";

/** 一个候选目标对一次意图的判定结果，含打分与投影诊断。 */
export interface Fit {
  candidate: GenerationCandidate;
  tier: FitTier;
  /** 排序用分数，取值 [0, 1]；`cannot` 固定 0。 */
  score: number;
  projection: ProjectionResult;
  /** 内部诊断信息，不直接渲染给终端用户。 */
  reasons: string[];
}

/** 打分权重：结构 0.3、风格 0.45、质量先验 0.2、偏好 0.05，四项和为 1。 */
const W = { struct: 0.3, style: 0.45, quality: 0.2, pref: 0.05 };

/** 同家族但非精确命中的风格折扣分（如 2d_* 项目命中另一个 2d_* 图）。 */
const SAME_FAMILY_MATCH = 0.55;

/**
 * 给目标的画风与候选声明的风格域打分。域要么是完整画风 id（`realpeople_modern_city`），
 * 要么是裸家族词（`realpeople`）。路由按家族判断，不维护逐风格表：
 *   精确 id        → 满分命中
 *   同家族          → 按折扣分可用，取家族内 strength 最高者
 *   跨家族          → 返回 null（被门禁挡下，例如真人图做不了 2D 项目）
 * 返回 null 表示该候选不能服务这个风格目标；`strength` 是候选自己声明的质量先验。
 */
function styleFit(
  target: StyleTarget | null,
  styles: GenerationCandidate["styles"],
): { match: number; strength: number } | null {
  if (!target) return { match: 1, strength: 0.6 }; // 无风格偏好 → 中性，不参与门禁
  if (styles.length === 0) return { match: 0.5, strength: 0.4 }; // 候选未标注风格 → 可用但不排序

  const exact = styles.find((s) => s.domain === target.domain);
  if (exact) return { match: 1, strength: exact.strength };

  const family = artStyleFamily(target.domain);
  if (family) {
    const inFamily = styles
      .filter((s) => s.domain === family || artStyleFamily(s.domain) === family)
      .sort((a, b) => b.strength - a.strength)[0];
    if (inFamily) return { match: SAME_FAMILY_MATCH, strength: inFamily.strength };
  }
  return null; // 跨家族或无关风格 → 挡下
}

/**
 * 判定一个候选目标对一次生成意图的可用性与分数。
 *
 * 先卡模态不匹配；过门后依次过三道硬门——`project` 判定不可行（缺必需输入且补不上）、
 * 用户要人声但模型无音频、风格域不可达——全过才计分，并把投影的裁剪/落位信息收进 `reasons`。
 * 纯函数，不抛错（不可行也走 `cannot` 分支返回）。
 */
export function evaluateFit(intent: GenerationIntent, candidate: GenerationCandidate): Fit {
  const reasons: string[] = [];

  // 模态必须一致
  if (candidate.kind !== intent.modality) {
    return cannot(candidate, project(intent, candidate.input), [
      `kind ${candidate.kind} ≠ ${intent.modality}`,
    ]);
  }

  const projection = project(intent, candidate.input);

  // 硬门 1：必需输入缺失，且没法预先补上
  if (!projection.feasible) {
    return cannot(candidate, projection, [`missing required: ${projection.gaps.join(", ")}`]);
  }

  // 硬门 2：用户要人声，模型没有音频输入能力
  if (intent.request.wantsVoice && candidate.input.audio === false) {
    return cannot(candidate, projection, ["voice requested but model has no audio"]);
  }

  // 硬门 3：风格域不可达
  const style = styleFit(intent.styleTarget, candidate.styles);
  if (!style) {
    return cannot(candidate, projection, [`style ${intent.styleTarget?.domain} unreachable`]);
  }

  // ── 可行：打分 ──
  // 有裁剪或落位就算折损，结构分从 1 降到 0.6。
  const lossy = projection.coercions.length > 0 || projection.dropped.length > 0;
  const structScore = lossy ? 0.6 : 1;
  // 固定（pinned）目标给满分偏好，其余 0.5。
  const pref = candidate.pinned ? 1 : 0.5;
  const score =
    W.struct * structScore + W.style * style.match + W.quality * style.strength + W.pref * pref;

  if (projection.coercions.length) reasons.push(...projection.coercions);
  if (projection.dropped.length) reasons.push(`unused: ${projection.dropped.join(", ")}`);
  if (projection.honored.length) reasons.push(...projection.honored);

  // preferred = 无折损且风格精确命中；其余能用的都算 can
  const tier: FitTier = !lossy && style.match === 1 ? "preferred" : "can";
  return { candidate, tier, score, projection, reasons };
}

/** 组装 `cannot` 结果：分数固定 0，投影与原因原样带上，供诊断。 */
function cannot(
  candidate: GenerationCandidate,
  projection: ProjectionResult,
  reasons: string[],
): Fit {
  return { candidate, tier: "cannot", score: 0, projection, reasons };
}

/** 一次排名的完整结果。 */
export interface Ranking {
  /** 最优可用目标；全部不可用时为 null。 */
  best: Fit | null;
  /** 全部可用目标，从优到劣——调用方按它作回退链。 */
  usable: Fit[];
  /** 明确不可用的目标及原因，供诊断。 */
  rejected: Fit[];
}

/**
 * 对候选目标排名：挡掉不可用的，其余从优到劣排序。
 *
 * 排序键依次是分数降序、pinned 优先、`providerId` 升序——最后一项保证同分时结果稳定，
 * 同一批候选每次调用得到相同顺序。纯函数。
 */
export function rankCandidates(
  intent: GenerationIntent,
  candidates: GenerationCandidate[],
): Ranking {
  const fits = candidates.map((c) => evaluateFit(intent, c));
  const usable = fits
    .filter((f) => f.tier !== "cannot")
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.candidate.pinned) - Number(a.candidate.pinned) ||
        a.candidate.ref.providerId.localeCompare(b.candidate.ref.providerId),
    );
  return {
    best: usable[0] ?? null,
    usable,
    rejected: fits.filter((f) => f.tier === "cannot"),
  };
}
