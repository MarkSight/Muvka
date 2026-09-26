/**
 * 生产规划技能的入口：解析出该用哪个技能，再交给已装配的生产服务端口执行。
 *
 * 数据通道：`PlanSlice`（有界的规划上下文）+ `ProductionServices.planSkillRunner`（执行端口）→ 本模块
 * → 结构化的 `PlanProposal` 或 `RepairProposal`，不返回自由文本 markdown。
 *
 * 技能执行契约（D-021、D-022）：
 *   1. 传给端口的 `allowedTools` 是「技能允许调用哪些工具」的权限列表，不是完成条件；技能什么时候结束
 *      由宿主判定——技能声明 `completion: tool_commit` 时，必需工具首次成功后宿主就结束该技能，
 *      不等模型再输出收尾文本（契约与判定见 `packages/skills/src/loader.ts`、`packages/agent` 的 toolLoop）；
 *   2. 轮次、调用次数与输出预算不在本模块设置，由技能执行侧（`packages/agent` 的会话）施加；
 *   3. 失败分类：路由解析失败、端口返回失败、端口抛异常、结果既无 patch 也无 repair 都是
 *      `invalid_input` 且 `recoverable: true`，是否重试由调用方决定；本模块不重试、不写库。
 */

import {
  type PlanPatch,
  type PlanSlice,
  type ProductionResult,
  type RepairProposal,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { ProductionServices } from "@markartland/shared";
import { serverContext } from "./context";
import { type ResolvedSkillRoute, SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";

// ── 结构化产物与上下文 ──────────────────────────────────────────────────────────

/** 规划技能产出的结构化提案：一条待提交的方案补丁及其元信息。 */
export interface PlanProposal {
  patchId: string;
  planId: string;
  /** 补丁基于哪一版方案；提交时用它做修订冲突检查。 */
  baseRevision: number;
  /** 给人看的变更摘要，不是机器解析对象。 */
  summary: string;
  patch: PlanPatch;
}

/** 解析技能路由用的上下文；字段为空按「不限定」处理，由路由矩阵按阶梯回退。 */
export interface ProductionSkillContext {
  /** 项目级场景判别值，如 `"comic_drama"`、`"game_promo"`。 */
  scenario?: string | null;
  /** 这次生产要做的目标类型，如 `"skeleton"`、`"shooting_plan"`。 */
  targetKind?: string | null;
  /** 项目画风，用于按画风路由。 */
  artStyle?: string | null;
  /** 项目题材，用于按题材路由。 */
  genre?: string | null;
}

// ── 技能路由解析 ────────────────────────────────────────────────────────────────

/**
 * 用技能路由矩阵解析出这次生产该用哪个技能；没有匹配路由时返回 null（该槽位是可选的）。
 *
 * 固定用 `workflow_skill` 槽位、把生产目标当作 targetKind 去匹配，场景专属路由（如 game_promo 的 skeleton）
 * 由矩阵的阶梯规则优先命中。矩阵里有行但技能在当前环境没注册（未注册、被禁用、命中多条）时，
 * `resolveSkillRoute` 抛 `SkillRouteError`，这里吞掉并返回 null，让调用方回退到通用错误而不是崩。
 */
export function resolveProductionSkill(context: ProductionSkillContext): ResolvedSkillRoute | null {
  const { db } = serverContext();
  const skills = skillSource();

  const lookup = {
    find: (name: string) => {
      const skill = skills.find(name);
      return skill ? { name: skill.name, enabled: skill.enabled } : undefined;
    },
  };

  try {
    return resolveSkillRoute(
      db,
      {
        slot: "workflow_skill",
        context: {
          projectType: context.scenario ?? null,
          targetKind: context.targetKind ?? null,
          artStyle: context.artStyle ?? null,
          genre: context.genre ?? null,
          modelRef: null,
        },
        required: false,
      },
      lookup,
    );
  } catch (error) {
    // `SkillRouteError`（miss / ambiguous / skill_unknown / skill_disabled）在路由有配置但技能
    // 尚未注册到当前环境时是预期结果；返回 null 让调用方给通用错误，不往上抛。
    if (error instanceof SkillRouteError) {
      return null;
    }
    throw error;
  }
}

// ── 执行入口与辅助 ──────────────────────────────────────────────────────────────

/**
 * 执行一次生产技能调用。
 *
 * 步骤：用 plan slice 推出目标类型 → 解析技能路由 → 委托给 `services.planSkillRunner` →
 * 把结果收敛成 `PlanProposal`（有 patch）或原样返回 `RepairProposal`（有 repair）。
 *
 * 当前实现从 `planSlice.goal` 的关键词猜 `targetKind`，`scenario` 固定为 null（场景本应从项目记录读）；
 * 传给端口的 `planRef` 是占位值（空 id、修订 0），`allowedTools` 为空数组——即不授予任何工具权限。
 * 失败一律返回 `invalid_input` 且 `recoverable: true`，`details.skillName` 带上解析到的技能名便于排查。
 */
export async function runSkill(
  planSlice: PlanSlice,
  services: ProductionServices,
): Promise<ProductionResult<PlanProposal | RepairProposal>> {
  // 从 plan slice 的元信息构造解析上下文：目标类型靠 goal 文本推断，场景本应从项目记录读，
  // 当前实现只留 null。
  const { db } = serverContext();

  const context: ProductionSkillContext = {
    scenario: null,
    targetKind: inferTargetKind(planSlice.goal),
    artStyle: null,
    genre: null,
  };

  const route = resolveProductionSkill(context);
  if (!route) {
    return productionError("invalid_input", "No skill route found for the given plan context", {
      recoverable: true,
      details: { goal: planSlice.goal.slice(0, 200) },
    });
  }

  // 委托给已装配的 C 端口；`allowedTools` 是权限而不是完成条件（见文件头），当前不授予任何工具。
  const allowedTools: readonly string[] = [];

  try {
    const result = await services.planSkillRunner({
      kind: "plan",
      planRef: { planId: "", revision: 0 },
      slice: planSlice,
      allowedTools,
    });

    if (!result.ok) return result;

    const { patch, repair } = result.value;

    if (repair) {
      return productionOk(repair as RepairProposal);
    }

    if (!patch) {
      return productionError("invalid_input", "Skill returned neither patch nor repair", {
        recoverable: true,
        details: { skillName: route.skillName },
      });
    }

    const proposal: PlanProposal = {
      patchId: patch.patchId,
      planId: patch.planId,
      baseRevision: patch.baseRevision,
      summary: patch.summary,
      patch,
    };

    return productionOk(proposal);
  } catch (error) {
    return productionError("invalid_input", `Skill execution failed: ${(error as Error).message}`, {
      recoverable: true,
      details: { skillName: route.skillName },
    });
  }
}

// ── 目标类型推断 ────────────────────────────────────────────────────────────────

/**
 * 从目标文本猜生产目标类型，用于路由解析。
 *
 * 只是关键词启发式，按 `skeleton` → `strategy` → `episode_script` → `shooting_plan` →
 * `storyboard_table` → `derived_assets` 的顺序取第一个命中的；都命不中就返回 null。
 * 正式接线应由运行上下文显式传 targetKind，不要依赖这里的猜测。
 */
function inferTargetKind(goal: string): string | null {
  const lower = goal.toLowerCase();

  if (lower.includes("skeleton") || lower.includes("骨架")) return "skeleton";
  if (lower.includes("strategy") || lower.includes("策略") || lower.includes("改编"))
    return "strategy";
  if (lower.includes("episode") || lower.includes("剧本") || lower.includes("分集"))
    return "episode_script";
  if (lower.includes("shooting") || lower.includes("拍摄") || lower.includes("导演"))
    return "shooting_plan";
  if (lower.includes("storyboard") || lower.includes("分镜")) return "storyboard_table";
  if (lower.includes("asset") || lower.includes("资产") || lower.includes("素材"))
    return "derived_assets";

  return null;
}
