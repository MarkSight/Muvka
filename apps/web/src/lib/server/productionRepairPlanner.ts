/**
 * 局部修复提案生成器：把质量证据分类成缺陷，产出最小且可审计的修复提案。
 *
 * 数据通道：质量证据（`productionQualityService`）+ 计划 + 预算视图 → 本模块 → `RepairProposal`，
 * 再由执行层授权。分类只读证据的 `kind` 与 `reason` 字符串，这些字符串由质量检查方产生，
 * 是两侧的事实契约。
 * 修复规则按判定顺序（先命中先返回）：
 *   1. CTA/overlay/subtitle 相关 → 只改叠加层，零视频生成；
 *   2. download/network/timeout/fetch/unavailable → 只重下载，不重生成；
 *   3. 其余按缺陷类别合并目标，决定是否需要重生成以及用什么模式。
 * 上限：`attempt` 超过 `MAX_ATTEMPTS`（3）直接按 `out_of_range` 失败，交人工处理；
 * 预算金额未知时不按零估算。
 * 边界：只出提案，不执行、不扣费、不写库。本模块不做 schema 自校验，调用方要用
 * `validateRepairProposal` 兜一遍。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import { randomUUID } from "node:crypto";
import type {
  BudgetView,
  CreativePlan,
  ProductionResult,
  QualityEvidence,
  RepairChangeTarget,
  RepairProposal,
} from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";

// ── 缺陷分类 ─────────────────────────────────────────────────────────────────

type DefectClass =
  | "compilation" // 计划/镜头编译问题
  | "material" // 素材下载、引用或清单问题
  | "action_split" // 生成模式或镜头切分问题
  | "edit" // 剪辑/延长边界问题
  | "audio" // 音轨不匹配或缺失
  | "composite" // 叠加层/图层合成问题
  | "regeneration" // 需要整段重生成
  | "unchanged"; // 没有缺陷

/** 单条证据归类后的缺陷描述；四个 affected 数组是计划内对象 id，用于圈定修复范围。 */
interface ClassifiedDefect {
  defectClass: DefectClass;
  affectedShotIds: string[];
  affectedAnchorIds: string[];
  affectedGroupIds: string[];
  affectedDeliverableIds: string[];
  target: RepairChangeTarget;
  /** 要改的字段名（如 `facts`、`overlays`、`in_out`）；同一目标靠它去重。 */
  field?: string;
  description: string;
}

// ── 内部助手 ─────────────────────────────────────────────────────────────────

/** 当前时间戳（ms）；供提案 id 使用。 */
function nowMs(): number {
  return Date.now();
}

/**
 * 提案 id，形如 `rp_<毫秒时间戳>_<6 位随机>`；随机后缀避免同毫秒多条提案撞 id。
 * 只在提案生命周期内唯一，重放同一批证据会得到不同 id。
 */
