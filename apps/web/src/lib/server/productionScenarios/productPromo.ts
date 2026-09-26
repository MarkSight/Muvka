/**
 * 场景模块 L-01：产品广告（`ad_series`）的专业语义校验与生产需求声明。
 *
 * 核心规则：真实产品要有可信的外观素材，任何帧才能声称在展示它——只凭品名不能支撑生成包装画面；
 * 性能/价格/材质等客观说法必须能追到有来源的事实，未证实的值保持 `unknown`，不得写成确定表述；
 * 概念产品允许出现，但必须显式声明概念模式。没有新增产品表——事实留在计划里，媒体留在资产库。
 *
 * 声明的三个阶段步骤：
 *   - `validate`：外观可信绑定 → 客观声明的状态（inferred 是错误、provided_unverified 缺来源是警告）→
 *     缺品牌约束只出警告；
 *   - `planRequirements`：demo 分组标记需要可信媒体，CTA/品牌分组只走叠加层；
 *   - `qualityRequirements`：四条需求（包装几何、声明有源、品牌文案精确、跨镜头一致）。
 *
 * 边界：纯计算；不起任务、不写计划。与 `productPromoChangesModule` 组合后由
 * `productionScenarioRegistry` 注册到 `ad_series` 场景。
 * 来源：L-01，`docs/backlogs/2026-09-06-unified-creation/L-backlog.md`。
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

/** 客观声明关键词（中英混排，忽略大小写）：命中即视为性能/价格/规格类说法，需要来源。 */
const OBJECTIVE_CLAIM_PATTERN =
  /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof/i;

/**
 * 产品广告场景模块。场景必须是 `ad_series`（产品模块的注册场景名）。
 * `validate` 只拦硬错误；事实缺来源、品牌约束缺失都降级为 warning，让用户确认后继续。
 */
export const productPromoModule: ScenarioProductionModule = {
  scenario: "ad_series",
  validate(plan, sources) {
    if (plan.scenario !== "ad_series") {
      return productionOk(fail([{ code: "invalid_input", message: "non ad_series plan" }]));
    }
    const errors: PlanValidationIssue[] = [];
    const warnings: PlanValidationIssue[] = [];
    const trusted = sources.trustedAssetIds;
    // 事实状态在计划自身；来源目录只带计划文档之外（资产/原著）的事实
    const unknownFacts = new Set(
      plan.facts.filter((fact) => fact.status === "unknown").map((fact) => fact.id),
    );

    // 可信事实只能证明文案有来源，不能证明画面里就是这个产品。
    // 外观可信必须把 identity 锚点的 assetId 与 contentHash 一起对上目录里的同一条目。
    const hasTrustedProductAppearance = plan.anchors.some(
      (anchor) =>
        anchor.kind === "identity" &&
        Boolean(anchor.contentHash) &&
        trusted[anchor.assetId] === anchor.contentHash,
    );

    for (const scene of plan.story.scenes) {
      if (scene.kind !== "product_demo") continue;
      const factIds = scene.factIds ?? [];
      // 产品 demo：要么有可信外观素材，要么显式走概念模式（引用的事实全部 unknown）
      const hasTrustedMedia = hasTrustedProductAppearance;
      const citesOnlyUnknown =
        factIds.length > 0 && factIds.every((factId) => unknownFacts.has(factId));
      if (!hasTrustedMedia && !citesOnlyUnknown) {
        errors.push({
          code: "reference_unavailable",
          message:
            "product demo without trusted appearance media: upload/capture the real product or declare concept mode explicitly",
          field: `story.scenes.${scene.id}`,
        });
      }
    }

    for (const fact of plan.facts) {
      const value = String(fact.value);
      if (OBJECTIVE_CLAIM_PATTERN.test(value) && fact.status === "inferred") {
        errors.push({
          code: "invalid_input",
          message: `objective claim ${fact.id} is system-inferred; it needs a source or must stay unknown`,
          field: "facts",
        });
      }
      if (
        OBJECTIVE_CLAIM_PATTERN.test(value) &&
        fact.status === "provided_unverified" &&
        !fact.source.trim()
      ) {
        warnings.push({
          code: "fact_source_missing",
          message: `objective fact ${fact.id} has no recorded source; it cannot enter copy as verified`,
          field: "facts",
        });
      }
    }

    // 品牌约束说明必须落在事实或品牌约束里——logo/价格/二维码文案属于确定层材料，不交给模型生成
    if (plan.story.brandConstraints.length === 0) {
      warnings.push({
        code: "brand_constraints_missing",
        message:
          "no brand constraints declared: exact logo/brand text handling will fall back to plan facts",
        field: "story.brandConstraints",
      });
    }
    return productionOk({ valid: errors.length === 0, errors, warnings });
  },

  planRequirements(plan, capabilities) {
    if (plan.scenario !== "ad_series") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non ad_series plan",
        recoverable: true,
        details: {},
      };
    }
    const groups = plan.groups.map((group) => {
      // 分组镜头的场景决定它按 demo 还是 CTA 处理
      const sceneIds = plan.shots
        .filter((shot) => group.shotIds.includes(shot.id))
        .map((shot) => shot.sceneId);
      const isDemo = plan.story.scenes.some(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "product_demo",
      );
      const isBrand = plan.story.scenes.some(
        (scene) => sceneIds.includes(scene.id) && scene.kind === "cta",
      );
      const notes: string[] = [];
      if (isDemo)
        notes.push(
          "product demo: prefer real-footage motion or controlled compositing over generation",
        );
      if (isBrand)
        notes.push(
          "CTA/brand ending: deterministic overlay layers only, zero video regeneration for text changes",
        );
      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: isDemo,
        // 只保留计划里真实存在的锚点 id
        requiredAnchorIds: group.anchorIds.filter((anchorId) =>
          plan.anchors.some((anchor) => anchor.id === anchorId),
        ),
        notes,
      };
    });
    const capabilityNotes = capabilities.imageModelAvailable
      ? []
      : ["no image model: package visuals must come from real media or controlled compositing"];
    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan) {
    if (plan.scenario !== "ad_series") {
      return {
        ok: false,
        code: "invalid_input" as const,
        message: "non ad_series plan",
        recoverable: true,
        details: {},
      };
    }
    const productAnchorIds = plan.anchors
      .filter((anchor) => anchor.kind === "identity")
      .map((anchor) => anchor.id);
    // 引用事实的场景才需要「声明有源」这条需求
    const factSceneIds = plan.story.scenes
      .filter((scene) => (scene.factIds ?? []).length > 0)
      .map((scene) => scene.id);
    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "product_geometry_fidelity",
        required: productAnchorIds.length > 0,
        description: "package geometry, structure and colours match the trusted appearance anchor",
        targetIds: productAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "product_claims_sourced",
        required: factSceneIds.length > 0,
        description:
          "performance/price/claim copy traces to sourced facts; unknown values never appear as claims",
        targetIds: factSceneIds,
      },
      {
        kind: "technical",
        requirementId: "product_brand_text_exact",
        required: true,
        description:
          "logo, brand name, price and QR render as deterministic layers with exact approved text",
        targetIds: plan.deliverables.map((deliverable) => deliverable.id),
      },
      {
        kind: "timeline",
        requirementId: "product_scene_continuity",
        required: plan.shots.length > 1,
        description: "lighting/scene changes keep the product packaging invariant across cuts",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];
    return productionOk(requirements);
  },
};
