/**
 * 技能路由矩阵 — 统一目录（唯一 owner）。
 *
 * - slots.ts：slot 声明 + 显式访问顺序（UI 层数 == 查找层数的唯一来源）
 * - builtin.ts：内置行（等价复刻矩阵前的硬编码取值）
 * - resolver.ts：逐级 first-hit 解析 + priority 优选 + 决策记录
 * - config.ts：CRUD + 配置期冲突拒绝（同键同优先级 409）
 *
 * 设计：docs/designs/2026-07-06-技能路由矩阵与可控调用体系.md
 */
export {
  SKILL_ROUTE_SLOT_DECLARATIONS,
  normalizeRouteValue,
  routeValuesEqual,
  type SkillRouteSlotDeclaration,
} from "./slots";
export { BUILTIN_SKILL_ROUTES } from "./builtin";
export {
  SkillRouteError,
  effectiveSkillRoutes,
  resolveSkillRoute,
  type ResolvedSkillRoute,
  type SkillRouteErrorCode,
} from "./resolver";
export {
  deleteSkillRoute,
  listSkillRouteSummaries,
  saveSkillRoute,
  type SkillRouteConfigError,
  type SkillRouteConfigErrorCode,
  type SkillRouteSummary,
} from "./config";