function makeProposalId(): string {
  return `rp_${nowMs()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 把一条质量证据归成一个缺陷；`pass` 返回 null（不触发修复）。
 *
 * 分类规则（按顺序）：
 * - technical：`media_file_not_found`/`unexpected_format` → material（影响面保守地写成计划首个组
 *   与全部交付物）；`duration_too_short` 或其他未列出的技术原因 → regeneration；
 *   `resolution_mismatch` → compilation，改 `parameters.resolution`。
 * - identity：uncertain → regeneration（只是疑似，需确认）；fail → anchor，重生成时换锚点。
 * - fact → compilation，改 `facts`。
 * - audio：reason 含 `cta`/`overlay` → composite 改 `overlays`；含 `dialogue`/`voice` →
 *   audio 改 `audio_tracks`；其余 → 时间线 `audio`。
 * - timeline：reason 含 `in`/`out`/`boundary` → edit 改 `in_out`；其余 → compilation。
 * - 其他 kind → regeneration 兜底。
 * 注意判据是子串匹配英文 reason，匹配面偏宽（见 findings）。
 */
function classifyEvidence(evidence: QualityEvidence, plan: CreativePlan): ClassifiedDefect | null {
  const { verdict, kind, reason, referenceHashes } = evidence;

  // 只有 fail 和 uncertain 会触发修复提案。
  if (verdict === "pass") return null;

  // ── 技术类失败 ──
  if (kind === "technical") {
    if (reason.startsWith("media_file_not_found") || reason.startsWith("unexpected_format")) {
      return {
        defectClass: "material",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [plan.groups?.[0]?.id ?? ""].filter(Boolean),
        affectedDeliverableIds: plan.deliverables?.map((d) => d.id) ?? [],
        target: "materials",
        description: reason,
      };
    }

    if (reason.startsWith("duration_too_short")) {
      return {
        defectClass: "regeneration",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "regenerate",
        description: reason,
      };
    }

    if (reason.startsWith("resolution_mismatch")) {
      return {
        defectClass: "compilation",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "prompt",
        field: "parameters.resolution",
        description: reason,
      };
    }

    // 其他技术原因说不出具体修法，按整段重生成处理。
    return {
      defectClass: "regeneration",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "regenerate",
      description: reason || "technical_defect_uncertain",
    };
  }

  // ── 主体一致性漂移 ──
  if (kind === "identity") {
    // uncertain 只是疑似漂移：仍按重生成处理，但描述里带「需要确认」。
    if (verdict === "uncertain") {
      return {
        defectClass: "regeneration",
        affectedShotIds: [],
        affectedAnchorIds: referenceHashes,
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "regenerate",
        description: reason || "identity_drift_suspected_requires_confirmation",
      };
    }

    return {
      defectClass: "regeneration",
      affectedShotIds: [],
      affectedAnchorIds: referenceHashes,
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "anchor",
      description: reason || "identity_drift_detected",
    };
  }

  // ── 事实类失败 ──
  if (kind === "fact") {
    return {
      defectClass: "compilation",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "plan",
      field: "facts",
      description: reason || "fact_verification_failed",
    };
  }

  // ── 音频类失败 ──
  if (kind === "audio") {
    // CTA 文本是叠加层，改动不涉及视频重生成。
    if (reason.includes("cta") || reason.includes("overlay")) {
      return {
        defectClass: "composite",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "timeline",
        field: "overlays",
        description: reason || "cta_audio_issue",
      };
    }

    // 对白/人声问题先换素材，不动时间线。
    if (reason.includes("dialogue") || reason.includes("voice")) {
      return {
        defectClass: "audio",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "materials",
        field: "audio_tracks",
        description: reason || "dialogue_audio_issue",
      };
    }

    return {
      defectClass: "audio",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "timeline",
      field: "audio",
      description: reason || "audio_defect",
    };
  }

  // ── 时间线类失败 ──
  if (kind === "timeline") {
    // 子串匹配 `in`/`out`/`boundary`：任何含这些字母组合的英文 reason 都会被归为剪辑边界问题。
    if (reason.includes("in") || reason.includes("out") || reason.includes("boundary")) {
      return {
        defectClass: "edit",
        affectedShotIds: [],
        affectedAnchorIds: [],
        affectedGroupIds: [],
        affectedDeliverableIds: [],
        target: "timeline",
        field: "in_out",
        description: reason || "edit_boundary_issue",
      };
    }

    return {
      defectClass: "compilation",
      affectedShotIds: [],
      affectedAnchorIds: [],
      affectedGroupIds: [],
      affectedDeliverableIds: [],
      target: "timeline",
      description: reason || "timeline_composition_issue",
    };
  }

  // 兜底：归类不出来就按整段重生成。
  return {
    defectClass: "regeneration",
    affectedShotIds: [],
    affectedAnchorIds: [],
    affectedGroupIds: [],
    affectedDeliverableIds: [],
    target: "regenerate",
    description: reason || "unclassified_defect",
  };
}

/**
 * 判定证据是否只涉及 CTA/叠加层文本：reason 命中 `cta`/`overlay`/`subtitle`，且场景是
 * game_promo 或 ad_series、计划里确实有 `story.cta` 字段。其他场景（含漫剧）返回 false。
 */
function isCtaOnlyChange(evidence: QualityEvidence, plan: CreativePlan): boolean {
  const reason = evidence.reason.toLowerCase();
  if (reason.includes("cta") || reason.includes("overlay") || reason.includes("subtitle")) {
    // 只有这两种场景带 CTA 字段，其余场景即便 reason 命中也不算。
    if (plan.scenario === "game_promo") {
      const story = plan.story as { cta?: { text: string } };
      return Boolean(story?.cta);
    }
    if (plan.scenario === "ad_series") {
      const story = plan.story as { cta?: { text: string } };
      return Boolean(story?.cta);
    }
  }
  return false;
}

/**
 * 判断是否为「只需重下载」的失败：reason 里出现 download/network/timeout/fetch，
 * 或 technical 类证据的 reason 含 unavailable。匹配面偏宽（`fetch` 与 `unavailable` 都容易误命中）。
 */
function isDownloadFailure(evidence: QualityEvidence): boolean {
  const reason = evidence.reason.toLowerCase();
  return (
    reason.includes("download") ||
    reason.includes("network") ||
    reason.includes("timeout") ||
    reason.includes("fetch") ||
    (kindIs("technical", evidence) && reason.includes("unavailable"))
  );
}

/** 读证据的检查类别，供子串判据组合使用。 */
function kindIs(expected: string, evidence: QualityEvidence): boolean {
  return evidence.kind === expected;
}

// ── 对外 API ─────────────────────────────────────────────────────────────────

/**
 * 由一批质量证据生成一份有上限的修复提案。
 *
 * 前置：`evidence` 非空、`plan` 与 `budgetView` 必填、`attempt` 是从 1 起的整数且不超过
 * `MAX_ATTEMPTS`（注意 `RepairProposalSchema` 自身允许到 10，本函数更严）。
 * 判定顺序（先命中先返回）：CTA/叠加层专项 → 重下载专项 → 通用分类合并。
 * 前两条会整体覆盖其他缺陷——只要有一处 CTA 相关证据，其他缺陷不会进入本次提案。
 * 失败：入参不合法按 `invalid_input`；全部证据都是 pass（没有可修缺陷）也按 `invalid_input`；
 * `attempt` 超限按 `out_of_range` 且不可重试。
 * 返回的提案未做 schema 自校验：需要重生成时 `affected` 必须给出组或镜头 id，而当前分类路径
 * 不填这些 id（见 findings），调用方需自行校验。
 */
export function proposeRepair(
  evidence: QualityEvidence[],
  plan: CreativePlan,
  budgetView: BudgetView,
  attempt = 1,
): ProductionResult<RepairProposal> {
  if (!evidence.length) {
    return productionError("invalid_input", "at_least_one_evidence_required", {
      recoverable: false,
    });
  }

  if (!plan) {
    return productionError("invalid_input", "plan_required", { recoverable: false });
  }

  if (!budgetView) {
    return productionError("invalid_input", "budget_view_required", { recoverable: false });
  }

  if (!Number.isInteger(attempt) || attempt < 1) {
    return productionError("invalid_input", "attempt_must_be_positive_integer", {
      recoverable: false,
    });
  }

  // 自动修复轮次上限：`attempt` 超过它就停止自动修复，交人工。
  // 注意 `RepairProposalSchema` 自身允许到 10，本函数更严。
  const MAX_ATTEMPTS = 3;
  if (attempt > MAX_ATTEMPTS) {
    return productionError("out_of_range", `repair_attempt_exhausted_max_${MAX_ATTEMPTS}`, {
      recoverable: false,
      details: { attempt, maxAttempts: MAX_ATTEMPTS },
    });
  }

  // 分类所有证据；pass 的在 classifyEvidence 里返回 null，被过滤掉。
  const defects: ClassifiedDefect[] = [];
  for (const ev of evidence) {
    const classified = classifyEvidence(ev, plan);
    if (classified) defects.push(classified);
  }

  // 一条可修缺陷都没有（全是 pass）：不是错误数据，但没什么可提议的，按入参不合法返回。
  if (defects.length === 0) {
    return productionError("invalid_input", "no_repairable_defects_found", {
      recoverable: false,
    });
  }

  // CTA/叠加层专项优先于其他缺陷：只要有一条命中就整体按叠加层修，其他缺陷本轮不提。
  const hasCtaOnly = evidence.some((ev) => isCtaOnlyChange(ev, plan));
  if (hasCtaOnly) {
    // 影响面写成计划的全部交付物：叠加层改动可能出现在任一交付物上。
    const affectedDeliverableIds = plan.deliverables?.map((d) => d.id) ?? [];

    return productionOk({
      proposalId: makeProposalId(),
      reason: "CTA text or overlay-only change — no video regeneration needed",
      evidenceIds: evidence.map((e) => e.evidenceId),
      affected: {
        shotIds: [],
        anchorIds: [],
        groupIds: [],
        deliverableIds: affectedDeliverableIds,
      },
      proposedChanges: [
        {
          target: "timeline",
          field: "overlays",
          description: "Update CTA overlay layer text — zero video provider calls",
        },
      ],
      // 只改叠加层：不生成视频、不花生成额度，预算按 0 记。
      regeneration: {
        needed: false,
      },
      budget: {
        status: "within_authorization",
        unknownAmount: false,
        estimateMinor: 0,
        currency: budgetView.currency ?? undefined,
      },
      attempt,
    });
  }

  // 重下载专项：网络/下载类失败按「已有产物还在，只是没取回来」处理，不重生成。
  const hasDownloadFailure = evidence.some((ev) => isDownloadFailure(ev));
  if (hasDownloadFailure) {
    const downloadEv = evidence.find((ev) => isDownloadFailure(ev));
    return productionOk({
      proposalId: makeProposalId(),
      reason: "Download or network failure — redownload only",
      evidenceIds: evidence.map((e) => e.evidenceId),
      affected: {
        shotIds: [],
        anchorIds: [],
        groupIds: [],
        deliverableIds: [],
      },
      proposedChanges: [
        {
          target: "materials",
          description: downloadEv?.reason ?? "Redownload media from provider",
        },
      ],
      regeneration: {
        needed: false,
        mode: "reference",
        instruction: "Retry download from same source URL",
      },
      budget: {
        status: "within_authorization",
        unknownAmount: false,
        estimateMinor: 0,
        currency: budgetView.currency ?? undefined,
      },
      attempt,
    });
  }

  // 合并各类缺陷圈定的对象 id 并去重；顺序按证据出现顺序，便于人工核对。
  const allShotIds = [...new Set(defects.flatMap((d) => d.affectedShotIds))];
  const allAnchorIds = [...new Set(defects.flatMap((d) => d.affectedAnchorIds))];
  const allGroupIds = [...new Set(defects.flatMap((d) => d.affectedGroupIds))];
  const allDeliverableIds = [...new Set(defects.flatMap((d) => d.affectedDeliverableIds))];

  // 是否需要生成类动作：只要有一条缺陷归到 regeneration 就要动生成。
  const needsRegeneration = defects.some((d) => d.defectClass === "regeneration");
  const needsAnchorFix = defects.some((d) => d.target === "anchor");
  const needsMaterialFix = defects.some((d) => d.defectClass === "material");
  const needsAudioFix = defects.some((d) => d.defectClass === "audio");
  const needsTimelineFix = defects.some(
    (d) => d.defectClass === "edit" || d.defectClass === "composite",
  );

  // 变更条目按「目标 + 字段」去重，保留证据顺序里第一次出现的描述。
  const proposedChanges: RepairProposal["proposedChanges"] = [];
  for (const defect of defects) {
    const alreadyHas = proposedChanges.some(
      (pc) => pc.target === defect.target && pc.field === defect.field,
    );
    if (!alreadyHas) {
      proposedChanges.push({
        target: defect.target,
        field: defect.field,
        description: defect.description,
      });
    }
  }

  // 重生成模式：有锚点修复需求就用 reference（换参考图重生）；否则按受影响镜头数选 edit；
  // 镜头多时选 first_last 只重生成首尾帧再插值。注意当前分类路径不填 shotIds，
  // 所以 first_last 分支实际不可达（见 findings）。
  let regenMode: RepairProposal["regeneration"]["mode"] = undefined;
  let regenInstruction: string | undefined;

  if (needsRegeneration) {
    if (needsAnchorFix) {
      regenMode = "reference";
      regenInstruction = "Regenerate with corrected anchor references to prevent identity drift";
    } else if (allShotIds.length <= 2) {
      regenMode = "edit";
      regenInstruction = "Regenerate affected shots with corrected parameters";
    } else {
      regenMode = "first_last";
      regenInstruction = "Regenerate first and last frames for consistency, then interpolate";
    }
  }

  // 预算估算：不重生成（只改时间线/音频/素材）按已授权且估算 0 处理；
  // 要重生成的一律 requires_approval，不给估算金额（undefined 表示未估，不是 0）。
  const willRegen = needsRegeneration;
  const isMinor = !willRegen && (needsTimelineFix || needsAudioFix || needsMaterialFix);

  return productionOk({
    proposalId: makeProposalId(),
    reason: defects.map((d) => d.description).join("; "),
    evidenceIds: evidence.map((e) => e.evidenceId),
    affected: {
      shotIds: allShotIds,
      anchorIds: allAnchorIds,
      groupIds: allGroupIds,
      deliverableIds: allDeliverableIds,
    },
    proposedChanges,
    regeneration: {
      needed: willRegen,
      mode: regenMode,
      instruction: regenInstruction,
    },
    budget: {
      status: isMinor ? "within_authorization" : "requires_approval",
      unknownAmount: budgetView.hasUnknownAmount,
      estimateMinor: isMinor ? 0 : undefined,
      currency: budgetView.currency ?? undefined,
    },
    attempt,
  });
}
