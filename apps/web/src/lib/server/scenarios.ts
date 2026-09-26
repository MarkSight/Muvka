/**
 * 场景解析的唯一 owner：把管理端存的 `scenario_configs` 行盖在内置注册表之上，解析出项目实际用的场景。
 *
 * 数据通道：`scenario_configs`（管理端写入）与 `@/lib/scenarios/registry`（内置组合）→ 本模块 →
 * 项目创建校验、导航与 Agent 会话。
 * 解析顺序（先命中先算）：projectType 对应的 DB 行 → 内置场景 → `comic_drama` 内置。
 * 不变量：解析永不抛错，也不返回没有 stage 的场景——DB 行存在但组合后 stage 全空时整体回退
 * `comic_drama`，既有项目不会被困在空导航里。
 * 新增场景的步骤：在 `@/lib/scenarios/registry` 加组合（stage id 只能取 `catalog.ts` 已登记的），
 * 需要的话再声明 `entryStageId`/`skills`/`requiredProviders`，然后跑 `lib/scenarios/registry.test.ts`
 * 与场景配置 API 测试；本模块只消费注册表，不负责注册，也不改注册顺序。
 * 边界：`ScenarioConfig` → 可渲染 `Scenario` 的合成在 registry 的 `composeScenario`，本模块只管
 * DB 覆盖、继承解析与保存校验。
 *
 * @see docs/designs/2026-07-03-模块化场景配置体系.md（D3～D6、D9）
 */
import {
  BUILTIN_SCENARIOS,
  DEFAULT_SCENARIO_ID,
  type Scenario,
  composeScenario,
  findBuiltinScenario,
  getScenario,
} from "@/lib/scenarios/registry";
import { type MarkArtLandDb, scenarioConfigs } from "@markartland/db";
import {
  type ScenarioConfig,
  type ScenarioConfigInput,
  ScenarioConfigSchema,
  findBrokenCapabilityBindings,
  findBrokenNodeReviewGateReferences,
  findBrokenObjectRelations,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findDuplicateStageIds,
  findUnknownBindingTaskTypes,
  findUnknownObjectIds,
  now,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { isKnownStageId } from "../scenarios/catalog";

/** 管理 UI 与创建入口用的场景摘要：DB 行覆盖内置行，`config` 总是已归一化的完整配置。 */
export interface ScenarioSummary {
  config: ScenarioConfig;
  /** id 与代码里的内置场景对得上。 */
  builtin: boolean;
  /** 被 DB 行盖住了（DELETE 覆盖行即恢复代码默认）。 */
  overridden: boolean;
  /** 组合后 stage 非空，可在创建入口选到。 */
  available: boolean;
}

/**
 * 把 `scenario_configs` 行解析成 `ScenarioConfig`：列的 JSON 字段交给 schema 校验。
 *
 * 不做兜底修补——历史行若形状不合 schema 就直接抛错，由上层按失败处理；
 * `customObjects`/`extends`/`parameters`/`requiredProviders` 是后加的列，旧行可能为 null，按 schema 默认值补。
 */
function rowToConfig(row: typeof scenarioConfigs.$inferSelect): ScenarioConfig {
  return ScenarioConfigSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    published: row.published,
    entryStageId: row.entryStageId,
    stages: row.stages,
    skills: row.skills,
    rolePrompt: row.rolePrompt,
    objectGraph: row.objectGraph,
    stageGraph: row.stageGraph,
    capabilityBindings: row.capabilityBindings,
    reviewGates: row.reviewGates,
    customObjects: row.customObjects ?? [],
    extends: row.extends ?? null,
    parameters: row.parameters ?? [],
    requiredProviders: row.requiredProviders ?? [],
  });
}

/**
 * 列出全部场景供管理 UI 与创建选择器用：内置在前、DB 自建行在后，同 id 时 DB 行覆盖内置。
 *
 * 未放出的场景也会返回（管理 UI 要能看到），筛选由调用方按 `config.published` 做；
 * 纯读，无副作用。
 */
export function listScenarioSummaries(db: MarkArtLandDb): ScenarioSummary[] {
  const rows = db.select().from(scenarioConfigs).all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const summaries: ScenarioSummary[] = [];
  for (const builtin of BUILTIN_SCENARIOS) {
    const row = byId.get(builtin.id);
    byId.delete(builtin.id);
    const config = row ? rowToConfig(row) : ScenarioConfigSchema.parse(builtin);
    summaries.push({
      config,
      builtin: true,
      overridden: !!row,
      available: composeScenario(config).available,
    });
  }
  for (const row of byId.values()) {
    const config = rowToConfig(row);
    summaries.push({
      config,
      builtin: false,
      overridden: false,
      available: composeScenario(config).available,
    });
  }
  return summaries;
}

