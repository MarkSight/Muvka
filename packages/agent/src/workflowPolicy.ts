/**
 * workflow 路由与准入策略：把「用户这句话 + 界面位置 + 目标对象 + 任务类型」解析成一个
 * `WorkflowRoute`，再据此决定模型当前能激活哪些技能、能创建哪些任务、写状态前还缺什么。
 *
 * 数据通道：每轮的用户文本/surface/target/可用状态 → `resolveWorkflowIntent` →
 * `WorkflowRoute` → 两条消费路径：渲染成每轮注入的 route 说明（提示模型按阶段办事），
 * 以及工具执行时的 `assertWorkflowSideEffect`、`assertSkillInvocable` 判据（硬拒绝）。
 *
 * 三条解析路径，优先级从高到低：`production_v1` 统一生产运行 → 场景模型 stageGraph →
 * 内置漫画短剧阶段表 `WORKFLOW_STAGES`。
 *
 * 不变量：
 *   1. 路由只决定放行与提示文本，不改数据；拒绝时返回带 `code` 的错误对象，不静默降级。
 *   2. `evidence` 必须写清判定依据（`task:`/`intent:`/`target:`/`surface:`/`fallback:`），
 *      日志里能反推路由为什么这么判。
 *   3. 目标 id 缺失时不许猜，只能提示用户先选目标（见 `renderWorkflowRouteInstructions`）。
 */
import {
  type ScenarioWorkflowModel,
  type TaskType,
  type WorkflowRole,
  type WorkflowStageId,
  assertTaskCreatable,
  scenarioWorkflowStage,
  workflowStage,
} from "@muvka/shared";
import type { Skill } from "./skills.js";

/** 用户请求来自哪块界面；`chat` 没有对应阶段，只作兜底。 */
export type WorkflowSurface =
  | "chat"
  | "novel"
  | "script"
  | "production"
  | "assets"
  | "canvas"
  | "tasks";

/** 本轮工作的完成契约：模型要以哪种动作收尾，技能声明的 completion 要与之兼容。 */
export type WorkflowCompletionContract =
  | "answer"
  | "state_write"
  | "task_enqueue"
  | "review_report";

/**
 * 技能在流程里的角色种类。
 * `generator` 必须能创建生成任务或生成提示词，`executor` 必须能写项目状态，
 * 缺对应工具的技能会在 `assertSkillInvocable` 里被拒。
 */
export type WorkflowSkillKind =
  | "router"
  | "constraint"
  | "planner"
  | "executor"
  | "generator"
  | "supervisor";

/** 一次路由解析的输入。信息越全判得越准，缺省项按兜底路径处理。 */
export interface ResolveWorkflowIntentInput {
  /** 本轮用户原文（或宿主改写后的意图文本），关键词匹配与角色判定都读它。 */
  text: string;
  /** 当前界面位置；缺省 `chat`。 */
  surface?: WorkflowSurface;
  /** 本轮操作的目标对象；`id` 缺失时会被判成前置条件缺失。 */
  target?: { kind: string; id?: string } | null;
  taskType?: TaskType | null;
  /** 本轮已确认存在的状态键；不传表示宿主不提供状态摘要（跳过该项校验）。 */
  availableState?: readonly string[];
  /** 宿主本轮解析出的运行能力；文本模型不可用时会折算成 `text_model` 缺失。 */
  capabilities?: {
    textModelAvailable?: boolean;
    taskTypes?: readonly TaskType[];
  };
  /**
   * 场景 workflow 模型。提供时优先按场景的 stageGraph 与 capabilityBindings 判阶段与
   * 可用任务；为空时退回内置漫画短剧路由。
   */
  scenarioModel?: ScenarioWorkflowModel | null;
  /**
   * 执行调度模式：`production_v1` 按统一创作计划/运行判前置（不再要求小说与分集文档）；
   * `legacy`（缺省）保持既有守卫不变。
   */
  executionMode?: "legacy" | "production_v1";
}

/** 本轮路由结论，是技能可见性、任务创建、状态写入三处的共同判据。 */
export interface WorkflowRoute {
  /** 判定出的阶段；场景模式下是 `scn:<nodeId>`。 */
  stage: WorkflowStageId;
  surface: WorkflowSurface;
  /** 本轮角色，决定完成契约与技能的角色匹配。 */
  role: WorkflowRole;
  /** 本阶段允许创建的任务类型（来自阶段表或场景绑定）。 */
  allowedTaskTypes: readonly TaskType[];
  /** 仍缺的前置条件；工具调用时按 `satisfies` 逐项扣减。 */
  missingPrerequisites: readonly string[];
  completionContract: WorkflowCompletionContract;
  /** 本轮的 taskType 是否真的能由 agent 创建（阶段允许 + 能力表允许 + 无缺失前置）。 */
  taskCreatableByAgent: boolean;
  /** 判定依据链，按顺序是「主依据（task/intent/target/surface/fallback）」+ 目标 id + 能力标记。 */
  evidence: readonly string[];
}

/**
 * 一次工具调用产生的副作用，交给 `assertWorkflowSideEffect` 审核。
 * `satisfies` 是这次调用能自证满足的前置条件（如带了 `scriptEpisodeId`）。
 */
