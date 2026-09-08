import {
  type ScenarioWorkflowModel,
  type TaskType,
  type WorkflowRole,
  type WorkflowStageId,
  assertTaskCreatable,
  scenarioWorkflowStage,
  workflowStage,
} from "@markartland/shared";
import type { Skill } from "./skills.js";

export type WorkflowSurface =
  | "chat"
  | "novel"
  | "script"
  | "production"
  | "assets"
  | "canvas"
  | "tasks";

export type WorkflowCompletionContract =
  | "answer"
  | "state_write"
  | "task_enqueue"
  | "review_report";

export type WorkflowSkillKind =
  | "router"
  | "constraint"
  | "planner"
  | "executor"
  | "generator"
  | "supervisor";

export interface ResolveWorkflowIntentInput {
  text: string;
  surface?: WorkflowSurface;
  target?: { kind: string; id?: string } | null;
  taskType?: TaskType | null;
  /** Stable state keys known to exist for this turn. Omit when the host has no summary. */
  availableState?: readonly string[];
  /** Runtime capabilities resolved by the host for this turn. */
  capabilities?: {
    textModelAvailable?: boolean;
    taskTypes?: readonly TaskType[];
  };
  /**
   * Scenario workflow model for scenario-aware routing.
   * When provided, the resolver uses the scenario's stageGraph and
   * capabilityBindings to determine stages and allowed tasks.
   * When null/undefined, falls back to builtin comic-drama routing.
   */
  scenarioModel?: ScenarioWorkflowModel | null;
  /**
   * Execution dispatch: "production_v1" resolves prerequisites against the
   * unified creative plan/run (no novel/episode-document hard prerequisites);
   * "legacy" (default) keeps every existing guard unchanged.
   */
  executionMode?: "legacy" | "production_v1";
}

export interface WorkflowRoute {
  stage: WorkflowStageId;
  surface: WorkflowSurface;
  role: WorkflowRole;
  allowedTaskTypes: readonly TaskType[];
  missingPrerequisites: readonly string[];
  completionContract: WorkflowCompletionContract;
  taskCreatableByAgent: boolean;
  evidence: readonly string[];
}

export type WorkflowSideEffect =
  | { kind: "state_write"; satisfies?: readonly string[] }
  | { kind: "task_enqueue"; taskType: TaskType; satisfies?: readonly string[] }
  | {
      kind: "object_prompt";
      targetStage: Extract<WorkflowStageId, "asset" | "storyboard" | "video">;
      satisfies?: readonly string[];
    };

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

export interface SkillWorkflowMetadata {
  stage?: WorkflowStageId | "all";
  /** 多阶段归属（与 role/roles 同构）；提供时优先于单值 stage。 */
  stages?: readonly (WorkflowStageId | "all")[];
  roles?: readonly WorkflowRole[];
  role?: WorkflowRole;
  skillKind?: WorkflowSkillKind;
  completion?: WorkflowCompletionContract;
}

export type SkillPolicyErrorCode =
  | "skill_disabled"
  | "overview_skill"
  | "model_invocation_disabled"
  | "wrong_stage"
  | "wrong_role"
  | "missing_generator_tool"
  | "missing_executor_tool"
  | "completion_contract_mismatch";

export type SkillInvocablePolicy =
  | { ok: true; metadata: SkillWorkflowMetadata }
  | { ok: false; error: { code: SkillPolicyErrorCode; skillName: string } };

const SURFACE_STAGE: Partial<Record<WorkflowSurface, WorkflowStageId>> = {
  novel: "novel",
  script: "script",
  production: "production",
  assets: "asset",
  canvas: "canvas",
};