/**
 * 解析既有项目渲染用的场景；`projectType` 为空或未知值都回退 `comic_drama`。
 *
 * 这里刻意不看 `published`：放出开关只作用于创建入口，下架场景不得让已经在用它的项目瘫痪
 * （@see docs/designs/2026-07-03-模块化场景配置体系.md（A7））。解析结果保证有 stage，
 * 见文件头的不变量。
 */
export function resolveProjectScenario(
  db: MarkArtLandDb,
  projectType: string | null | undefined,
): Scenario {
  const row = projectType
    ? db.select().from(scenarioConfigs).where(eq(scenarioConfigs.id, projectType)).get()
    : undefined;
  const builtin = findBuiltinScenario(projectType);
  const composed = row
    ? composeScenario(rowToConfig(row))
    : builtin
      ? composeScenario(builtin, { builtinDisplay: true })
      : undefined;
  if (composed?.available) return composed;
  // D3 未知 id / D4 组合后为空 → 回退 comic_drama 内置（该内置必然可用，不再递归兜底）。
  return getScenario(DEFAULT_SCENARIO_ID);
}

/**
 * 创建入口的闸门：只有已放出且至少有一个 stage 的场景才能建项目，其余返回 `null`
 * （route 据此回 400 `invalid_project_type`，见 D6）。纯读。
 */
export function resolveCreatableScenario(db: MarkArtLandDb, projectType: string): Scenario | null {
  const summary = listScenarioSummaries(db).find((s) => s.config.id === projectType);
  if (!summary || !summary.config.published || !summary.available) return null;
  return composeScenario(summary.config, {
    builtinDisplay: summary.builtin && !summary.overridden,
  });
}

/**
 * 检查场景声明的 provider 前置是否齐备，返回缺失的 provider 类别。
 *
 * 只做告警：创建项目时提示用户去配连接，不阻止创建。场景不存在时返回空数组。
 */
export function checkProviderPrerequisites(
  db: MarkArtLandDb,
  projectType: string,
  configuredProviderKinds: Set<string>,
): string[] {
  const summary = listScenarioSummaries(db).find((s) => s.config.id === projectType);
  if (!summary) return [];
  const required = summary.config.requiredProviders ?? [];
  return required.filter((kind) => !configuredProviderKinds.has(kind));
}

/** 保存场景配置被拒时的稳定错误码；管理 UI 按它展示具体是哪一类校验没过。 */
export type ScenarioSaveError =
  | "invalid_stages"
  | "duplicate_stages"
  | "invalid_entry_stage"
  | "invalid_objects"
  | "broken_object_relations"
  | "broken_stage_graph"
  | "broken_capability_bindings"
  | "unknown_binding_task_types"
  | "broken_review_gates";

/**
 * 校验并按 id upsert 一条场景配置（管理端写入路径，见 D9）。
 *
 * 未知或重复的 stage id 在这里就被拒，好让解析时的丢弃分支（D5）只处理目录演进，不替坏写入兜底。
 * 校验按固定顺序短路，返回第一个命中的错误码；任一项不过都不写库。成功写单行并回归一化后的配置，
 * 按 id upsert 所以重复提交同一配置是幂等的。
 */
export function saveScenarioConfig(
  db: MarkArtLandDb,
  config: ScenarioConfig,
): { error: ScenarioSaveError } | { config: ScenarioConfig } {
  const parsed = ScenarioConfigSchema.parse(config);
  const unknown = parsed.stages.filter((stage) => !isKnownStageId(stage.id));
  if (unknown.length > 0) return { error: "invalid_stages" };
  if (findDuplicateStageIds(parsed.stages).length > 0) return { error: "duplicate_stages" };
  if (parsed.entryStageId && !parsed.stages.some((stage) => stage.id === parsed.entryStageId)) {
    return { error: "invalid_entry_stage" };
  }
  if (findUnknownObjectIds(parsed.objectGraph, parsed.customObjects).length > 0) {
    return { error: "invalid_objects" };
  }
  if (findBrokenObjectRelations(parsed.objectGraph).length > 0) {
    return { error: "broken_object_relations" };
  }
  if (
    findBrokenStageObjectReferences(parsed.objectGraph, parsed.stageGraph).length > 0 ||
    findBrokenStageEdges(parsed.stageGraph).length > 0
  ) {
    return { error: "broken_stage_graph" };
  }
  if (findBrokenCapabilityBindings(parsed.stageGraph, parsed.capabilityBindings).length > 0) {
    return { error: "broken_capability_bindings" };
  }
  // 绑定到不存在的 TaskType 永远匹配不到任务，会持久化成永不触发的节点。与任务中心对
  // `tasks.type` 的校验同口径，在配置边界就拦掉。
  if (findUnknownBindingTaskTypes(parsed.capabilityBindings).length > 0) {
    return { error: "unknown_binding_task_types" };
  }
  if (
    findBrokenReviewGateReferences(parsed.objectGraph, parsed.reviewGates).length > 0 ||
    findBrokenNodeReviewGateReferences(parsed.stageGraph, parsed.reviewGates).length > 0
  ) {
    return { error: "broken_review_gates" };
  }
  const value = {
    id: parsed.id,
    name: parsed.name,
    description: parsed.description,
    icon: parsed.icon,
    published: parsed.published,
    entryStageId: parsed.entryStageId,
    stages: parsed.stages,
    skills: parsed.skills,
    rolePrompt: parsed.rolePrompt,
    objectGraph: parsed.objectGraph,
    stageGraph: parsed.stageGraph,
    capabilityBindings: parsed.capabilityBindings,
    reviewGates: parsed.reviewGates,
    customObjects: parsed.customObjects,
    extends: parsed.extends,
    parameters: parsed.parameters,
    requiredProviders: parsed.requiredProviders,
    updatedAt: now(),
  };
  db.insert(scenarioConfigs)
    .values(value)
    .onConflictDoUpdate({ target: scenarioConfigs.id, set: value })
    .run();
  return { config: parsed };
}

