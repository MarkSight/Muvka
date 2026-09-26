/**
 * 场景模块 J-03：漫画短剧的连续剧扩展，与 J-01 同为 `comic_drama` 场景，注册表里两者组合使用。
 *
 * 在基础校验之上补跨集一致性：服饰、道具、伤情要跨集延续；已批准的语音锚点不必按集重批；
 * 整季按批规划，不允许截断成单集。声明的三个阶段步骤：
 *   - `validate`：集结构 → 跨集状态 → 未被截断，逐条短路；
 *   - `planRequirements`：标注整季批处理模式，并给每个分组补跨集提示；
 *   - `qualityRequirements`：固定五条需求，另按集追加台词时长需求。
 *
 * 集身份约定：`deliverable.kind === "episode"` 且带集号才算一集；上一集的锚点从该集 deliverables
 * 的 requiredShotIds 经过 groups 推导，不单独存字段。`_sources` 刻意不用——跨集规则不需要来源目录。
 *
 * 边界：纯计算，不写计划、不起任务、不发网络请求。
 * 来源：J-03，`docs/backlogs/2026-09-06-unified-creation/J-backlog.md`。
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

/** 按集号归拢 episode 类 deliverables，保持计划里的原顺序；用对象承载，取集号时类型安全。 */
function episodesFromPlan(plan: CreativePlan): Record<number, typeof plan.deliverables> {
  const episodes: Record<number, typeof plan.deliverables> = {};
  for (const dlv of plan.deliverables) {
    if (dlv.kind === "episode" && dlv.episode !== undefined) {
      const ep = dlv.episode;
      if (!episodes[ep]) episodes[ep] = [];
      episodes[ep].push(dlv);
    }
  }
  return episodes;
}

/** 跨集不变的 identity 锚点 id 列表（角色形象）。 */
function identityAnchorIds(plan: CreativePlan): string[] {
  return plan.anchors.filter((a) => a.kind === "identity").map((a) => a.id);
}

/** voice 锚点 id 列表——语音一旦批准，跨集沿用，不按集重批。 */
function voiceAnchorIds(plan: CreativePlan): string[] {
  return plan.anchors.filter((a) => a.kind === "voice").map((a) => a.id);
}

/**
 * 校验集结构。规则依次为：
 *   1. 计划场景必须是 `comic_drama`；`comicSeries` 复用的是同一场景计划；
 *   2. 集号必须从 1 开始连续（有断档即 `invalid_input`）；
 *   3. 每集 deliverable 的 `requiredShotIds` 不能为空；
 *   4. 本集用到的 identity 锚点必须出现在下一集，否则报「服饰/道具/伤情可能接不上」。
 * 没有任何 episode deliverable 的计划是合法的（可能是单集或非连续剧），直接通过，
 * 由 `planRequirements` 给出提示。
 */