export type WorkflowSideEffect =
  | { kind: "state_write"; satisfies?: readonly string[] }
  | { kind: "task_enqueue"; taskType: TaskType; satisfies?: readonly string[] }
  | {
      kind: "object_prompt";
      targetStage: Extract<WorkflowStageId, "asset" | "storyboard" | "video">;
      satisfies?: readonly string[];
    };

/**
 * 副作用审核结果。拒绝时带三种 code：
 * `workflow_prerequisite_missing`（缺前置，`missing` 列出未满足项）；
 * `workflow_task_wrong_stage`（任务类型不属于当前阶段，或提示词目标阶段不符）；
 * `workflow_task_unavailable`（阶段允许但能力表禁止 agent 创建）。
 */
export type WorkflowSideEffectPolicy =
  | { ok: true }
  | {
      ok: false;
      error: {
        code:
          | "workflow_prerequisite_missing"
          | "workflow_task_wrong_stage"
          | "workflow_task_unavailable";
        stage: WorkflowStageId;
        missing?: readonly string[];
        taskType?: TaskType;
      };
    };

/**
 * 技能自带的 workflow 归属声明（SKILL.md frontmatter 的 `muvka` 段）。
 * 声明了 `muvka` 就完全按它判；没声明时由描述关键词推断（`inferSkillWorkflowMetadata`）。
 */
export interface SkillWorkflowMetadata {
  /** 单阶段归属；`all` 表示不限阶段。 */
  stage?: WorkflowStageId | "all";
  /** 多阶段归属（与 `role`/`roles` 同构）；提供时优先于单值 `stage`。 */
  stages?: readonly (WorkflowStageId | "all")[];
  roles?: readonly WorkflowRole[];
  role?: WorkflowRole;
  skillKind?: WorkflowSkillKind;
  completion?: WorkflowCompletionContract;
}

/** 技能不能激活的原因码，逐个对应 `assertSkillInvocable` 里的一次拒绝。 */
export type SkillPolicyErrorCode =
  | "skill_disabled"
  | "overview_skill"
  | "model_invocation_disabled"
  | "wrong_stage"
  | "wrong_role"
  | "missing_generator_tool"
  | "missing_executor_tool"
  | "completion_contract_mismatch";

/**
 * 技能能否在当前 route 激活。放行时带生效的 workflow 元数据（声明优先，否则推断）；
 * 拒绝时只带原因码与技能名，不回显策略细节。
 */
export type SkillInvocablePolicy =
  | { ok: true; metadata: SkillWorkflowMetadata }
  | { ok: false; error: { code: SkillPolicyErrorCode; skillName: string } };

/**
 * 界面位置到阶段的兜底映射：没有文本线索、没有目标对象、没有 taskType 时用。
 * `chat` 与 `tasks` 不属于任何创作阶段，因此没有映射，落到 `project`。
 */
const SURFACE_STAGE: Partial<Record<WorkflowSurface, WorkflowStageId>> = {
  novel: "novel",
  script: "script",
  production: "production",
  assets: "asset",
  canvas: "canvas",
};

/**
 * 把本轮输入解析成 workflow 路由。
 *
 * 三条路径按顺序短路：`production_v1`、场景模型、内置阶段表。前两条各自能算出完整 route，
 * 互不混合；只有它们都没命中时才走内置阶段表。
 * 阶段判定：有 `taskType` 时先按任务类型列出候选阶段，再用目标对象、文本线索在候选里收窄；
 * 没有 `taskType` 时按「文本线索 → 目标对象 → surface → `project`」逐级兜底。
 */
export function resolveWorkflowIntent(input: ResolveWorkflowIntentInput): WorkflowRoute {
  const surface = input.surface ?? "chat";

  // 统一生产调度：前置条件对着创作计划/运行判，不再对着小说或分集文档判。
  // legacy 行为完全不变。
  if (input.executionMode === "production_v1") {
    return resolveProductionRunIntent(input, surface);
  }

  // 场景路由：给了场景模型就先按它的 stageGraph 定阶段。
  if (input.scenarioModel) {
    return resolveScenarioWorkflowIntent(input, surface);
  }
  // 内置路由（漫画短剧与 legacy 行为）：定了 taskType 就按任务类型找阶段，
  // 否则按「文本线索 → 目标对象 → surface → project」逐级兜底。
  const explicitTextStage = textStage(input.text);
  const target = targetStage(input.target?.kind);
  const surfaceStage = SURFACE_STAGE[surface];
  const stage = input.taskType
    ? stageForTask(input.taskType, target, explicitTextStage)
    : (explicitTextStage ?? target ?? surfaceStage ?? "project");
  const routeStage = workflowStage(stage);
  const role = roleFor(input.text, input.taskType);
  const missingPrerequisites = missingFor(routeStage.requiredState, stage, input);
  // 四个条件全过才算「agent 能创建」：阶段允许、能力表允许 agent 入口、宿主本轮确实
  // 注册了该任务类型、且没有未满足的前置。它只用于提示旗，不在这里放行任何操作。
  const taskCreatableByAgent = input.taskType
    ? routeStage.allowedTaskTypes.includes(input.taskType) &&
      assertTaskCreatable({ type: input.taskType, entrypoint: "agent_tool" }).ok &&
      (input.capabilities?.taskTypes?.includes(input.taskType) ?? true) &&
      missingPrerequisites.length === 0
    : false;
  const evidence = [
    input.taskType
      ? `task:${input.taskType}`
      : explicitTextStage
        ? `intent:${explicitTextStage}`
        : target
          ? `target:${input.target?.kind}`
          : surfaceStage
            ? `surface:${surface}`
            : "fallback:project",
    ...(input.target?.id ? [`targetId:${input.target.id}`] : []),
    ...(input.capabilities?.textModelAvailable === false ? ["capability:text_model_missing"] : []),
  ];

  return {
    stage,
    surface,
    role,
    allowedTaskTypes: routeStage.allowedTaskTypes,
    missingPrerequisites,
    completionContract: completionFor(role, input.taskType),
    taskCreatableByAgent,
    evidence,
  };
}