/**
 * 删除一条自建场景，或删掉内置场景的覆盖行把它重置回代码默认；没有对应行时返回 `false`。
 */
export function deleteScenarioConfig(db: MarkArtLandDb, id: string): boolean {
  const row = db.select().from(scenarioConfigs).where(eq(scenarioConfigs.id, id)).get();
  if (!row) return false;
  db.delete(scenarioConfigs).where(eq(scenarioConfigs.id, id)).run();
  return true;
}

/**
 * 解析场景继承：把子配置递归合并到基场景上，返回合并后的完整配置。
 *
 * 合并口径（子覆盖基）：
 * - 集合类字段（`stages`/`objectGraph`/`stageGraph`/`capabilityBindings`/`reviewGates`/`customObjects`）：
 *   子非空用子，否则用基；
 * - `skills`：取并集；
 * - `rolePrompt`：子非 `null` 用子，否则用基；
 * - `extends`/`parameters`：总是用子（`extends` 解析后置 `null`）；
 * - `id`/`name`/`description`/`icon`/`published`/`entryStageId`：总是用子。
 *
 * `visited` 是内部参数，只用于环检测，调用方不要传。
 *
 * @throws 继承成环（错误消息用箭头拼出链路）或 `extends` 指向不存在的 id 时抛错。
 */
export function resolveInheritance(
  config: ScenarioConfigInput,
  allConfigs: Map<string, ScenarioConfigInput>,
  visited: Set<string> = new Set(),
): ScenarioConfig {
  // 先过 schema，拿到补全默认值后的配置。
  const parsed = ScenarioConfigSchema.parse(config);

  // 没有 extends，说明已经解析到底，直接返回自身。
  if (!parsed.extends) {
    return parsed;
  }

  // 环检测：visited 是当前递归链上的 id，重复出现即成环。
  if (visited.has(parsed.id)) {
    throw new Error(
      `Circular scenario inheritance detected: ${[...visited, parsed.id].join(" → ")}`,
    );
  }
  visited.add(parsed.id);

  // 基场景必须在给定的配置表里；找不到当配置错误，不静默跳过。
  const baseInput = allConfigs.get(parsed.extends);
  if (!baseInput) {
    throw new Error(`Base scenario not found: ${parsed.extends}`);
  }

  // 基场景自己可能还有 extends，先递归解析出它。
  const base = resolveInheritance(baseInput, allConfigs, visited);

  // 合并：子覆盖基。
  return ScenarioConfigSchema.parse({
    // 身份字段总是取子。
    id: parsed.id,
    name: parsed.name,
    description: parsed.description,
    icon: parsed.icon,
    published: parsed.published,
    entryStageId: parsed.entryStageId,

    // 集合字段：子非空用子，否则用基。
    stages: parsed.stages.length > 0 ? parsed.stages : base.stages,
    objectGraph: parsed.objectGraph.objects.length > 0 ? parsed.objectGraph : base.objectGraph,
    stageGraph: parsed.stageGraph.nodes.length > 0 ? parsed.stageGraph : base.stageGraph,
    capabilityBindings:
      parsed.capabilityBindings.length > 0 ? parsed.capabilityBindings : base.capabilityBindings,
    reviewGates: parsed.reviewGates.length > 0 ? parsed.reviewGates : base.reviewGates,
    customObjects: parsed.customObjects.length > 0 ? parsed.customObjects : base.customObjects,

    // 技能取并集，顺序为基在前、子在后的去重结果。
    skills: [...new Set([...base.skills, ...parsed.skills])],

    // rolePrompt：子声明了就用子，`null` 表示跟随基。
    rolePrompt: parsed.rolePrompt ?? base.rolePrompt,

    // 继承字段取子；解析完成后不再 extends。
    extends: null,
    parameters: parsed.parameters,
  });
}
