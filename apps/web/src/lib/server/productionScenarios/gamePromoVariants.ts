/**
 * 场景模块 K-03：游戏推广片的主片后派生（variant）扩展，与 K-01 同为 `game_promo` 场景。
 *
 * 规则：必须先有主片（`deliverable.kind === "main"`）才能出变体；变体缺镜头 = 生产未完成；
 * 变体继承主片的事实与锚点，不得引入无出处的新说法。变体类型见 {@link VariantType}。
 *
 * 声明的三个阶段步骤：`validate`（变体名 → 主片存在 → 变体完整性，逐条短路）、
 * `planRequirements`（变体分组继承主片锚点、批大小提示）、`qualityRequirements`（六条需求）。
 *
 * 边界：纯计算，不起任务、不写计划；单独可调用，注册表里与 `gamePromoModule` 组合。
 * 来源：K-03，`docs/backlogs/2026-09-06-unified-creation/K-backlog.md`。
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

/** 变体类型：钩子、竖版/横版、语言配音、语言字幕。 */
export type VariantType = "hook" | "portrait" | "landscape" | "language_dub" | "language_subtitle";

/** 变体名到类型的映射；按声明顺序做前缀匹配，`hook_a`/`hook_b` 都归 `hook`。 */
const VARIANT_TYPE_PATTERNS: Record<string, VariantType> = {
  hook_b: "hook",
  hook_a: "hook",
  portrait: "portrait",
  landscape: "landscape",
  dub: "language_dub",
  subtitle: "language_subtitle",
};

/** 把错误列表包成失败的 `PlanValidation`；`warnings` 恒为空。 */
function fail(errors: PlanValidationIssue[]): PlanValidation {
  return { valid: false, errors, warnings: [] };
}

/**
 * 从 deliverable 的 `variant` 文字判定变体类型；判定不了返回 `null`（调用方按不支持的变体名拒绝）。
 * 先把名字归一：转小写、`-` 换 `_`，再做前缀匹配。
 */
function classifyVariant(variant: string | undefined): VariantType | null {
  if (!variant) return null;
  const key = variant.toLowerCase().replace(/[_-]/g, "_");
  for (const [pattern, vtype] of Object.entries(VARIANT_TYPE_PATTERNS)) {
    if (key === pattern || key.startsWith(pattern)) return vtype;
  }
  // K-03：编号钩子变体（hook_0、hook_1…）统一归 hook；只有非 hook 的名字保持未分类并被拒绝
  if (key.startsWith("hook")) return "hook";
  return null;
}

/**
 * 变体名必须是已支持的类型（hook/portrait/landscape/dub/subtitle 及编号 hook 变体），
 * 否则按 `invalid_input` 拒绝；空 variant 的 deliverable 跳过不检。
 */
function validateKnownVariantNames(plan: CreativePlan): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  for (const deliverable of plan.deliverables) {
    if (deliverable.kind !== "variant" || !deliverable.variant?.trim()) continue;
    if (!classifyVariant(deliverable.variant)) {
      errors.push({
        code: "invalid_input",
        message: `unsupported game promo variant "${deliverable.variant}"; use hook, portrait, landscape, dub, or subtitle`,
        field: `deliverables.${deliverable.id}.variant`,
      });
    }
  }
  return errors.length > 0 ? fail(errors) : { valid: true, errors: [], warnings: [] };
}

/**
 * 收集计划里的主片与变体：`mainDeliverable` 表示是否存在主片 deliverable，
 * `variants` 只装变体名可分类的项，`id` 以 `variant_<deliverableId>` 作为内部标识。
 */
function collectVariants(plan: CreativePlan): {
  mainDeliverable: boolean;
  variants: Array<{ id: string; type: VariantType; variant: string; deliverableId: string }>;
} {
  const result: {
    mainDeliverable: boolean;
    variants: Array<{ id: string; type: VariantType; variant: string; deliverableId: string }>;
  } = {
    mainDeliverable: false,
    variants: [],
  };

  for (const dlv of plan.deliverables) {
    if (dlv.kind === "main") {
      result.mainDeliverable = true;
    }
    if (dlv.kind === "variant" && dlv.variant) {
      const vtype = classifyVariant(dlv.variant);
      if (vtype) {
        result.variants.push({
          id: `variant_${dlv.id}`,
          type: vtype,
          variant: dlv.variant,
          deliverableId: dlv.id,
        });
      }
    }
  }

  return result;
}

