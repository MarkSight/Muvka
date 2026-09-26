/**
 * 场景配置与创作来源契约，限制管理员配置只能组合代码中已实现的工作流能力。
 *
 * 场景配置把已有阶段能力组合成工作区，并控制该场景是否出现在项目创建入口。
 * 阶段 id 必须引用代码维护的能力目录 `apps/web/src/lib/scenarios/catalog.ts`；配置只能组合已有页面，不能创建新阶段。
 */
import { z } from "zod";
import {
  type CreativeObjectCapability,
  CreativeObjectCapabilitySchema,
  EMPTY_SCENARIO_OBJECT_GRAPH,
  EMPTY_SCENARIO_STAGE_GRAPH,
  ScenarioCapabilityBindingSchema,
  ScenarioObjectGraphSchema,
  ScenarioReviewGateSchema,
  ScenarioStageGraphSchema,
} from "./workflowObject.js";

/** 场景 id 的 snake_case 格式约束，供读写边界共用。 */
export const SCENARIO_ID_RE = /^[a-z0-9]+(?:_[a-z0-9]+)*$/;

/** 限制角色提示词长度，避免膨胀每轮冻结的 Agent 提示词。 */
export const SCENARIO_ROLE_PROMPT_MAX = 8000;

/**
 * 场景创作流程采用的起始资料类型。
 *
 * - `novel`：由导入或创作的小说生成章节、章节事件和规划文档；旧配置默认沿用此路径。
 * - `brief`：没有源小说，首份规划文档直接以项目简介（`projects.intro`）为依据。
 *
 * `creativeDocumentTasks` 和每轮项目上下文都读取此值，避免无小说来源的场景要求用户提供无法生成的章节事件。
 */
export const SCENARIO_SOURCE_KINDS = ["novel", "brief"] as const;
/** 旧版场景配置来源的有限值域。 */
export const ScenarioSourceKindSchema = z.enum(SCENARIO_SOURCE_KINDS);
/** 从旧版对象图推导出的场景起始资料类型。 */
export type ScenarioSourceKind = z.infer<typeof ScenarioSourceKindSchema>;

/**
 * 根据对象图推导旧版场景的资料来源；尚未对象化的空图继续按小说流程兼容。
 *
 * 来源不单独存储：是否包含小说对象与是否以小说为起点是同一事实，分开保存会与工作流图冲突。
 */
export function scenarioSourceKind(scenario: {
  objectGraph: { objects: string[] };
}): ScenarioSourceKind {
  // 空图表示配置尚未对象化，不代表没有小说，因此继续使用旧版小说前置条件。
  if (scenario.objectGraph.objects.length === 0) return "novel";
  return scenario.objectGraph.objects.includes("novel") ? "novel" : "brief";
}

/**
 * 统一创作方案（`creative_plan_v1.brief.source`）明确携带的来源类型。`idea` 不需要小说对象或章节事件；`mixed` 保留小说素材。
 * 旧版场景仍从对象图推导来源。
 */
export const UNIFIED_SOURCE_KINDS = ["idea", "novel", "mixed"] as const;
/** 统一创作方案可声明的起始资料来源。 */
export const UnifiedSourceKindSchema = z.enum(UNIFIED_SOURCE_KINDS);
/** 统一创作方案中的来源类型。 */
export type UnifiedSourceKind = z.infer<typeof UnifiedSourceKindSchema>;

/**
 * 将方案显式来源映射到旧版前置条件视图；不读取对象图，因此同一场景可按方案来源得到不同前置条件。
 */
export function scenarioSourceKindForPlanSource(source: UnifiedSourceKind): ScenarioSourceKind {
  return source === "idea" ? "brief" : "novel";
}

/** 单个场景阶段的配置结构。 */
export const ScenarioStageConfigSchema = z.object({
  /** 阶段能力 id，必须存在于代码维护的能力目录。 */
  id: z.string().min(1),
  /** 此阶段是否显示停靠的 AgentChatPanel。 */
  panel: z.boolean().default(false),
});
/** 单个场景阶段的解析后配置。 */
export type ScenarioStageConfig = z.infer<typeof ScenarioStageConfigSchema>;

