/**
 * 场景模块 J-01：漫画短剧（`comic_drama`）的专业语义校验与生产需求声明。
 *
 * 原创（`idea`）计划直接进入故事/角色/场景结构，没有原著前置；改编计划保留 `sourceRef`，
 * 且不得编造原著没有的引文。创作设定是状态为 `creative_setting` 的事实（见
 * `packages/shared/src/creativePlan.ts`），与有出处的客观事实明确区分。
 *
 * 声明的三个阶段步骤（`ScenarioProductionModule` 的三个纯计算入口，契约见
 * `docs/backlogs/2026-09-06-unified-creation/contracts.md` §ScenarioProductionModule）：
 *   - `validate`：来源 → 故事结构 → 改编完整性，逐条短路，返回第一条失败；
 *   - `planRequirements`：把每个分组翻译成生产建议（identity 分组缺图像能力时给替代路径、reference 无锚点提示确认）；
 *   - `qualityRequirements`：输出四条质量需求（形象一致、台词逐字、说话人对齐、跨镜头连续性）。
 *
 * 边界：只做纯计算；不起任务、不碰存储、不发网络请求。与 `comicSeriesModule` 组合后由
 * `productionScenarioRegistry` 注册到 `comic_drama` 场景。
 * 数据通道：生产投影器 / worker → 注册表 → 本模块 → `PlanValidation` 或需求列表。
 * 来源：J-01，`docs/backlogs/2026-09-06-unified-creation/J-backlog.md`。
 */
import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionRequirements,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";

/** 把一条或多条错误包成 `PlanValidation`；没有错误即通过，`warnings` 恒为空。 */
function validationErrors(...errors: PlanValidationIssue[]): PlanValidation {
  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 校验来源：原创计划不需要、也不得隐含任何原著对象；改编计划引用的原著必须在本项目内。
 * 原著缺失返回 `reference_unavailable`（引用不可用，重试无益）。
 */
function validateSources(plan: CreativePlan, sources: SourceCatalog): PlanValidation {
  const source = plan.brief.source;
  if (source.kind === "idea") {
    // 原创：不需要原著对象，也不得隐含一个
    return validationErrors();
  }
  if (!sources.novelIds.includes(source.novelId)) {
    return validationErrors({
      code: "reference_unavailable",
      message: `adaptation source novel ${source.novelId} is not present in the project`,
      field: "brief.source.novelId",
    });
  }
  return validationErrors();
}

/**
 * 校验故事结构：场景数组非空、每场有摘要、台词文本非空且台词 id 全场唯一。
 * 计划场景不是 `comic_drama` 时直接按 `invalid_input` 失败——不静默放过错场景的计划。
 */
function validateStory(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  if (plan.scenario !== "comic_drama") {
    return validationErrors({ code: "invalid_input", message: "non comic_drama plan" });
  }
  if (plan.story.scenes.length === 0) {
    errors.push({
      code: "invalid_input",
      message: "comic drama needs at least one scene",
      field: "story.scenes",
    });
  }
  const lineIds = new Set<string>();
  for (const scene of plan.story.scenes) {
    if (scene.summary.trim().length === 0) {
      errors.push({
        code: "invalid_input",
        message: `scene ${scene.id} has no summary`,
        field: "story.scenes",
      });
    }
    for (const line of scene.lines) {
      if (lineIds.has(line.id)) {
        errors.push({
          code: "invalid_input",
          message: `duplicate line id ${line.id}`,
          field: "story.scenes",
        });
      }
      lineIds.add(line.id);
      if (line.text.trim().length === 0) {
        errors.push({
          code: "invalid_input",
          message: `line ${line.id} is empty`,
          field: "story.scenes",
        });
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 改编完整性：非原创计划里，状态为 `verified` 的事实必须带出处——改编只能引用原著已有的内容，
 * 不能凭空造出「原文」。原创计划不做这项检查（创作设定本身就是它的来源）。
 */
function validateDialogueSources(plan: CreativePlan): PlanValidation {
  // 改编完整性：小说来源的计划只能引用计划自身已有的结构化台词，绝不编造「原文」引文；
  // 带小说引用的事实必须有出处。
  const errors: PlanValidationIssue[] = [];
  if (plan.brief.source.kind !== "idea") {
    for (const fact of plan.facts) {
      if (fact.status === "verified" && !fact.source.trim()) {
        errors.push({
          code: "invalid_input",
          message: `verified fact ${fact.id} cites no source; adaptations cannot invent provenance`,
          field: "facts",
        });
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 漫画短剧（`comic_drama`）的基础模块。`validate` 按「来源 → 故事 → 改编完整性」短路，
 * 前一阶段失败就不再检查后面的；三个入口对非 `comic_drama` 计划一律按 `invalid_input` 拒绝。
 */
export const comicDramaModule: ScenarioProductionModule = {
  scenario: "comic_drama",
  validate(plan, sources) {
    // 顺序即优先级：来源不可用时继续检查故事结构没有意义
    for (const step of [
      validateSources(plan, sources),
      validateStory(plan),
      validateDialogueSources(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }
    const groups = plan.groups.map((group) => {
      // 只保留计划里真实存在的锚点 id，引用不到的 id 不进入需求
      const anchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );
      const identityAnchors = plan.anchors.filter(
        (anchor) => anchor.kind === "identity" && group.anchorIds.includes(anchor.id),
      );
      const needsIdentity = identityAnchors.length > 0 && group.mode !== "text";
      const notes: string[] = [];
      if (needsIdentity && !capabilities.imageModelAvailable && !group.sourceMedia) {
        notes.push("identity-carrying group needs image preparation or an existing first frame");
      }
      if (group.mode === "reference" && identityAnchors.length === 0) {
        notes.push("reference mode without identity anchors: confirm the concept-only intent");
      }
      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds: anchorIds,
        notes,
      };
    });
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : [
          "no image model: identity groups require existing frames or text-to-video without identity claims",
        ];
    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }
    // requirementId 稳定；注册表按 id 与 comicSeriesModule 的需求合并
    const identityAnchorIds = plan.anchors
      .filter((anchor) => anchor.kind === "identity")
      .map((a) => a.id);
    const lineIds = plan.story.scenes.flatMap((scene) => scene.lines.map((line) => line.id));
    const dialogueShotIds = plan.shots
      .filter((shot) => shot.lineIds.length > 0)
      .map((shot) => shot.id);
    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "comic_identity_consistency",
        required: identityAnchorIds.length > 0,
        description: "characters stay visually consistent with their approved identity anchors",
        targetIds: identityAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "comic_verbatim_dialogue",
        required: lineIds.length > 0,
        description:
          "spoken dialogue matches the planned lines verbatim (no dropped or rewritten lines)",
        targetIds: dialogueShotIds,
      },
      {
        kind: "audio",
        requirementId: "comic_speaker_alignment",
        required: dialogueShotIds.length > 0,
        description:
          "each line is spoken by its planned speaker with correct timing inside the shot",
        targetIds: dialogueShotIds,
      },
      {
        kind: "timeline",
        requirementId: "comic_continuity_states",
        required: plan.shots.some((shot) => shot.beforeState || shot.afterState),
        description: "before/after states (outfit, injuries, props) match the plan across shots",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];
    return productionOk(requirements);
  },
};

/**
 * 形状检查失败的统一出口：`invalid_input` + `recoverable: true`。
 * 注意这是入参形状错误，重试不会变好——调用方不要只看 `recoverable` 决定重试。
 */
function productionErrorLike(message: string): ProductionResult<never> {
  return { ok: false, code: "invalid_input", message, recoverable: true, details: {} };
}