/**
 * 场景感知的路由：用场景 `stageGraph` 的节点和 `capabilityBindings` 定当前阶段与可用任务。
 *
 * 没有节点匹配时退回内置阶段表，路由结果与 `resolveWorkflowIntent` 的 legacy 分支同构，
 * 这样场景模型缺漏不至于让整轮没有 route。
 */
function resolveScenarioWorkflowIntent(
  input: ResolveWorkflowIntentInput,
  surface: WorkflowSurface,
): WorkflowRoute {
  const model = input.scenarioModel as ScenarioWorkflowModel;

  // 三条线索各查一遍：文本命中节点标签或输入/输出对象名；taskType 命中能力绑定；目标 kind 命中节点对象。
  const matchedByText = matchScenarioTextStage(input.text, model);
  const matchedByTask = input.taskType
    ? matchScenarioTaskStage(input.taskType, model, input.target?.kind)
    : null;
  const matchedByTarget = matchScenarioTargetStage(input.target?.kind, model);

  // 优先级：taskType > 文本 > 目标对象 > surface 兜底。
  const nodeId = matchedByTask ?? matchedByText ?? matchedByTarget;

  if (nodeId) {
    const stage = scenarioWorkflowStage(model, nodeId);
    const role = roleFor(input.text, input.taskType);
    const missingPrerequisites = missingForScenario(stage.requiredState, input);
    const taskCreatableByAgent = input.taskType
      ? stage.allowedTaskTypes.includes(input.taskType) &&
        assertTaskCreatable({ type: input.taskType, entrypoint: "agent_tool" }).ok &&
        (input.capabilities?.taskTypes?.includes(input.taskType) ?? true) &&
        missingPrerequisites.length === 0
      : false;
    const evidence = [
      input.taskType
        ? `task:${input.taskType}`
        : matchedByText
          ? `scenario_intent:${nodeId}`
          : matchedByTarget
            ? `scenario_target:${input.target?.kind}`
            : `scenario_node:${nodeId}`,
      ...(input.target?.id ? [`targetId:${input.target.id}`] : []),
      ...(input.capabilities?.textModelAvailable === false
        ? ["capability:text_model_missing"]
        : []),
    ];

    return {
      stage: stage.id,
      surface,
      role,
      allowedTaskTypes: stage.allowedTaskTypes,
      missingPrerequisites,
      completionContract: completionFor(role, input.taskType),
      taskCreatableByAgent,
      evidence,
    };
  }

  // 没有任何场景节点命中：退回内置阶段表，保证场景模型不完整时仍有 route 可用。
  const explicitTextStage = textStage(input.text);
  const target = targetStage(input.target?.kind);
  const surfaceStage = SURFACE_STAGE[surface];
  const stage = input.taskType
    ? stageForTask(input.taskType, target, explicitTextStage)
    : (explicitTextStage ?? target ?? surfaceStage ?? "project");
  const routeStage = workflowStage(stage);
  const role = roleFor(input.text, input.taskType);
  const missingPrerequisites = missingFor(routeStage.requiredState, stage, input);
  const taskCreatableByAgent = input.taskType
    ? routeStage.allowedTaskTypes.includes(input.taskType) &&
      assertTaskCreatable({ type: input.taskType, entrypoint: "agent_tool" }).ok &&
      (input.capabilities?.taskTypes?.includes(input.taskType) ?? true) &&
      missingPrerequisites.length === 0
    : false;
  const evidence = [
    input.taskType
      ? `task:${input.taskType}`
      : explicitTextStage
        ? `intent:${explicitTextStage}`
        : target
          ? `target:${input.target?.kind}`
          : surfaceStage
            ? `surface:${surface}`
            : "fallback:project",
    ...(input.target?.id ? [`targetId:${input.target.id}`] : []),
    ...(input.capabilities?.textModelAvailable === false ? ["capability:text_model_missing"] : []),
  ];

  return {
    stage,
    surface,
    role,
    allowedTaskTypes: routeStage.allowedTaskTypes,
    missingPrerequisites,
    completionContract: completionFor(role, input.taskType),
    taskCreatableByAgent,
    evidence,
  };
}

