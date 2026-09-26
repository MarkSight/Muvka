/**
 * 场景展示层：把场景配置与接口 DTO 解析成可直接渲染的名称、描述与节点标签。
 *
 * 边界：只解析展示文案，不解析能力与阶段（组合在 `registry.ts` 的 `composeScenario`）；
 * 字典里没有对应键时一律回落配置里的纯文本，不抛错、不显示空串。
 * 单一 owner：项目选择器、agent 控制台与管理端 section 都用这里的口径。
 */

import type { ScenarioConfig } from "@markartland/shared";
import type { Scenario } from "./registry";

/** `GET /api/scenarios` 单条的场景线上形状。 */
export type ScenarioSummaryDto = ScenarioConfig & {
  /** 是否内置场景（出厂配置）。 */
  builtin: boolean;
  /** 是否被管理端的 `scenario_configs` 行覆盖。 */
  overridden: boolean;
  /** 派生：至少有一个能渲染的阶段，能用来建项目。 */
  available: boolean;
  /** 解析后的落地阶段（配置 entry → 首个阶段 → novel 兜底）。 */
  entryStage: string;
};

/**
 * 未被覆盖的内置场景挂 i18n key（可翻译），被覆盖或自定义的场景显示管理端录入的纯文本。
 */
type ScenarioLike = Pick<Scenario, "name" | "description" | "nameKey" | "descriptionKey">;

/** 仅当内置默认值生效（内置且未被覆盖）时才挂 i18n key。 */
export function summaryDisplay(dto: ScenarioSummaryDto): ScenarioLike {
  const localized = dto.builtin && !dto.overridden;
  return {
    name: dto.name,
    description: dto.description,
    nameKey: localized ? `scenario_${dto.id}` : undefined,
    descriptionKey: localized ? `scenario_${dto.id}_desc` : undefined,
  };
}

/** 场景名：有 i18n key 且字典里有该键就用字典，否则回落纯文本。 */
export function scenarioDisplayName(
  scenario: ScenarioLike,
  t: Record<string, string | undefined>,
): string {
  return (scenario.nameKey ? t[scenario.nameKey] : undefined) ?? scenario.name;
}

/** 场景描述，解析规则同 {@link scenarioDisplayName}。 */
export function scenarioDisplayDescription(
  scenario: ScenarioLike,
  t: Record<string, string | undefined>,
): string {
  return (scenario.descriptionKey ? t[scenario.descriptionKey] : undefined) ?? scenario.description;
}

/**
 * 节点标签的本地化：约定键名 `stageNode_<scenarioId>_<nodeId>`，取不到就用配置里的原始标签。
 *
 * 自定义或被覆盖的场景按同样规则拼键，但字典里没有对应条目，因此总是回落原始标签——这是有意的，
 * 管理端录入的标签要原样显示。
 */
export function stageNodeDisplayLabel(
  scenarioId: string,
  nodeId: string,
  rawLabel: string,
  t: Record<string, string | undefined>,
): string {
  const key = `stageNode_${scenarioId}_${nodeId}`;
  return t[key] ?? rawLabel;
}
