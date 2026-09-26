/**
 * 场景模块 K-01：游戏推广片（`game_promo`）的专业语义校验与生产需求声明。
 *
 * 三条产品规则（K-01 设计口径；本模块只实现后两条的校验）：
 *   - 一条片子只有一个主卖点；
 *   - 真实玩法证明镜头必须绑定可信采集素材，概念镜头不得携带玩法证明素材；
 *   - 状态为 `unknown` 的事实不得出现在发售/预约类表述里（不知道就保持不知道），
 *     世界观设定（world-bible）是可选用上下文，不是硬前置。
 *
 * 声明的三个阶段步骤：`validate`（场景 → 场景级素材规则 → 事实规则，逐条短路）、
 * `planRequirements`（proof 分组改为从采集素材直接合成）、`qualityRequirements`（四条质量需求）。
 *
 * 边界：纯计算，不起任务、不写计划。与 `gamePromoVariantsModule` 组合后由
 * `productionScenarioRegistry` 注册到 `game_promo` 场景。
 * 来源：K-01，`docs/backlogs/2026-09-06-unified-creation/K-backlog.md`。
 */
import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionResult,
  type QualityRequirement,
  type ScenarioProductionModule,
  type SourceCatalog,
  productionOk,
} from "@markartland/shared";

/** 把错误列表包成失败的 `PlanValidation`；`warnings` 恒为空。 */
function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

/**
 * 游戏推广片场景模块。场景必须是 `game_promo`，其余场景一律 `invalid_input`。
 * `planRequirements` 里 proof 分组被强制改成 `mode: "text"`——它走合成而不是生成。
 */
export const gamePromoModule: ScenarioProductionModule = {
  scenario: "game_promo",
  validate(plan, sources) {
    if (plan.scenario !== "game_promo") {
      return productionOk(fail([{ code: "invalid_input", message: "non game_promo plan" }]));
    }
    const errors: PlanValidationIssue[] = [];
    // trustedAssetIds 的键即可信素材 id 集合；值是该素材的内容 hash
    const trusted = new Set(Object.keys(sources.trustedAssetIds));

    for (const scene of plan.story.scenes) {
      if (scene.kind === "real_gameplay_proof") {
        const proofAssetId = scene.proofAssetId;
        if (!proofAssetId || !trusted.has(proofAssetId)) {
          errors.push({
            code: "reference_unavailable",
            message:
              "real gameplay proof needs trusted capture media; generated footage cannot stand in",
            field: `story.scenes.${scene.id}`,
          });
        }
      }
      if (scene.kind !== "real_gameplay_proof" && scene.proofAssetId) {
        errors.push({
          code: "invalid_input",
          message: "concept scenes must not carry gameplay proof media",
          field: `story.scenes.${scene.id}`,
        });
      }
    }

    // 未确定的上线日期/链接必须保持 unknown，绝不当作事实渲染
    for (const fact of plan.facts) {
      if (fact.status === "unknown") {
        const claimsLaunch = /上线|发售|预约|release|launch|pre-?register/i.test(
          String(fact.value),
        );
        if (claimsLaunch) {
          errors.push({
            code: "invalid_input",
            message: `fact ${fact.id} is unknown and must not back launch claims`,
            field: "facts",
          });
        }
      }
    }
    return productionOk({ valid: errors.length === 0, errors, warnings: [] });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "game_promo") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non game_promo plan",
        recoverable: true,
        details: {},
      };
    }
    const groups = plan.groups.map((group) => {
      const sceneIds = plan.shots
        .filter((shot) => group.shotIds.includes(shot.id))
        .map((shot) => shot.sceneId);
      const proofScenes = plan.story.scenes.filter(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "real_gameplay_proof",
      );
      const isProof = proofScenes.length > 0;
      const notes: string[] = [];
      if (isProof) {
        notes.push("compose directly from trusted capture; zero generation for this group");
      } else if (group.mode === "text") {
        notes.push("concept performance: AI generation allowed, provenance stays concept");
      }
      return {
        groupId: group.id,
        mode: isProof ? ("text" as const) : group.mode,
        requiresTrustedMedia: isProof,
        // 只保留计划里真实存在的锚点 id
        requiredAnchorIds: group.anchorIds.filter((anchorId) =>
          plan.anchors.some((anchor) => anchor.id === anchorId),
        ),
        notes,
      };
    });
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : [
          "no image model: concept groups run text-to-video; proof groups still compose from capture",
        ];
    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "game_promo") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non game_promo plan",
        recoverable: true,
        details: {},
      };
    }
    // 按「分组镜头落在哪些场景」把分组分成 proof 与 concept 两类，分别挂不同的质量需求
    const proofSceneIds = plan.story.scenes
      .filter((scene) => scene.kind === "real_gameplay_proof")
      .map((scene) => scene.id);
    const proofGroupIds = plan.groups
      .filter((group) =>
        plan.shots
          .filter((shot) => group.shotIds.includes(shot.id))
          .some((shot) => proofSceneIds.includes(shot.sceneId)),
      )
      .map((group) => group.id);
    const conceptGroupIds = plan.groups
      .filter((group) =>
        plan.shots
          .filter((shot) => group.shotIds.includes(shot.id))
          .some((shot) => !proofSceneIds.includes(shot.sceneId)),
      )
      .map((group) => group.id);
    const requirements: QualityRequirement[] = [
      {
        kind: "fact",
        requirementId: "game_proof_is_real_capture",
        required: proofGroupIds.length > 0,
        description:
          "proof segments are real capture: UI, mechanics and outcomes visibly match the game",
        targetIds: proofGroupIds,
      },
      {
        kind: "fact",
        requirementId: "game_concept_labelled",
        required: conceptGroupIds.length > 0,
        description: "concept performance is not presented as gameplay anywhere in frame or copy",
        targetIds: conceptGroupIds,
      },
      {
        kind: "technical",
        requirementId: "game_ui_legible",
        required: true,
        description:
          "card names, HUD and CTA text are deterministic layers or legible capture, never regenerated",
        targetIds: plan.deliverables.map((deliverable) => deliverable.id),
      },
      {
        kind: "identity",
        requirementId: "game_character_consistency",
        required: plan.anchors.some((anchor) => anchor.kind === "identity"),
        description: "characters/cards match approved identity anchors across concept shots",
        targetIds: plan.anchors
          .filter((anchor) => anchor.kind === "identity")
          .map((anchor) => anchor.id),
      },
    ];
    return productionOk(requirements);
  },
};