/**
 * 按节点标签或输入/输出对象名把用户文本匹配到场景阶段节点，返回节点 id。
 *
 * 节点按数组顺序扫描，第一个命中的胜出——场景作者的节点顺序因此会决定多命中时的结果。
 * 对象名除了原名还试下划线换空格的读法（`chapter_event` → `chapter event`），
 * 因为用户不会写 snake_case。
 */
function matchScenarioTextStage(text: string, model: ScenarioWorkflowModel): string | null {
  const lowerText = text.toLowerCase();
  for (const node of model.stageGraph.nodes) {
    // 先比节点标签
    if (node.label && lowerText.includes(node.label.toLowerCase())) {
      return node.id;
    }
    // 再比输入/输出对象名
    for (const obj of [...node.inputObjects, ...node.outputObjects]) {
      // 把 snake_case 转成可读词组再比
      const readable = obj.replace(/_/g, " ");
      if (lowerText.includes(readable) || lowerText.includes(obj)) {
        return node.id;
      }
    }
  }
  return null;
}

/**
 * 按任务类型查候选节点；共享任务类型优先匹配目标产出，其次匹配输入，最后取首个绑定。
 * 没有绑定返回 `null`，不因对象类型猜测一个未声明该任务的节点。
 */
function matchScenarioTaskStage(
  taskType: TaskType,
  model: ScenarioWorkflowModel,
  targetKind?: string,
): string | null {
  const candidates = model.capabilityBindings.filter((binding) =>
    binding.taskTypes.includes(taskType),
  );
  if (targetKind) {
    for (const field of ["outputObjects", "inputObjects"] as const) {
      const match = candidates.find((binding) =>
        model.stageGraph.nodes
          .find((node) => node.id === binding.nodeId)
          ?.[field].includes(targetKind),
      );
      if (match) return match.nodeId;
    }
  }
  return candidates[0]?.nodeId ?? null;
}

/**
 * 按目标对象 kind 找产生或消费它的场景节点，返回节点 id；没有 kind 或没命中返回 `null`。
 */
function matchScenarioTargetStage(
  kind: string | undefined,
  model: ScenarioWorkflowModel,
): string | null {
  if (!kind) return null;
  for (const node of model.stageGraph.nodes) {
    if (node.inputObjects.includes(kind) || node.outputObjects.includes(kind)) {
      return node.id;
    }
  }
  return null;
}

/**
 * 算场景阶段的缺失前置：`availableState` 里没有的 `requiredState` 键都算缺。
 * 宿主没提供 `availableState` 时跳过状态校验（不猜）；文本模型缺失且本轮是文本类意图时
 * 额外记一条 `text_model`。
 */
function missingForScenario(
  requiredState: readonly string[],
  input: ResolveWorkflowIntentInput,
): readonly string[] {
  const missing = new Set<string>();
  if (input.availableState) {
    const available = new Set(input.availableState);
    for (const key of requiredState) {
      if (!available.has(key)) missing.add(key);
    }
  }
  if (input.capabilities?.textModelAvailable === false && roleNeedsTextModel(input.text)) {
    missing.add("text_model");
  }
  return [...missing];
}

/**
 * `production_v1` 的意图解析（契约见 `contracts.md` 的 RUN 部分）：权威输入是生产运行与
 * 它的创作计划。文档存在性的前置（小说章节、剧本分集）不再卡原始路径——必须存在的是运行
 * 目标本身。进度仍只走具名 run 命令推进，agent 无法靠回复把运行往前推。
 *
 * 与 legacy 的唯一差别在 `missingPrerequisites`：`scriptEpisodeId` 换成 `runId`（要求
 * `target.id` 存在），且不再逐个校验 `requiredState` 里的 `scriptEpisodeId`。
 */
function resolveProductionRunIntent(
  input: ResolveWorkflowIntentInput,
  surface: WorkflowSurface,
): WorkflowRoute {
  const explicitTextStage = textStage(input.text);
  const target = targetStage(input.target?.kind);
  const surfaceStage = SURFACE_STAGE[surface];
  const stage = input.taskType
    ? stageForTask(input.taskType, target, explicitTextStage)
    : (explicitTextStage ?? target ?? surfaceStage ?? "project");
  const routeStage = workflowStage(stage);
  const role = roleFor(input.text, input.taskType);

  const missing = new Set<string>();
  // 运行范围的工作要的是 run 目标，不是分集文档。
  if (routeStage.requiredState.includes("scriptEpisodeId") && !input.target?.id) {
    missing.add("runId");
  }
  if (input.availableState) {
    const available = new Set(input.availableState);
    for (const key of routeStage.requiredState) {
      if (key === "scriptEpisodeId") continue;
      if (!available.has(key)) missing.add(key);
    }
  }
  if (input.capabilities?.textModelAvailable === false && roleNeedsTextModel(input.text)) {
    missing.add("text_model");
  }
  const missingPrerequisites = [...missing];

  const taskCreatableByAgent = input.taskType
    ? routeStage.allowedTaskTypes.includes(input.taskType) &&
      assertTaskCreatable({ type: input.taskType, entrypoint: "agent_tool" }).ok &&
      (input.capabilities?.taskTypes?.includes(input.taskType) ?? true) &&
      missingPrerequisites.length === 0
    : false;

  const evidence = [
    "executionMode:production_v1",
    input.taskType
      ? `task:${input.taskType}`
      : explicitTextStage
        ? `intent:${explicitTextStage}`
        : target
          ? `target:${input.target?.kind}`
          : surfaceStage
            ? `surface:${surface}`
            : "fallback:project",
    ...(input.target?.id ? [`targetId:${input.target.id}`] : []),
    ...(input.capabilities?.textModelAvailable === false ? ["capability:text_model_missing"] : []),
  ];

  return {
    stage,
    surface,
    role,
    allowedTaskTypes: routeStage.allowedTaskTypes,
    missingPrerequisites,
    completionContract: completionFor(role, input.taskType),
    taskCreatableByAgent,
    evidence,
  };
}