/**
 * 计划里是否存在与变体对应的场景。约定两种写法：场景 id 直接等于变体标识，或场景带
 * `variantMatch` 字段（该字段不在计划 schema 里，是宽松读取）。
 */
function variantSceneExists(plan: CreativePlan, variantId: string): boolean {
  return plan.story.scenes.some(
    (scene) =>
      scene.id === variantId || (scene as Record<string, unknown>).variantMatch === variantId,
  );
}

/**
 * 有变体 deliverable 时必须存在主片 deliverable，否则 `reference_unavailable`
 * ——变体不能先于主片生产。没有变体时本步通过。
 */
function validateMainFilmExists(plan: CreativePlan): PlanValidation {
  if (plan.scenario !== "game_promo") {
    return fail([{ code: "invalid_input", message: "non game_promo plan" }]);
  }

  const info = collectVariants(plan);
  if (!info.mainDeliverable && info.variants.length > 0) {
    return fail([
      {
        code: "reference_unavailable",
        message:
          "variants require a main film deliverable to exist first; no main deliverable found",
        field: "deliverables",
      },
    ]);
  }

  return { valid: true, errors: [], warnings: [] };
}

/**
 * 变体完整性：每个变体必须有镜头（缺镜头意味着生产没做完）；语言类变体还要有对应音频开关——
 * `language_dub` 必须有对白音轨，`language_subtitle` 必须有字幕。同类的主片缺失检查在这里再兜一次。
 */
