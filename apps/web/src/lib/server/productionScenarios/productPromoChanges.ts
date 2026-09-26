/**
 * 场景模块 L-03：产品广告的修改影响分析扩展，与 L-01 同为 `ad_series` 场景。
 *
 * 已经通过校验的计划在事实或引用变化后要局部返工；本模块判断这次变化到底要让哪些镜头重做——
 * 不多做（纯文案改动不做整片重建），并守住「需要重新拍摄」与「只更新叠加层」的边界。
 *
 * 硬规则：
 *   - CTA 文案变化 = 零视频调用，只更新叠加层；
 *   - 包装/产品外观变化 = 相关镜头全部失效（几何、结构、颜色变了，已渲染帧不可信）；
 *   - 旋转露出从未拍过的背面 = 需要重新拍摄，不能生成（AI 造不出没采集过的东西）；
 *   - 审美通过不能替代事实核验：verified 的说法仍然要有来源，unverified 保持 unverified。
 *
 * 声明的三个阶段步骤：`validate`（CTA 叠加层规则 → 包装事实状态 → 客观声明 → 背面露出）、
 * `planRequirements`（demo/brand 分组提示 + 有界返工）、`qualityRequirements`（四条修改后需求）。
 * 另导出 {@link analyseProductChangeImpact} 供补丁流程做影响分析。
 *
 * 边界：纯计算，不落库、不起任务。与 `productPromoModule` 组合后由注册表注册到 `ad_series`。
 * 来源：L-03，`docs/backlogs/2026-09-06-unified-creation/L-backlog.md`。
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

// ── 助手 ─────────────────────────────────────────────────────────────────────

/** 把错误列表包成失败的 `PlanValidation`；`warnings` 恒为空。 */
function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

/** 通过，可用 `overrides` 覆盖单个字段（如只返回 warnings）。 */
function ok(overrides?: Partial<PlanValidation>): PlanValidation {
  return { valid: true, errors: [], warnings: [], ...overrides };
}

/** 包装/外观类关键词（中英混排，忽略大小写）：命中即认为这次变化触及产品外观。 */
const FACT_CHANGE_PATTERN = /packaging|packshot|外包装|包装|package|bottle|box|label/i;