/**
 * 审核一次工具副作用是否放行。这是「谁能做什么」的硬判据，四步顺序固定：
 *
 * 1. 前置条件：`route.missingPrerequisites` 里没有哪项被本次调用的 `satisfies` 覆盖，
 *    就回 `workflow_prerequisite_missing` 并把剩余项列给模型，让它先补前置或问用户。
 * 2. `state_write` 只受前置条件约束——写哪些 kind 由工具的 `StateKind` 与宿主校验管。
 * 3. `object_prompt` 要求 `route.stage` 等于提示词目标阶段，或处于 `canvas`（画布上可以
 *    给任意对象重生成提示词）；场景节点必须声明 `prompt_generation` 能力。
 *    错误里的 `taskType` 固定写 `prompt_generation`，因为提示词生成就是这个任务类型。
 * 4. 任务入队：阶段允许 → 能力表允许 agent 入口，缺任一条分别回
 *    `workflow_task_wrong_stage` / `workflow_task_unavailable`。
 */
export function assertWorkflowSideEffect(
  route: WorkflowRoute,
  effect: WorkflowSideEffect,
): WorkflowSideEffectPolicy {
  const satisfied = new Set(effect.satisfies ?? []);
  const unresolved = route.missingPrerequisites.filter((item) => !satisfied.has(item));
  if (unresolved.length > 0) {
    return {
      ok: false,
      error: {
        code: "workflow_prerequisite_missing",
        stage: route.stage,
        missing: unresolved,
        ...(effect.kind === "task_enqueue" ? { taskType: effect.taskType } : {}),
      },
    };
  }
  if (effect.kind === "state_write") return { ok: true };
  if (effect.kind === "object_prompt") {
    if (
      route.stage === effect.targetStage ||
      route.stage === "canvas" ||
      (route.stage.startsWith("scn:") && route.allowedTaskTypes.includes("prompt_generation"))
    )
      return { ok: true };
    return {
      ok: false,
      error: {
        code: "workflow_task_wrong_stage",
        stage: route.stage,
        taskType: "prompt_generation",
      },
    };
  }
  if (!route.allowedTaskTypes.includes(effect.taskType)) {
    return {
      ok: false,
      error: {
        code: "workflow_task_wrong_stage",
        stage: route.stage,
        taskType: effect.taskType,
      },
    };
  }
  if (!assertTaskCreatable({ type: effect.taskType, entrypoint: "agent_tool" }).ok) {
    return {
      ok: false,
      error: {
        code: "workflow_task_unavailable",
        stage: route.stage,
        taskType: effect.taskType,
      },
    };
  }
  return { ok: true };
}

/** 本阶段里真正能由 agent 创建的任务类型（阶段允许 ∩ 能力表允许 agent 入口）。 */
export function visibleTasksForRoute(route: WorkflowRoute): readonly TaskType[] {
  return route.allowedTaskTypes.filter(
    (type) => assertTaskCreatable({ type, entrypoint: "agent_tool" }).ok,
  );
}

/**
 * 本阶段对模型可见的技能（名字 + 描述）。只做可见性筛选，不做完整准入：可见不等于能激活，
 * 真正的激活还要过 `assertSkillInvocable`（工具契约与完成契约）。
 */
export function visibleSkillsForRoute<T extends Skill>(
  route: WorkflowRoute,
  skills: readonly T[],
): { name: string; description: string }[] {
  return skills
    .filter((skill) => skillVisibleForRoute(route, skill))
    .map((skill) => ({ name: skill.name, description: skill.description }));
}

/**
 * 判断一个技能能否在当前 route 激活，是模型调用 `invoke_skill` 时的准入判据。
 *
 * 检查顺序（先便宜的、再需要计算的）：
 *   1. 技能未启用 / 禁止模型调用 / 是概览技能 → 直接拒；
 *   2. 技能没声明 `muvka` 元数据 → 直接放行，元数据按描述推断；这条捷径跳过后面的
 *      阶段、角色、工具契约与完成契约检查，只靠推断结果做展示；
 *   3. 阶段不匹配（`stageAllowed`）→ `wrong_stage`；角色不匹配 → `wrong_role`；
 *   4. `generator` 类技能必须有 `create_generation_task` 或 `generate_object_prompt`，
 *      `executor` 类必须有 `write_project_state` 或 `write_storyboard_rows`——角色声称要做的事
 *      得真的有工具能做；
 *   5. 技能声明的完成契约与 route 的完成契约不兼容 → `completion_contract_mismatch`。
 *
 * 放行时返回生效的元数据，调用方据此取 completion 等字段。
 */
