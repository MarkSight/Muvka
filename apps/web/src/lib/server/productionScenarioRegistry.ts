/**
 * 场景生产模块注册表：把场景名映射到 `ScenarioProductionModule` 实现，供投影器与 worker 取用。
 *
 * 数据通道：场景模块（`./productionScenarios/*`）→ 本模块的进程内注册表 → `getScenarioModule` /
 * 三个 `*WithRegistry` 入口。注册在模块导入时完成（文件末尾的 bootstrap 段）。
 * 注册顺序契约：注册顺序就是 `getAllModules()` 的返回顺序（Map 插入序），当前是
 * comic_drama、game_promo、product_promo；消费方若要按固定顺序遍历，改这三行的顺序会改变行为。
 * 新增场景的步骤：
 *   1. 在 `./productionScenarios/` 下写基础模块与扩展模块（J/K/L 各自持有）；
 *   2. 在文件顶部 import 段加两个 import（保持现有 import 顺序按场景分组）；
 *   3. 在 bootstrap 段加一行 `registerScenarioModule(composeScenarioModules(基础, 扩展))`；
 *   4. 不要在别处再注册同名场景：重复注册会失败。
 * 不变量：一个场景只允许一个模块（重复注册按 `invalid_input` 拒绝）；未知场景返回 `undefined`，
 * 绝不回落到某个默认模块。
 * 边界：注册表是进程内单例，不持久化；`clearRegistry` 只给测试隔离用。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import {
  type CreativePlan,
  type PlanValidation,
  type ProductionRequirements,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";
import { comicDramaModule } from "./productionScenarios/comicDrama.js";
import { comicSeriesModule } from "./productionScenarios/comicSeries.js";
import { gamePromoModule } from "./productionScenarios/gamePromo.js";
import { gamePromoVariantsModule } from "./productionScenarios/gamePromoVariants.js";
import { productPromoModule } from "./productionScenarios/productPromo.js";
import { productPromoChangesModule } from "./productionScenarios/productPromoChanges.js";

// ── 进程内可变注册状态 ───────────────────────────────────────────────────────

/** 场景名 → 模块；进程内单例，`clearRegistry` 可清空。 */
const registry = new Map<string, ScenarioProductionModule>();

// ── 注册 ─────────────────────────────────────────────────────────────────────

/** 与 `registry` 同步维护的场景名集合，用于重复注册检查。 */
const REGISTERED_SCENARIOS = new Set<string>();

/**
 * 合并基础模块与扩展模块的校验结果：`valid` 取与，errors 与 warnings 按「基础在前」拼接，
 * 两边的失败信息都保留，不做去重。
 */
function mergeValidation(left: PlanValidation, right: PlanValidation): PlanValidation {
  return {
    valid: left.valid && right.valid,
    errors: [...left.errors, ...right.errors],
    warnings: [...left.warnings, ...right.warnings],
  };
}

/**
 * 把基础模块与它的系列/变体/变更扩展模块组合成一个模块。
 *
 * 三个入口都是「先跑基础、再跑扩展」：任一步失败就返回该失败，不合并。成功时：
 * - `validate` 合并校验结论（errors/warnings 拼接，见 `mergeValidation`）；
 * - `planRequirements` 按 groupId 合并组，`requiresTrustedMedia` 取或，锚点与备注取并集；
 * - `qualityRequirements` 按 requirementId 合并，`required` 取或，目标取并集，描述用「; 」拼接。
 * 扩展模块保留独立可调用性（J/K/L 的测试直接用），注册表里只暴露组合后的结果。
 */
function composeScenarioModules(
  base: ScenarioProductionModule,
  extension: ScenarioProductionModule,
): ScenarioProductionModule {
  return {
    scenario: base.scenario,
    validate(plan, sources) {
      const baseResult = base.validate(plan, sources);
      const extensionResult = extension.validate(plan, sources);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      return productionOk(mergeValidation(baseResult.value, extensionResult.value));
    },
    planRequirements(plan, capabilities) {
      const baseResult = base.planRequirements(plan, capabilities);
      const extensionResult = extension.planRequirements(plan, capabilities);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      const byGroup = new Map(baseResult.value.groups.map((group) => [group.groupId, group]));
      for (const extensionGroup of extensionResult.value.groups) {
        const current = byGroup.get(extensionGroup.groupId);
        if (!current) {
          byGroup.set(extensionGroup.groupId, extensionGroup);
          continue;
        }
        current.requiresTrustedMedia ||= extensionGroup.requiresTrustedMedia;
        current.requiredAnchorIds = [
          ...new Set([...current.requiredAnchorIds, ...extensionGroup.requiredAnchorIds]),
        ];
        current.notes = [...new Set([...current.notes, ...extensionGroup.notes])];
      }
      return productionOk({
        groups: [...byGroup.values()],
        capabilityNotes: [
          ...new Set([
            ...baseResult.value.capabilityNotes,
            ...extensionResult.value.capabilityNotes,
          ]),
        ],
      });
    },
    qualityRequirements(plan) {
      const baseResult = base.qualityRequirements(plan);
      const extensionResult = extension.qualityRequirements(plan);
      if (!baseResult.ok) return baseResult;
      if (!extensionResult.ok) return extensionResult;
      const requirements = new Map<string, QualityRequirement>();
      for (const requirement of [...baseResult.value, ...extensionResult.value]) {
        const current = requirements.get(requirement.requirementId);
        if (!current) {
          requirements.set(requirement.requirementId, requirement);
          continue;
        }
        current.required ||= requirement.required;
        current.targetIds = [...new Set([...current.targetIds, ...requirement.targetIds])];
        current.description = `${current.description}; ${requirement.description}`;
      }
      return productionOk([...requirements.values()]);
    },
  };
}