function validateVariantCompleteness(plan: CreativePlan): PlanValidation {
  if (plan.scenario !== "game_promo") {
    return fail([{ code: "invalid_input", message: "non game_promo plan" }]);
  }

  const errors: PlanValidationIssue[] = [];
  const info = collectVariants(plan);

  // 有变体 deliverable 时计划必须有主片 deliverable
  if (info.variants.length > 0 && !info.mainDeliverable) {
    errors.push({
      code: "reference_unavailable",
      message: "missing main film: variant deliverables cannot exist without a main film",
      field: "deliverables",
    });
  }

  // 每个变体至少要挂一个镜头
  for (const variant of info.variants) {
    const dlv = plan.deliverables.find((d) => d.id === variant.deliverableId);
    if (dlv && dlv.requiredShotIds.length === 0) {
      errors.push({
        code: "invalid_input",
        message: `variant "${variant.variant}" (${variant.type}) has no shots assigned; missing variant means production is not complete`,
        field: "deliverables",
      });
    }
  }

  // 语言类变体的音频开关必须配对
  for (const variant of info.variants) {
    if (variant.type === "language_dub" || variant.type === "language_subtitle") {
      const dlv = plan.deliverables.find((d) => d.id === variant.deliverableId);
      if (dlv) {
        if (variant.type === "language_dub" && !dlv.audio.dialogue) {
          errors.push({
            code: "invalid_input",
            message: `language_dub variant "${variant.variant}" must have dialogue audio enabled`,
            field: "deliverables",
          });
        }
        if (variant.type === "language_subtitle" && !dlv.audio.subtitles) {
          errors.push({
            code: "invalid_input",
            message: `language_subtitle variant "${variant.variant}" must have subtitle audio enabled`,
            field: "deliverables",
          });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings: [] };
}

/**
 * 主片后派生扩展模块。与 {@link gamePromoModule} 同场景，注册表组合两者；
 * `_sources` 不用——变体规则只依赖计划自身的 deliverable 结构。
 */
export const gamePromoVariantsModule: ScenarioProductionModule = {
  scenario: "game_promo",

  validate(plan, _sources) {
    // 先拦不支持的变体名，再查主片与完整性
    for (const step of [
      validateKnownVariantNames(plan),
      validateMainFilmExists(plan),
      validateVariantCompleteness(plan),
    ]) {
      if (!step.valid) return productionOk(step);
    }
    return productionOk({ valid: true, errors: [], warnings: [] });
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

    const info = collectVariants(plan);
    const notes: string[] = [];

    if (!info.mainDeliverable) {
      notes.push("no main film deliverable found; variants require a main film");
    }

    if (info.variants.length > 0) {
      notes.push(`${info.variants.length} variant(s) inherit facts and anchors from the main film`);
    }

    // 主片分组的锚点集合：变体分组缺锚点时从这里补
    const mainGroupAnchorIds = new Set<string>();
    const mainDeliverable = plan.deliverables.find((d) => d.kind === "main");
    if (mainDeliverable) {
      const mainShotIds = new Set(mainDeliverable.requiredShotIds);
      for (const group of plan.groups) {
        if (group.shotIds.some((sid) => mainShotIds.has(sid))) {
          for (const aid of group.anchorIds) {
            mainGroupAnchorIds.add(aid);
          }
        }
      }
    }

    const groups = plan.groups.map((group) => {
      // 只保留计划里真实存在的锚点 id
      const requiredAnchorIds = group.anchorIds.filter((anchorId) =>
        plan.anchors.some((anchor) => anchor.id === anchorId),
      );

      // 变体分组补上主片有、自己缺的锚点
      const inheritedAnchors = [...requiredAnchorIds];
      for (const anchorId of mainGroupAnchorIds) {
        if (!inheritedAnchors.includes(anchorId)) {
          inheritedAnchors.push(anchorId);
        }
      }

      const groupNotes: string[] = [];
      const isVariantGroup = plan.deliverables.some(
        (d) => d.kind === "variant" && d.requiredShotIds.some((sid) => group.shotIds.includes(sid)),
      );

      if (isVariantGroup) {
        groupNotes.push("variant group: inherits facts and anchors from main film");
        if (inheritedAnchors.length > requiredAnchorIds.length) {
          groupNotes.push(
            `inherited ${inheritedAnchors.length - requiredAnchorIds.length} anchor(s) from main film`,
          );
        }
      }

      return {
        groupId: group.id,
        mode: group.mode,
        requiresTrustedMedia: false,
        requiredAnchorIds: inheritedAnchors,
        notes: groupNotes,
      };
    });

    const capabilityNotes: string[] = [];
    if (!capabilities.imageModelAvailable) {
      capabilityNotes.push(
        "no image model: variant groups use text-to-video; proof groups compose from capture",
      );
    }
    if (info.variants.length > 0) {
      capabilityNotes.push(
        "variant batch: shared material fingerprints reduce per-variant generation cost",
      );
    }
    // 推荐上限 5 条（K-03 要求覆盖批量上限；阈值 5 出自本文件，设计文档未给出处）：超出只提示、不阻断
    if (info.variants.length > 5) {
      capabilityNotes.push(
        `batch size ${info.variants.length} exceeds recommended limit of 5; consider reducing variant count`,
      );
    }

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

    const info = collectVariants(plan);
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

    const variantDeliverableIds = plan.deliverables
      .filter((d) => d.kind === "variant")
      .map((d) => d.id);

    const requirements: QualityRequirement[] = [
      {
        kind: "fact",
        requirementId: "game_variant_fact_inheritance",
        required: info.variants.length > 0,
        description:
          "all variants inherit facts and anchors from the main film; no variant introduces unsourced claims",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "technical",
        requirementId: "game_variant_ui_legibility",
        required: info.variants.length > 0,
        description:
          "card names, HUD and CTA text in variants are deterministic layers or legible capture, never regenerated",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "fact",
        requirementId: "game_variant_card_text_accuracy",
        required: info.variants.length > 0,
        description:
          "card text and overlay copy in variants match the main film; no variant invents new card names or stats",
        targetIds: variantDeliverableIds,
      },
      {
        kind: "identity",
        requirementId: "game_variant_shared_fingerprint",
        required: info.variants.length > 0,
        description:
          "shared material fingerprints (anchors, facts, scenes) are identical across variants and the main film",
        targetIds: plan.anchors.map((a) => a.id),
      },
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
    ];

    return productionOk(requirements);
  },
};