export function assertSkillInvocable(route: WorkflowRoute, skill: Skill): SkillInvocablePolicy {
  if (!skill.enabled) return skillError(skill, "skill_disabled");
  if (skill.disableModelInvocation) return skillError(skill, "model_invocation_disabled");
  if ((skill as { isOverview?: boolean }).isOverview) return skillError(skill, "overview_skill");

  const metadata = explicitSkillWorkflowMetadata(skill);
  if (!metadata) return { ok: true, metadata: inferSkillWorkflowMetadata(skill) };
  if (!stageAllowed(metadata, route.stage, route.surface)) {
    return skillError(skill, "wrong_stage");
  }
  const roles = metadata.roles ?? (metadata.role ? [metadata.role] : undefined);
  if (roles?.length && !roles.includes(route.role)) return skillError(skill, "wrong_role");

  if (
    metadata.skillKind === "generator" &&
    !skillAllowsAnyTool(skill, ["create_generation_task", "generate_object_prompt"])
  ) {
    return skillError(skill, "missing_generator_tool");
  }
  if (
    metadata.skillKind === "executor" &&
    !skillAllowsAnyTool(skill, ["write_project_state", "write_storyboard_rows"])
  ) {
    return skillError(skill, "missing_executor_tool");
  }
  if (metadata.completion && !completionCompatible(route.completionContract, metadata.completion)) {
    return skillError(skill, "completion_contract_mismatch");
  }

  return { ok: true, metadata };
}

/**
 * 把 route 渲染成每轮注入的说明文本。字段名保持英文（`stage:`、`role:`…），模型按这些
 * 键名理解结构；技能与任务清单为空时写 `(none)`，避免模型从上下文里猜。
 *
 * 有缺失前置时额外附一句「不要猜目标 id，先让用户选」——目标 id 猜错会写到别的集上。
 */
export function renderWorkflowRouteInstructions(
  route: WorkflowRoute,
  skills: readonly { name: string; description: string }[],
): string {
  const visibleTasks = visibleTasksForRoute(route);
  const lines = [
    "[Workflow route]",
    "This route scopes the current discussion and skills. Calls for concrete existing objects are routed by their target and task type through the same scenario. Do not treat the current page as an object operation restriction.",
    "For prompt revisions, save requested object source changes, call generate_object_prompt, and read its task result before submitting media. Server-managed prompts must be delegated to that service.",
    `stage: ${route.stage}`,
    `surface: ${route.surface}`,
    `role: ${route.role}`,
    `completion: ${route.completionContract}`,
    `evidence: ${route.evidence.join(", ")}`,
    `agentCreatableTasks: ${visibleTasks.length ? visibleTasks.join(", ") : "(none)"}`,
    `visibleSkills: ${skills.length ? skills.map((skill) => skill.name).join(", ") : "(none)"}`,
  ];
  if (route.missingPrerequisites.length > 0) {
    lines.push(`missingPrerequisites: ${route.missingPrerequisites.join(", ")}`);
    lines.push(
      "Do not guess missing target ids. Ask the user to choose the target before writing state or creating tasks.",
    );
  }
  return lines.join("\n");
}

/**
 * 按任务类型反查它所属的阶段：在内置阶段表里筛出允许该类型的阶段，按表里的顺序取。
 *
 * 同一任务类型可能被多个阶段允许（如 `prompt_generation` 在 asset/storyboard/canvas/video
 * 都有），因此优先用目标对象和文本线索收窄；都收窄不了就取阶段表里第一个匹配的，
 * 一个都没有时落到 `review`（该阶段不允许创建任何任务，等于判「不要建」）。
 */
function stageForTask(
  type: TaskType,
  target: WorkflowStageId | null,
  intent: WorkflowStageId | null,
): WorkflowStageId {
  const candidates: WorkflowStageId[] = (
    [
      "project",
      "novel",
      "script",
      "production",
      "asset",
      "storyboard",
      "canvas",
      "video",
      "audio",
      "delivery",
    ] as const
  ).filter((stage) => workflowStage(stage).allowedTaskTypes.includes(type));
  if (target && candidates.includes(target)) return target;
  if (intent && candidates.includes(intent)) return intent;
  return candidates[0] ?? "review";
}

/**
 * 目标对象 kind 到阶段的映射。只覆盖有明确阶段归属的对象；`script_episode` 归到
 * `production`（分集是制作阶段的输入），其余 kind 返回 `null`，交给文本线索或 surface 兜底。
 */