function validateEpisodeStructure(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  if (plan.scenario !== "comic_drama") {
    return validationErrors({
      code: "invalid_input",
      message: "non comic_drama plan; comicSeries module requires comic_drama scenario",
      field: "scenario",
    });
  }

  const episodes = episodesFromPlan(plan);
  const episodeNumbers = Object.keys(episodes)
    .map(Number)
    .sort((a, b) => a - b);

  if (episodeNumbers.length === 0) {
    // 没有分集 deliverable 的计划合法但可能不完整——由 planRequirements 给出提示
    return validationErrors();
  }

  // 集号必须从 1 起连续
  for (let i = 0; i < episodeNumbers.length; i++) {
    const expected = i + 1;
    if (episodeNumbers[i] !== expected) {
      errors.push({
        code: "invalid_input",
        message: `episode sequence gap: expected episode ${expected}, found ${episodeNumbers[i]}`,
        field: "deliverables",
      });
    }
  }

  // 每集的 requiredShotIds 不能为空
  for (const epNum of episodeNumbers) {
    const dlvs = episodes[epNum];
    if (!dlvs) continue;
    for (const dlv of dlvs) {
      if (dlv.requiredShotIds.length === 0) {
        errors.push({
          code: "invalid_input",
          message: `episode ${epNum} deliverable ${dlv.id} has no shots assigned`,
          field: "deliverables",
        });
      }
    }
  }

  // 跨集身份锚点：第 N 集带 identity 锚点时，第 N+1 集必须继续引用，或显式声明变化
  const identityIds = new Set(identityAnchorIds(plan));
  if (identityIds.size > 0 && episodeNumbers.length > 1) {
    for (let i = 0; i < episodeNumbers.length - 1; i++) {
      const currentEp = episodeNumbers[i];
      const nextEp = episodeNumbers[i + 1];
      if (currentEp === undefined || nextEp === undefined) continue;
      const currentDlvs = episodes[currentEp];
      const nextDlvs = episodes[nextEp];
      if (!currentDlvs || !nextDlvs) continue;

      const currentShots = new Set(currentDlvs.flatMap((d) => d.requiredShotIds));
      const nextShots = new Set(nextDlvs.flatMap((d) => d.requiredShotIds));

      // 本集镜头关联到的分组才承载 identity 锚点
      const currentGroups = plan.groups.filter((g) =>
        g.shotIds.some((sid) => currentShots.has(sid)),
      );
      const nextGroups = plan.groups.filter((g) => g.shotIds.some((sid) => nextShots.has(sid)));

      const currentGroupAnchors = new Set(currentGroups.flatMap((g) => g.anchorIds));
      const nextGroupAnchors = new Set(nextGroups.flatMap((g) => g.anchorIds));

      // 本集用到的 identity 锚点应原样带进下一集
      const usedIdentities = [...currentGroupAnchors].filter((id) => identityIds.has(id));
      const carriedIdentities = usedIdentities.filter((id) => nextGroupAnchors.has(id));
      const droppedIdentities = usedIdentities.filter((id) => !nextGroupAnchors.has(id));

      if (droppedIdentities.length > 0) {
        errors.push({
          code: "invalid_input",
          message: `identity anchors [${droppedIdentities.join(", ")}] used in episode ${currentEp} are missing from episode ${nextEp}; outfits, props and injuries may not carry over`,
          field: "deliverables",
        });
      }
    }
  }

  // 语音锚点不需要按集重批
  const voiceIds = voiceAnchorIds(plan);
  if (voiceIds.length > 0) {
    // 至少得出现在某个分组的 anchorIds 里，才算「被使用」
    const usedVoiceIds = new Set(plan.groups.flatMap((g) => g.anchorIds));
    const unusedVoices = voiceIds.filter((id) => !usedVoiceIds.has(id));
    if (unusedVoices.length > 0) {
      errors.push({
        code: "invalid_input",
        message: `voice anchors [${unusedVoices.join(", ")}] are not referenced by any generation group; approved voices should be used across episodes`,
        field: "anchors",
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 跨集状态连续性：第 N 集最后一个带 `afterState` 的镜头的状态，必须等于第 N+1 集第一个带
 * `beforeState` 的镜头的状态；不等即报 `invalid_input`。
 * 镜头顺序按 deliverable 的 `order` 排序后展开，只有一集（或没有分集）时直接通过。
 */
function validateCrossEpisodeStates(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  const episodes = episodesFromPlan(plan);
  const episodeNumbers = Object.keys(episodes)
    .map(Number)
    .sort((a, b) => a - b);

  if (episodeNumbers.length < 2) return validationErrors();

  // 带 beforeState/afterState 的镜头要维持状态连续：
  // 第 N 集最后一个镜头的 afterState 应等于第 N+1 集第一个镜头的 beforeState
  for (let i = 0; i < episodeNumbers.length - 1; i++) {
    const currentEp = episodeNumbers[i];
    const nextEp = episodeNumbers[i + 1];
    if (currentEp === undefined || nextEp === undefined) continue;

    const currentDlvs = episodes[currentEp];
    const nextDlvs = episodes[nextEp];
    if (!currentDlvs || !nextDlvs) continue;

    const currentShotIds = currentDlvs
      .slice()
      .sort((a, b) => a.order - b.order)
      .flatMap((d) => d.requiredShotIds);
    const nextShotIds = nextDlvs
      .slice()
      .sort((a, b) => a.order - b.order)
      .flatMap((d) => d.requiredShotIds);

    const shotsById = new Map(plan.shots.map((shot) => [shot.id, shot]));
    const currentShots = currentShotIds
      .map((shotId) => shotsById.get(shotId))
      .filter((shot): shot is (typeof plan.shots)[number] => Boolean(shot));
    const nextShots = nextShotIds
      .map((shotId) => shotsById.get(shotId))
      .filter((shot): shot is (typeof plan.shots)[number] => Boolean(shot));

    const lastState = currentShots.filter((s) => s.afterState).pop()?.afterState;
    const firstState = nextShots.find((s) => s.beforeState)?.beforeState;

    if (lastState && firstState && lastState !== firstState) {
      errors.push({
        code: "invalid_input",
        message: `state mismatch between episode ${currentEp} (afterState: "${lastState}") and episode ${nextEp} (beforeState: "${firstState}"); continuity may break`,
        field: "shots",
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 防止整季被截断成单集：目标里出现「整季/系列/批量」等词时，只给出一集 deliverable 就算失败。
 * 关键词表覆盖中英文（season/series/季/系列/全 N/batch）；没有任何 episode deliverable 不算违规——
 * 那可能是合法的单集漫画短剧，只有明确的一集截断才拦。
 * 这是启发式检查，只看 brief.goal 的字面文案。
 */
function validatePlanNotTruncated(plan: CreativePlan): PlanValidation {
  // 用户要的整季不得被截断成 1 集。
  // 启发式：brief.goal 里出现 season、series、季、系列、全 N、batch 等词就期望至少 2 个 episode deliverable
  const goal = plan.brief.goal.toLowerCase();
  const seasonPhrases = /season|series|季|系列|全[0-9一二三四五六七八九十]|batch/i;
  if (seasonPhrases.test(goal)) {
    const episodes = episodesFromPlan(plan);
    const epCount = Object.keys(episodes).length;
    // 没有分集 deliverable 也可能是合法的单集漫画短剧；只有明确的一集截断才违规
    if (epCount === 1) {
      return validationErrors({
        code: "invalid_input",
        message: `plan goal "${plan.brief.goal}" indicates a season/series but only ${epCount} episode(s) found; the full season must not be truncated to a single episode`,
        field: "brief.goal",
      });
    }
  }
  return validationErrors();
}

/**
 * 连续剧扩展模块。它与 {@link comicDramaModule} 同场景，注册表用 `composeScenarioModules`
 * 组合两者：`validate` 合并校验结论，需求按 groupId / requirementId 合并。单独调用也完整可用
 * （扩展测试直接用它），但只跑它就不含基础模块的来源与故事结构校验。
 */
export const comicSeriesModule: ScenarioProductionModule = {
  scenario: "comic_drama",

  validate(plan, _sources) {
    // 顺序即优先级：先查集结构与跨集锚点，再查整季是否被截断
    for (const step of [
      validateEpisodeStructure(plan),
      validateCrossEpisodeStates(plan),
      validatePlanNotTruncated(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }

    const episodes = episodesFromPlan(plan);
    const episodeNumbers = Object.keys(episodes)
      .map(Number)
      .sort((a, b) => a - b);
    const identityIds = new Set(identityAnchorIds(plan));
    const voiceIds = new Set(voiceAnchorIds(plan));

    // 三种集数形态各给一条说明，供上层提示「这是单集还是整季批处理」
    const notes: string[] = [];
    if (episodeNumbers.length === 0) {
      notes.push(
        "no episode deliverables found; plan may be a single-shot or non-series comic drama",
      );
    } else if (episodeNumbers.length === 1) {
      notes.push("single episode only; full season batch expansion not triggered");
    } else {
      notes.push(
        `whole season batch mode: ${episodeNumbers.length} episodes; identity and voice anchors carry across all episodes`,
      );
    }

    const groups = plan.groups.map((group) => {
      // 只保留计划里真实存在的锚点 id
      const requiredAnchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );

      const hasIdentity = group.anchorIds.some((id) => identityIds.has(id));
      const hasVoice = group.anchorIds.some((id) => voiceIds.has(id));
      const groupNotes: string[] = [];

      if (hasIdentity && !capabilities.imageModelAvailable && !group.sourceMedia) {
        groupNotes.push(
          "identity-carrying group needs image preparation or existing first frame across episodes",
        );
      }
      if (hasVoice) {
        groupNotes.push("voice anchor already approved; no re-approval needed per episode");
      }
      if (group.mode === "reference" && requiredAnchorIds.length === 0) {
        groupNotes.push("reference mode without any anchors; confirm concept-only intent");
      }

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds,
        notes: groupNotes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: identity groups across episodes require existing frames or text-to-video without identity claims",
      );
    }
    if (episodeNumbers.length > 1) {
      capabilityNotes.push(
        `batch mode: ${episodeNumbers.length} episodes processed together; shared identity anchors reduce per-episode setup`,
      );
    }

    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "comic_drama") {
      return productionErrorLike("non comic_drama plan");
    }

    const episodes = episodesFromPlan(plan);
    const episodeNumbers = Object.keys(episodes)
      .map(Number)
      .sort((a, b) => a - b);
    const identityIds = identityAnchorIds(plan);

    // 按集收集镜头 id，供追加逐集台词时长需求
    const episodeShotIds = new Map<number, string[]>();
    for (const epNum of episodeNumbers) {
      const dlvs = episodes[epNum];
      if (!dlvs) continue;
      const shotIds = [...new Set(dlvs.flatMap((d) => d.requiredShotIds))];
      episodeShotIds.set(epNum, shotIds);
    }

    const allEpisodeShotIds = [...episodeShotIds.values()].flat();
    const lineIds = plan.story.scenes.flatMap((scene) => scene.lines.map((line) => line.id));
    const dialogueShotIds = plan.shots
      .filter((shot) => shot.lineIds.length > 0)
      .map((shot) => shot.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "series_identity_continuity",
        required: identityIds.length > 0 && episodeNumbers.length > 1,
        description:
          "characters stay visually consistent with their approved identity anchors across all episodes; outfits, props and injuries carry over",
        targetIds: identityIds,
      },
      {
        kind: "fact",
        requirementId: "series_verbatim_dialogue",
        required: lineIds.length > 0,
        description:
          "spoken dialogue matches the planned lines verbatim across all episodes (no dropped or rewritten lines)",
        targetIds: dialogueShotIds,
      },
      {
        kind: "audio",
        requirementId: "series_speaker_alignment",
        required: dialogueShotIds.length > 0,
        description:
          "each line is spoken by its planned speaker with correct timing; approved voice anchors are reused across episodes without re-approval",
        targetIds: dialogueShotIds,
      },
      {
        kind: "timeline",
        requirementId: "series_continuity_states",
        required: episodeNumbers.length > 1,
        description:
          "before/after states (outfit, injuries, props) match across episode boundaries; episode N's afterState leads into episode N+1's beforeState",
        targetIds: allEpisodeShotIds,
      },
      {
        kind: "technical",
        requirementId: "series_dialogue_timing",
        required: dialogueShotIds.length > 0,
        description:
          "dialogue timing respects line delivery speed and shot duration across episodes; no clipped or rushed lines",
        targetIds: dialogueShotIds,
      },
    ];

    // 追加逐集台词时长需求：集号进 requirementId，注册表按 id 合并时不会互相覆盖
    for (const [epNum, shotIds] of episodeShotIds) {
      const epDialogueShots = shotIds.filter((sid) =>
        plan.shots.some((s) => s.id === sid && s.lineIds.length > 0),
      );
      if (epDialogueShots.length > 0) {
        requirements.push({
          kind: "timeline",
          requirementId: `series_ep${epNum}_dialogue_timing`,
          required: true,
          description: `episode ${epNum} dialogue timing respects delivery speed and shot duration`,
          targetIds: epDialogueShots,
        });
      }
    }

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