export function resolveWorkflowIntent(input: ResolveWorkflowIntentInput): WorkflowRoute {
  const surface = input.surface ?? "chat";

  // Unified production dispatch: prerequisites resolve against the plan/run,
  // never against novel or episode documents. Legacy behavior stays intact.
  if (input.executionMode === "production_v1") {
    return resolveProductionRunIntent(input, surface);
  }

  // Scenario-aware routing: when a scenario model is provided, try to resolve
  // the stage from the scenario's stageGraph first.
  if (input.scenarioModel) {
    return resolveScenarioWorkflowIntent(input, surface);
  }

  // Builtin routing (comic_drama and legacy behavior)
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
 * Scenario-aware workflow intent resolution.
 * Uses the scenario's stageGraph nodes and capabilityBindings to determine
 * the current stage and allowed tasks.
 */
function resolveScenarioWorkflowIntent(
  input: ResolveWorkflowIntentInput,
  surface: WorkflowSurface,
): WorkflowRoute {
  const model = input.scenarioModel as ScenarioWorkflowModel;

  // Try to match text to a scenario stage node
  const matchedByText = matchScenarioTextStage(input.text, model);
  // Try to match task type to a scenario node via capabilityBindings
  const matchedByTask = input.taskType ? matchScenarioTaskStage(input.taskType, model) : null;
  // Try to match target kind to a scenario object
  const matchedByTarget = matchScenarioTargetStage(input.target?.kind, model);

  // Priority: taskType match > text match > target match > surface fallback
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

  // Fallback: no scenario node matched, use builtin routing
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
 * Match user text to a scenario stageGraph node by label or input/output objects.
 */
function matchScenarioTextStage(text: string, model: ScenarioWorkflowModel): string | null {
  const lowerText = text.toLowerCase();
  for (const node of model.stageGraph.nodes) {
    // Match by node label
    if (node.label && lowerText.includes(node.label.toLowerCase())) {
      return node.id;
    }
    // Match by input/output object names
    for (const obj of [...node.inputObjects, ...node.outputObjects]) {
      // Convert snake_case to readable words for matching
      const readable = obj.replace(/_/g, " ");
      if (lowerText.includes(readable) || lowerText.includes(obj)) {
        return node.id;
      }
    }
  }
  return null;
}

/**
 * Find the scenario node that handles a given task type via capabilityBindings.
 */
function matchScenarioTaskStage(taskType: TaskType, model: ScenarioWorkflowModel): string | null {
  for (const binding of model.capabilityBindings) {
    if (binding.taskTypes.includes(taskType)) {
      return binding.nodeId;
    }
  }
  return null;
}

/**
 * Match a target kind to a scenario node that produces or consumes that object.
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
 * Compute missing prerequisites for a scenario-derived stage.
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
 * production_v1 intent resolution (contracts.md RUN): the authoritative inputs
 * are the run and its creative plan. Document-existence prerequisites
 * (novel chapters, script episodes) never block the original path — what must
 * exist is the run target. Progress still flows through named run commands;
 * the agent can never push a run forward by replying.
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
  // Run-scoped work needs a run target, not an episode document.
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
    if (route.stage === effect.targetStage || route.stage === "canvas") return { ok: true };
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

export function visibleTasksForRoute(route: WorkflowRoute): readonly TaskType[] {
  return route.allowedTaskTypes.filter(
    (type) => assertTaskCreatable({ type, entrypoint: "agent_tool" }).ok,
  );
}

export function visibleSkillsForRoute<T extends Skill>(
  route: WorkflowRoute,
  skills: readonly T[],
): { name: string; description: string }[] {
  return skills
    .filter((skill) => skillVisibleForRoute(route, skill))
    .map((skill) => ({ name: skill.name, description: skill.description }));
}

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

export function renderWorkflowRouteInstructions(
  route: WorkflowRoute,
  skills: readonly { name: string; description: string }[],
): string {
  const visibleTasks = visibleTasksForRoute(route);
  const lines = [
    "[Workflow route]",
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

function targetStage(kind: string | undefined): WorkflowStageId | null {
  if (!kind) return null;
  if (kind === "asset" || kind === "derived_asset" || kind === "image_flow") return "asset";
  if (kind === "storyboard") return "storyboard";
  if (kind === "video_track") return "video";
  if (kind === "audio_binding") return "audio";
  if (kind === "script_episode") return "production";
  return null;
}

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

function roleFor(text: string, taskType: TaskType | null | undefined): WorkflowRole {
  if (/审校|检查|质检|返修/.test(text)) return "supervisor";
  if (taskType || /生成|创建|写入|提交|绑定/.test(text)) return "executor";
  return "planner";
}

function completionFor(
  role: WorkflowRole,
  taskType: TaskType | null | undefined,
): WorkflowCompletionContract {
  if (role === "supervisor") return "review_report";
  if (taskType) return "task_enqueue";
  if (role === "executor") return "state_write";
  return "answer";
}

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

function roleNeedsTextModel(text: string): boolean {
  return /生成|写|规划|审校|检查|改编|提取/.test(text);
}

function stageAllowed(
  metadata: SkillWorkflowMetadata,
  stage: WorkflowStageId,
  surface?: WorkflowSurface,
): boolean {
  const stages = metadata.stages ?? (metadata.stage ? [metadata.stage] : undefined);
  if (!stages?.length) return true;
  if (stages.includes("all") || stages.includes(stage)) return true;
  // Scenario nodes keep their own IDs while shared skills still declare the stable legacy surface.
  return stage.startsWith("scn:") && surface !== undefined && SURFACE_STAGE[surface] === stages[0];
}

function explicitSkillWorkflowMetadata(skill: Skill): SkillWorkflowMetadata | undefined {
  const direct = (skill as { markartland?: SkillWorkflowMetadata }).markartland;
  if (direct) return direct;
  return (skill.metadata?.markartland ?? undefined) as SkillWorkflowMetadata | undefined;
}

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

function skillAllowsAnyTool(skill: Skill, tools: readonly string[]): boolean {
  if (!skill.allowedTools?.length) return false;
  return tools.some((tool) => skill.allowedTools?.includes(tool));
}

function completionCompatible(
  routeCompletion: WorkflowCompletionContract,
  skillCompletion: WorkflowCompletionContract,
): boolean {
  if (routeCompletion === skillCompletion) return true;
  if (routeCompletion === "state_write" && skillCompletion === "answer") return true;
  if (routeCompletion === "review_report" && skillCompletion === "answer") return true;
  return false;
}

function skillError(skill: Skill, code: SkillPolicyErrorCode): SkillInvocablePolicy {
  return { ok: false, error: { code, skillName: skill.name } };
}