function targetStage(kind: string | undefined): WorkflowStageId | null {
  if (!kind) return null;
  if (kind === "asset" || kind === "derived_asset" || kind === "image_flow") return "asset";
  if (kind === "storyboard") return "storyboard";
  if (kind === "video_track") return "video";
  if (kind === "audio_binding") return "audio";
  if (kind === "script_episode") return "production";
  return null;
}

/**
 * 按中文/英文关键词猜阶段，返回第一个命中；都没有返回 `null`。
 *
 * 顺序即优先级：「导出|交付|成片」排在「视频」之前，所以「导出成片」判交付阶段而不是
 * 视频阶段。调整顺序会改变多关键词句子的路由结果。
 */
function textStage(text: string): WorkflowStageId | null {
  if (/导出|交付|成片/.test(text)) return "delivery";
  if (/配音|声音|音色|tts/i.test(text)) return "audio";
  if (/视频|轨道|成片/.test(text)) return "video";
  if (/分镜|镜头|storyboard/i.test(text)) return "storyboard";
  if (/资产|角色|道具|场景|图片/.test(text)) return "asset";
  if (/剧本|改编|故事骨架|分集/.test(text)) return "script";
  if (/章节|原著|小说/.test(text)) return "novel";
  if (/项目|创意|立项/.test(text)) return "project";
  return null;
}

/**
 * 判本轮角色：审校类词优先，命中即 `supervisor`（即使同时给了 taskType）；否则有 taskType
 * 或生成类动词算 `executor`；余下都是 `planner`。
 */
function roleFor(text: string, taskType: TaskType | null | undefined): WorkflowRole {
  if (/审校|检查|质检|返修/.test(text)) return "supervisor";
  if (taskType || /生成|创建|写入|提交|绑定/.test(text)) return "executor";
  return "planner";
}

/**
 * 由角色和 taskType 推本轮的完成契约。taskType 优先于角色：带着任务类型的轮次以
 * 「入队任务」收尾，即使角色是 executor；supervisor 一律以审校报告收尾。
 */
function completionFor(
  role: WorkflowRole,
  taskType: TaskType | null | undefined,
): WorkflowCompletionContract {
  if (role === "supervisor") return "review_report";
  if (taskType) return "task_enqueue";
  if (role === "executor") return "state_write";
  return "answer";
}

/**
 * 算内置阶段的缺失前置，三个来源合并去重：
 *
 * 1. production/storyboard 阶段必须有目标 id（分集），否则记 `scriptEpisodeId`；
 * 2. video/audio 阶段既没有目标 id 也没有 taskType 时，记 `video_track`/`audio_binding`
 *    ——带了 taskType 说明模型已明确要建什么，不再要求先有目标；
 * 3. `availableState` 里没有的 `requiredState` 键（`scriptEpisodeId` 跳过，已由第 1 条判过）。
 *    宿主没提供 `availableState` 时跳过这项，不凭空判缺。
 *
 * 另外，缺文本模型且本轮是文本类意图时记 `text_model`（见 `roleNeedsTextModel`）。
 */
function missingFor(
  requiredState: readonly string[],
  stage: WorkflowStageId,
  input: ResolveWorkflowIntentInput,
): readonly string[] {
  const missing = new Set<string>();
  if ((stage === "production" || stage === "storyboard") && !input.target?.id) {
    missing.add("scriptEpisodeId");
  }
  if ((stage === "video" || stage === "audio") && !input.target?.id && !input.taskType) {
    missing.add(stage === "video" ? "video_track" : "audio_binding");
  }
  if (input.availableState) {
    const available = new Set(input.availableState);
    for (const key of requiredState) {
      if (key === "scriptEpisodeId") continue;
      if (!available.has(key)) missing.add(key);
    }
  }
  if (input.capabilities?.textModelAvailable === false && roleNeedsTextModel(input.text)) {
    missing.add("text_model");
  }
  return [...missing];
}

/**
 * 这种意图没有文本模型就没法做：生成、写、规划、审校、检查、改编、提取。
 * 纯查看/检索类请求不算，缺模型时仍可放行。
 */
function roleNeedsTextModel(text: string): boolean {
  return /生成|写|规划|审校|检查|改编|提取/.test(text);
}

/**
 * 判断技能的阶段声明是否覆盖当前阶段。没声明阶段（或空数组）视为不限制，`all` 也放行。
 *
 * 场景节点阶段的 id 是 `scn:*`，而共享技能仍声明内置阶段名，因此额外放行一条：
 * 场景节点阶段 + 技能第一个声明阶段等于当前 surface 对应的内置阶段，即认为匹配。
 * 这是场景与内置阶段表之间的桥，改动前先确认场景技能的声明方式。
 */
function stageAllowed(
  metadata: SkillWorkflowMetadata,
  stage: WorkflowStageId,
  surface?: WorkflowSurface,
): boolean {
  const stages = metadata.stages ?? (metadata.stage ? [metadata.stage] : undefined);
  if (!stages?.length) return true;
  if (stages.includes("all") || stages.includes(stage)) return true;
  // 场景节点的 id 是 `scn:*`，共享技能仍声明稳定的内置阶段名；按 surface 对应的内置阶段兜底匹配。
  return stage.startsWith("scn:") && surface !== undefined && SURFACE_STAGE[surface] === stages[0];
}