/** 参数化场景在实例化时可接受的参数定义结构。 */
export const ScenarioParameterSchema = z.object({
  /** 上下文与条件判断使用的稳定参数键，长度为 1–80 个字符。 */
  key: z.string().min(1).max(80),
  /** 参数值类型；enum 的具体候选值由 options 提供。 */
  type: z.enum(["boolean", "number", "string", "enum"]),
  /** 实例化时未提供该参数则采用的值。 */
  default: z.unknown(),
  /** type 为 enum 时允许的字符串值。 */
  options: z.array(z.string()).optional(),
  /** 管理界面展示的标签，最多 120 个字符。 */
  label: z.string().max(120).default(""),
});
/** 通过参数 schema 校验后的场景参数。 */
export type ScenarioParameter = z.infer<typeof ScenarioParameterSchema>;

/** 管理员可保存的场景定义；只能组合代码已有能力。 */
export const ScenarioConfigSchema = z.object({
  /** 写入 `projects.projectType` 的 snake_case 标识。 */
  id: z.string().regex(SCENARIO_ID_RE),
  /** 管理员填写的非空显示名，最多 120 个字符；内置场景名称由 i18n 提供。 */
  name: z.string().min(1).max(120),
  /** 管理员可读说明最多 500 个字符。 */
  description: z.string().max(500).default(""),
  /** 共享阶段图标表中的名称；未知名称由界面层回退处理。 */
  icon: z.string().default("boxes"),
  /** 发布后场景才会出现在项目创建入口。 */
  published: z.boolean().default(false),
  /** 创建项目后的落地阶段，必须属于 `stages`。 */
  entryStageId: z.string().nullable().default(null),
  stages: z.array(ScenarioStageConfigSchema).default([]),
  /** 注入该场景 Agent 的技能名；空数组表示使用全部已启用技能。 */
  skills: z.array(z.string().min(1)).default([]),
  /** Agent 角色提示词最多 8000 个字符；null 表示使用引擎默认值。 */
  rolePrompt: z.string().max(SCENARIO_ROLE_PROMPT_MAX).nullable().default(null),
  /**
   * 对象化工作流模型。stages 决定可见工作区容器，objectGraph/stageGraph 描述容器操作的创作对象与场景内流转。
   */
  objectGraph: ScenarioObjectGraphSchema.default(EMPTY_SCENARIO_OBJECT_GRAPH),
  stageGraph: ScenarioStageGraphSchema.default(EMPTY_SCENARIO_STAGE_GRAPH),
  capabilityBindings: z.array(ScenarioCapabilityBindingSchema).default([]),
  reviewGates: z.array(ScenarioReviewGateSchema).default([]),
  /**
   * 仅对此场景生效的自定义对象能力，用于扩展内置 CREATIVE_OBJECT_CAPABILITIES；这些对象可出现在本场景的 objectGraph。
   */
  customObjects: z.array(CreativeObjectCapabilitySchema).default([]),
  /**
   * 继承的基础场景 id；保存时将基础配置与当前覆盖层合并，null 表示独立场景。
   */
  extends: z.string().regex(SCENARIO_ID_RE).nullable().default(null),
  /**
   * 此场景可在实例化时覆盖的参数定义。
   */
  parameters: z.array(ScenarioParameterSchema).default([]),
  /**
   * 场景完整运行所需的 provider 类别；缺少时在创建项目时告警，但不阻止创建。
   */
  requiredProviders: z.array(z.enum(["text", "image", "video", "tts"])).default([]),
  //
  // 此处不接受 customTaskTypes：TaskCenter.create 只解析内置 TaskType，worker 也按内置类型注册，场景表没有该字段。
  // 旧实现虽校验此字段却未保存，重载后会消失；它还会绕过 findUnknownBindingTaskTypes，让无执行器的节点通过校验。
  // 新任务类型必须同时加入 TaskType、能力目录并注册 worker。
});
/** 通过场景配置 schema 校验后的完整配置。 */
export type ScenarioConfig = z.infer<typeof ScenarioConfigSchema>;
/** 可省略带默认值字段的场景配置输入，用于内置场景定义。 */
export type ScenarioConfigInput = z.input<typeof ScenarioConfigSchema>;

/** PUT /api/scenarios/:id 的请求体；id 由路由参数提供。 */
export const ScenarioConfigUpdateSchema = ScenarioConfigSchema.omit({ id: true });
/** 更新场景配置时可提交的字段集合。 */
export type ScenarioConfigUpdate = z.infer<typeof ScenarioConfigUpdateSchema>;

/**
 * 在写入边界拒绝重复阶段 id，避免导航重复项和阶段 key 冲突；
 * 见 `docs/designs/2026-07-03-模块化场景配置体系.md` D9。
 */
export function findDuplicateStageIds(stages: ScenarioStageConfig[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const stage of stages) {
    if (seen.has(stage.id)) dupes.add(stage.id);
    seen.add(stage.id);
  }
  return [...dupes];
}