/**
 * 注册一个场景模块；一个场景只允许一个模块。
 *
 * 成功返回 `ok(true)`。模块缺 `scenario` 名按 `invalid_input` 失败（注意 `productionErrorLike`
 * 把 `recoverable` 标成 true，这种入参错误重试也没用）；场景已注册同样按 `invalid_input` 失败，
 * 且 `recoverable: false`。
 */
export function registerScenarioModule(module: ScenarioProductionModule): ProductionResult<true> {
  if (!module || !module.scenario) {
    return productionErrorLike("scenario module must have a non-empty scenario name");
  }
  if (REGISTERED_SCENARIOS.has(module.scenario)) {
    return {
      ok: false,
      code: "invalid_input",
      message: `scenario "${module.scenario}" already has a registered module; duplicates are not allowed`,
      recoverable: false,
      details: { scenario: module.scenario },
    };
  }
  registry.set(module.scenario, module);
  REGISTERED_SCENARIOS.add(module.scenario);
  return productionOk(true);
}

/**
 * 取场景对应的模块；未知场景返回 `undefined`，不回落到默认模块，由调用方转成
 * `unsupported_version`。
 */
export function getScenarioModule(scenario: string): ScenarioProductionModule | undefined {
  return registry.get(scenario);
}

/** 返回全部已注册模块，顺序为注册顺序；投影器与 worker 可安全遍历。 */
export function getAllModules(): ScenarioProductionModule[] {
  return [...registry.values()];
}

/** 清空注册表；只给测试做隔离用，生产代码不得调用（清了就没有任何场景可用）。 */
export function clearRegistry(): void {
  registry.clear();
  REGISTERED_SCENARIOS.clear();
}

// ── 导入时注册：J/K/L 的扩展模块与基础模块组合后再注册，避免调用方绕过素材、
// ── 媒体或连续性校验。新增场景在此处按同样的组合方式加一行。

registerScenarioModule(composeScenarioModules(comicDramaModule, comicSeriesModule));
registerScenarioModule(composeScenarioModules(gamePromoModule, gamePromoVariantsModule));
registerScenarioModule(composeScenarioModules(productPromoModule, productPromoChangesModule));

// ── 错误助手 ─────────────────────────────────────────────────────────────────

/**
 * 构造 `ProductionResult<never>` 的 `invalid_input` 错误；`recoverable` 固定 true。
 * 用在只做参数形状检查的校验步骤上——这类错误重试无用，调用方不要只看 recoverable。
 */
export function productionErrorLike(message: string): ProductionResult<never> {
  return {
    ok: false,
    code: "invalid_input",
    message,
    recoverable: true,
    details: {},
  };
}

// ── 便捷入口：按计划场景取注册模块并调用 ─────────────────────────────────────

/**
 * 用计划场景对应的模块校验计划。
 * 场景没注册时按 `unsupported_version` 失败（不可重试），绝不回落到默认模块。
 */
export function validatePlanWithRegistry(
  plan: CreativePlan,
  sources: SourceCatalog,
): ProductionResult<PlanValidation> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.validate(plan, sources);
}

/**
 * 用计划场景对应的模块取生产需求；`capabilities` 由调用方按当前模型能力传入。
 * 场景没注册时同样按 `unsupported_version` 失败。
 */
export function planRequirementsWithRegistry(
  plan: CreativePlan,
  capabilities: {
    imageModelAvailable: boolean;
    videoModes: readonly (
      | "text"
      | "first"
      | "last"
      | "first_last"
      | "reference"
      | "edit"
      | "extend"
    )[];
  },
): ProductionResult<ProductionRequirements> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.planRequirements(plan, capabilities);
}

/**
 * 用计划场景对应的模块取质量需求（硬门清单）。场景没注册时按 `unsupported_version` 失败。
 */
export function qualityRequirementsWithRegistry(
  plan: CreativePlan,
): ProductionResult<QualityRequirement[]> {
  const module = getScenarioModule(plan.scenario);
  if (!module) {
    return {
      ok: false,
      code: "unsupported_version",
      message: `no production module registered for scenario "${plan.scenario}"`,
      recoverable: false,
      details: { scenario: plan.scenario },
    };
  }
  return module.qualityRequirements(plan);
}