/**
 * 取技能显式声明的 workflow 元数据：先看顶层 `muvka`，再退回
 * `metadata.muvka`（SKILL.md 的 frontmatter 解析结果）。都没有返回 `undefined`，
 * 由调用方决定推断还是拒绝。
 */
function explicitSkillWorkflowMetadata(skill: Skill): SkillWorkflowMetadata | undefined {
  const direct = (skill as { muvka?: SkillWorkflowMetadata }).muvka;
  if (direct) return direct;
  return (skill.metadata?.muvka ?? undefined) as SkillWorkflowMetadata | undefined;
}

/**
 * 技能是否出现在本轮提示里：启用的、允许模型调用的、非概览技能，且阶段与角色都匹配。
 * 比 `assertSkillInvocable` 宽松——不看工具契约和完成契约，所以「清单里可见」不等于
 * 「调用一定通过」。
 */
function skillVisibleForRoute(route: WorkflowRoute, skill: Skill): boolean {
  if (
    !skill.enabled ||
    skill.disableModelInvocation ||
    (skill as { isOverview?: boolean }).isOverview
  ) {
    return false;
  }
  const metadata = explicitSkillWorkflowMetadata(skill) ?? inferSkillWorkflowMetadata(skill);
  if (!stageAllowed(metadata, route.stage, route.surface)) return false;
  const roles = metadata.roles ?? (metadata.role ? [metadata.role] : undefined);
  if (roles?.length && !roles.includes(route.role)) return false;
  return true;
}

/**
 * 没声明 `muvka` 的技能按名字和描述里的关键词推断工作流归属。
 *
 * 分支顺序即优先级，先命中先返回：supervision/review → storyboard → asset/style →
 * script/adaptation/skeleton → novel/chapter → 兜底 `all` + planner/executor/supervisor。
 * `skillKind` 还看技能声明了哪些工具（能建生成任务的是 generator，能写状态的是 executor），
 * 因此同一个关键词分支下不同技能可能落到不同 kind。
 *
 * 推断只是兜底：技能显式声明 `muvka` 时完全不看这里。
 */
function inferSkillWorkflowMetadata(skill: Skill): SkillWorkflowMetadata {
  const text = `${skill.name} ${skill.description}`.toLowerCase();
  if (text.includes("supervision") || text.includes("review")) {
    return {
      stage: text.includes("script") ? "script" : "production",
      role: "supervisor",
      skillKind: "supervisor",
      completion: "review_report",
    };
  }
  if (text.includes("storyboard")) {
    return {
      stage: "storyboard",
      roles: ["planner", "executor", "supervisor"],
      skillKind: skillAllowsAnyTool(skill, ["create_generation_task"]) ? "generator" : "executor",
    };
  }
  if (text.includes("asset") || text.includes("style")) {
    return {
      stage: text.includes("style") ? "all" : "asset",
      roles: ["planner", "executor", "supervisor"],
      skillKind: text.includes("style") ? "constraint" : "generator",
    };
  }
  if (text.includes("script") || text.includes("adaptation") || text.includes("skeleton")) {
    return {
      stage: "script",
      roles: ["planner", "executor", "supervisor"],
      skillKind: skillAllowsAnyTool(skill, ["write_project_state"]) ? "executor" : "planner",
    };
  }
  if (text.includes("novel") || text.includes("chapter")) {
    return {
      stage: "novel",
      roles: ["planner", "executor"],
      skillKind: skillAllowsAnyTool(skill, ["write_project_state"]) ? "executor" : "planner",
    };
  }
  return { stage: "all", roles: ["planner", "executor", "supervisor"], skillKind: "constraint" };
}

/**
 * 技能的白名单里是否至少包含给定工具之一。用来判断 `skillKind` 与工具能力是否自洽：
 * 白名单为空、或只允许了 `invoke_skill` 之类，都算没有对应能力。
 */
function skillAllowsAnyTool(skill: Skill, tools: readonly string[]): boolean {
  if (!skill.allowedTools?.length) return false;
  return tools.some((tool) => skill.allowedTools?.includes(tool));
}

/**
 * 完成契约是否兼容：完全相同即兼容；另外两种单向放宽——route 要 `state_write` 时接受
 * 技能声称 `answer`（技能写完状态只回一段说明），route 要 `review_report` 时也接受
 * `answer`（审校结论就是一段文本）。反向不成立：route 只要求回答时，技能不能宣称自己
 * 一定要写状态或建任务。
 */
function completionCompatible(
  routeCompletion: WorkflowCompletionContract,
  skillCompletion: WorkflowCompletionContract,
): boolean {
  if (routeCompletion === skillCompletion) return true;
  if (routeCompletion === "state_write" && skillCompletion === "answer") return true;
  if (routeCompletion === "review_report" && skillCompletion === "answer") return true;
  return false;
}

/** 统一构造技能的拒绝结果：只带原因码和技能名。 */
function skillError(skill: Skill, code: SkillPolicyErrorCode): SkillInvocablePolicy {
  return { ok: false, error: { code, skillName: skill.name } };
}