/** 宽松读取镜头上的字符串字段；计划 schema 之外的字段（如 action）取不到时给空串。 */
function shotText(shot: CreativePlan["shots"][number], key: "cameraIntent" | "action"): string {
  const value = (shot as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

/** 产品计划可能遭遇的变化类别。 */
export type ProductChangeKind =
  | "cta_text"
  | "packaging_asset"
  | "packaging_fact"
  | "appearance_fact"
  | "claim_fact"
  | "brand_text"
  | "rotation_reveal";

/** 一次补丁的影响分析结果，供界面让用户确认返工范围。 */
export interface ProductChangeImpact {
  /** 本次补丁命中的变化类别（可能多个）。 */
  changeKinds: ProductChangeKind[];
  /** 需要重新生成的镜头/场景 id；纯 CTA/文案变化时为空数组。 */
  invalidatedShots: string[];
  /** 是否需要重新实拍采集（而不只是重新生成）。 */
  requiresNewShoot: boolean;
  /** 给用户确认用的一句话摘要。 */
  summary: string;
}

/**
 * 分析一次补丁对产品广告计划的影响，返回要重做哪些镜头、是否需要重新拍摄。
 * 计划场景不是 `ad_series` 时按 `invalid_input` 失败；客观说法缺来源按 `reference_unavailable` 失败。
 *
 * 判定顺序即优先级：事实变化分类 → CTA/文案快速通道（直接返回，零返工）→ 旋转露出 → 包装变化连带失效。
 * 旋转露出只能按 cameraIntent/action 文案近似判断：精确判定需要补丁带显式旋转增量，当前补丁不带这个字段。
 */
export function analyseProductChangeImpact(
  plan: CreativePlan,
  patchShots: string[],
  changedFactIds: string[],
): ProductionResult<ProductChangeImpact> {
  if (plan.scenario !== "ad_series") {
    return {
      ok: false,
      code: "invalid_input" as const,
      message: "non ad_series plan",
      recoverable: true,
      details: {},
    };
  }

  const changeKinds: ProductChangeKind[] = [];
  const invalidatedShots = new Set<string>();
  let requiresNewShoot = false;

  const ctaScenes = plan.story.scenes.filter((scene) => scene.kind === "cta");
  const productDemoScenes = plan.story.scenes.filter((scene) => scene.kind === "product_demo");

  // 检查变化事实是否触及包装/说法
  const changedFacts = plan.facts.filter((fact) => changedFactIds.includes(fact.id));

  for (const fact of changedFacts) {
    const valueStr = String(fact.value);
    if (FACT_CHANGE_PATTERN.test(valueStr)) {
      changeKinds.push("packaging_fact");
      // 产品 demo 场景里的镜头全部失效
      for (const demo of productDemoScenes) {
        const demoShots = plan.shots
          .filter((shot) => shot.sceneId === demo.id)
          .map((shot) => shot.id);
        for (const shotId of demoShots) invalidatedShots.add(shotId);
      }
    } else {
      changeKinds.push("claim_fact");
    }
  }

  // CTA 文案单独变化：不重新生成视频。
  // 判定方式：补丁镜头是否只落在 CTA 场景里
  const patchCtaShots = patchShots.filter((shotId) => {
    const shot = plan.shots.find((s) => s.id === shotId);
    if (!shot) return false;
    return ctaScenes.some((scene) => scene.id === shot.sceneId);
  });
  const patchNonCtaShots = patchShots.filter((shotId) => !patchCtaShots.includes(shotId));

  if (patchCtaShots.length > 0 && patchNonCtaShots.length === 0 && changedFactIds.length === 0) {
    changeKinds.push("cta_text");
    // 纯 CTA = 零视频生成，只更新叠加层
    return productionOk({
      changeKinds,
      invalidatedShots: [],
      requiresNewShoot: false,
      summary: "CTA text change only — zero video regeneration needed, overlay layer update only.",
    });
  }

  // 补丁镜头全在 CTA 场景且没有事实变化时，只算品牌文案/CTA 叠加层变化
  if (patchNonCtaShots.length === 0 && changedFactIds.length === 0 && patchShots.length > 0) {
    changeKinds.push("brand_text");
    return productionOk({
      changeKinds,
      invalidatedShots: [],
      requiresNewShoot: false,
      summary:
        "Brand/CTA text change only — no video regeneration needed, overlay layer update only.",
    });
  }

  // 旋转露出从未拍到的背面：需要重新拍摄。
  // 启发式：补丁涉及产品锚点、且文案出现旋转/露出/背面关键词，就当作露出处理。
  // 这是简化判定；补丁带显式旋转增量时才能做精确判断。
  const productAnchors = plan.anchors.filter((anchor) => anchor.kind === "identity");
  if (productAnchors.length > 0) {
    // 检查变化镜头里是否有会转到不可见角度的产品锚点引用
    for (const shotId of patchShots) {
      const shot = plan.shots.find((s) => s.id === shotId);
      if (!shot) continue;
      // 露出判定是启发式；补丁带显式旋转增量时才能精确判断
      const cameraIntent = shotText(shot, "cameraIntent").toLowerCase();
      const action = shotText(shot, "action").toLowerCase();
      const hasRotationReveal =
        cameraIntent.includes("rotation") ||
        cameraIntent.includes("reveal") ||
        action.includes("背面") ||
        action.includes("back") ||
        action.includes("reveal");
      if (hasRotationReveal) {
        changeKinds.push("rotation_reveal");
        requiresNewShoot = true;
        invalidatedShots.add(shotId);
      }
    }
  }

  // 非旋转露出的包装变化 -> 可以重新生成
  if (changeKinds.includes("packaging_fact")) {
    // product demo 镜头已在上面全部失效；这里补上补丁里引用同一包装、且不在 CTA 场景的镜头
    for (const shot of plan.shots) {
      if (invalidatedShots.has(shot.id)) continue;
      const isCta = ctaScenes.some((s) => s.id === shot.sceneId);
      if (isCta) continue;
      if (patchShots.includes(shot.id)) {
        invalidatedShots.add(shot.id);
      }
    }
  }

  // 审美通过不能替代事实核验：有说法类事实变化、且状态不合格时直接失败
  if (changeKinds.includes("claim_fact")) {
    // 校验说法类事实仍有来源
    for (const fact of changedFacts) {
      if (
        fact.status === "inferred" ||
        (fact.status === "provided_unverified" && !fact.source.trim())
      ) {
        return {
          ok: false,
          code: "reference_unavailable" as const,
          message: `Claim fact "${fact.id}" is unverified or unsourced; aesthetic approval does not excuse fact verification.`,
          recoverable: true,
          details: { factId: fact.id },
        };
      }
    }
  }

  const summary = buildSummary(changeKinds, [...invalidatedShots], requiresNewShoot);
  return productionOk({
    changeKinds,
    invalidatedShots: [...invalidatedShots],
    requiresNewShoot,
    summary,
  });
}

/**
 * 拼一句给用户看的变更摘要：变化类别逐项成词，再接失效镜头数（无失效就写「零视频重新生成」），
 * 需要重新拍摄时补一句「不可由 AI 生成」。
 */
function buildSummary(
  kinds: ProductChangeKind[],
  invalidated: string[],
  needsShoot: boolean,
): string {
  const parts: string[] = [];
  for (const kind of kinds) {
    switch (kind) {
      case "cta_text":
        parts.push("CTA text only (overlay)");
        break;
      case "packaging_asset":
      case "packaging_fact":
        parts.push("packaging change");
        break;
      case "appearance_fact":
        parts.push("product appearance change");
        break;
      case "claim_fact":
        parts.push("claim/performance fact change");
        break;
      case "brand_text":
        parts.push("brand text change (overlay)");
        break;
      case "rotation_reveal":
        parts.push("rotation reveals invisible surface");
        break;
    }
  }
  const changeDesc = parts.join(", ");
  const shotDesc =
    invalidated.length > 0
      ? ` — ${invalidated.length} shot(s) invalidated`
      : " — zero video regeneration";
  const shootDesc = needsShoot ? ", new capture/shoot required (not AI-generable)" : "";
  return `Change: ${changeDesc}.${shotDesc}.${shootDesc}`;
}

// ── ScenarioProductionModule 实现 ────────────────────────────────────────────

/**
 * 修改影响校验扩展模块。`validate` 拦四类硬错误：CTA 镜头用了生成模式、包装事实未 verified
 * 却被镜头当视觉引用、客观说法是系统推断、镜头会露出未采集的背面。
 * `planRequirements` 给返工设上限：每个质量缺口只允许一次有界返工，不做无界重生成。
 */
export const productPromoChangesModule: ScenarioProductionModule = {
  scenario: "ad_series",

  validate(plan: CreativePlan, sources: SourceCatalog): ProductionResult<PlanValidation> {
    if (plan.scenario !== "ad_series") {
      return productionOk(fail([{ code: "invalid_input", message: "non ad_series plan" }]));
    }
    const errors: PlanValidationIssue[] = [];

    // CTA 文案变化 = 零视频调用，只更新叠加层
    const ctaScenes = plan.story.scenes.filter((scene) => scene.kind === "cta");
    for (const scene of ctaScenes) {
      const ctaShots = plan.shots.filter((shot) => shot.sceneId === scene.id);
      for (const shot of ctaShots) {
        // CTA 镜头带生成模式即违规：CTA 只应是叠加层
        const group = plan.groups.find((g) => g.shotIds.includes(shot.id));
        if (group && group.mode !== "text" && group.mode !== "edit") {
          errors.push({
            code: "invalid_input",
            message: `CTA shot ${shot.id} uses video generation mode ${group.mode}; CTA must be overlay-only`,
            field: `groups.${group.id}.mode`,
          });
        }
      }
    }

    // 包装变化 = 相关镜头全部失效（由 validate 这里检查）。
    // 包装事实变了、但产品 demo 镜头还引用旧状态时，报错
    for (const scene of plan.story.scenes) {
      if (scene.kind !== "product_demo") continue;
      const demoShots = plan.shots.filter((shot) => shot.sceneId === scene.id);
      for (const shot of demoShots) {
        const shotFactIds = "factIds" in scene ? (scene as { factIds: string[] }).factIds : [];
        for (const factId of shotFactIds) {
          const fact = plan.facts.find((f) => f.id === factId);
          if (!fact) continue;
          // 包装类事实不是 verified，却被镜头当作已确认的视觉依据
          if (FACT_CHANGE_PATTERN.test(String(fact.value)) && fact.status !== "verified") {
            errors.push({
              code: "reference_unavailable",
              message: `Packaging fact "${factId}" is ${fact.status} but shot ${shot.id} references it as visual; all related shots must be invalidated`,
              field: `story.scenes.${scene.id}.shot.${shot.id}`,
            });
          }
        }
      }
    }

    // 审美通过不能替代事实核验
    for (const fact of plan.facts) {
      const value = String(fact.value);
      const isObjectiveClaim =
        /性能|价格|材质|容量|续航|保温|防水|规格|price|material|spec|waterproof/i.test(value);
      if (isObjectiveClaim && fact.status === "inferred") {
        errors.push({
          code: "reference_unavailable",
          message: `Objective claim "${fact.id}" is system-inferred; aesthetic approval does not replace fact verification`,
          field: "facts",
        });
      }
    }

    // 旋转露出背面 = 需要重新拍摄，不能生成
    for (const shot of plan.shots) {
      const cameraIntent = shotText(shot, "cameraIntent").toLowerCase();
      const action = shotText(shot, "action").toLowerCase();
      const revealsBack =
        cameraIntent.includes("rotation") &&
        (action.includes("背面") || action.includes("reveal") || action.includes("back"));
      if (revealsBack) {
        errors.push({
          code: "reference_unavailable",
          message: `Shot ${shot.id} reveals back/invisible surface of product; this requires a real capture, not AI generation`,
          field: `story.shots.${shot.id}`,
        });
      }
    }

    return productionOk({
      valid: errors.length === 0,
      errors,
      warnings: [],
    });
  },

  planRequirements(
    plan: CreativePlan,
    capabilities: { imageModelAvailable: boolean; videoModes: readonly string[] },
  ): ProductionResult<{
    groups: Array<{
      groupId: string;
      mode:
        | "text"
        | "first"
        | "last"
        | "first_last"
        | "reference"
        | "edit"
        | "extend"
        | "fl2va"
        | "ref2va";
      requiresTrustedMedia: boolean;
      requiredAnchorIds: string[];
      notes: string[];
    }>;
    capabilityNotes: string[];
  }> {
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

      if (isDemo) {
        // 质量缺口优先实拍运动或受控合成
        notes.push(
          "quality gap recovery: prefer real-footage motion or controlled compositing over unbounded re-generation",
        );
      }

      if (isBrand) {
        notes.push("CTA/brand: overlay layer only, zero video regeneration for text changes");
      }

      // 不做无界重生成卡：分组有质量问题，返工计划也必须是有界的
      notes.push(
        "no unbounded re-generation: each quality gap has exactly one bounded repair attempt",
      );

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: isDemo,
        requiredAnchorIds: group.anchorIds.filter((anchorId) =>
          plan.anchors.some((anchor) => anchor.id === anchorId),
        ),
        notes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: packaging visuals must come from real media or controlled compositing",
      );
    }

    return productionOk({ groups, capabilityNotes });
  },

  qualityRequirements(plan: CreativePlan): ProductionResult<QualityRequirement[]> {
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

    const factSceneIds = plan.story.scenes
      .filter((scene) => (scene.factIds ?? []).length > 0)
      .map((scene) => scene.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "identity",
        requirementId: "change_geometry_fidelity",
        required: productAnchorIds.length > 0,
        description:
          "packaging geometry, structure and colours match the trusted appearance anchor after change",
        targetIds: productAnchorIds,
      },
      {
        kind: "fact",
        requirementId: "change_fact_sourcing",
        required: factSceneIds.length > 0,
        description:
          "performance/price/claim copy traces to sourced facts after revision; unknown values never appear as claims",
        targetIds: factSceneIds,
      },
      {
        kind: "technical",
        requirementId: "change_brand_text_exact",
        required: true,
        description:
          "logo, brand name, price and QR render as deterministic layers with exact approved text after change",
        targetIds: plan.deliverables.map((d) => d.id),
      },
      {
        kind: "timeline",
        requirementId: "change_scene_continuity",
        required: plan.shots.length > 1,
        description:
          "lighting/scene changes keep the product packaging invariant across cuts after revision",
        targetIds: plan.shots.map((shot) => shot.id),
      },
    ];

    return productionOk(requirements);
  },
};
