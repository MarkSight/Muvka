/**
 * 交付门禁的评估编排器：把 ffprobe 探测、规格校验、已有视觉证据和人工要求汇总成一次 gate run。
 *
 * 数据流：`deliveryMediaProbe` + `deliverySpecPolicy` + 上游传入的视觉结果 → 本模块 →
 * `deliveryGateCommands` 落库（一次 run 加多条检查结果）。
 * 边界：不调用视觉模型，只消费既有的六个具名视觉结果；不决定创建与否，那是
 * `deliveryGateAssertion` 的职责。
 * 不变量：同一「候选 + 策略版本 + 源指纹」已有当前结果时直接复用，不重跑探测；
 * 所有检查结果在一个事务里写入，任一失败则整次不回写。
 * 失败语义：探测与规格失败本身不抛错，而是记成 `unchecked`/`fail` 检查项；
 * 只有输入非法与落库失败才返回 `DomainResult` 失败。
 */

import type { MarkArtLandDb } from "@markartland/db";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import {
  type DeliveryGateCheckSource,
  type DeliveryGateCheckStatus,
  type DeliveryGateRun,
  type DeliveryGateRunStatus,
  type DeliveryGateResult as PersistedDeliveryGateResult,
  type RecordDeliveryGateResultInput,
  createOrReuseDeliveryGateRun,
  listDeliveryGateResults,
  recordDeliveryGateResult,
  resolveDeliveryGate,
  setDeliveryGateRunStatus,
} from "./dataObjects/deliveryGateCommands";
import { type DeliveryMediaProbeResult, probeDeliveryMedia } from "./deliveryMediaProbe";
import {
  type DeliverySpecEvaluation,
  type DeliverySpecProfile,
  type DeliverySubtitleCue,
  evaluateDeliverySpec,
} from "./deliverySpecPolicy";
import type { FfmpegCommandRunner } from "./ffmpeg";
import type {
  DeliveryGateCheck,
  DeliveryGateCheckId,
  DeliveryGateResult as ExistingDeliveryGateResult,
} from "./workers";

/** 六个视觉检查项落库时的 ruleSource；键集合由 `satisfies` 锁死为全部 `DeliveryGateCheckId`。 */
const VISUAL_RULE_SOURCES = {
  anatomy: "delivery_gate_check.anatomy",
  temporal_consistency: "delivery_gate_check.temporal_consistency",
  object_continuity: "delivery_gate_check.object_continuity",
  text_integrity: "delivery_gate_check.text_integrity",
  material_integrity: "delivery_gate_check.material_integrity",
  physics: "delivery_gate_check.physics",
} as const satisfies Record<DeliveryGateCheckId, string>;

/** 全部需要视觉证据的检查项 id，顺序与 `VISUAL_RULE_SOURCES` 的键顺序一致。 */
export const DELIVERY_VISUAL_CHECK_IDS = Object.freeze(
  Object.keys(VISUAL_RULE_SOURCES) as DeliveryGateCheckId[],
);

/**
 * 上游视觉检查的可用性：只有 `available` 带结果；其余三种表示「没跑」「不确定」，
 * 会按 `unchecked` 记账，`reason` 透传到检查项的 detail。
 */
export type DeliveryVisualEvidence =
  | {
      availability: "available";
      result: ExistingDeliveryGateResult;
    }
  | {
      availability: "unavailable" | "unknown" | "not_completed";
      reason?: string;
    };

/**
 * 视觉证据的来源策略（D-502 / D-512）：
 * - `required`（缺省）：视觉判断由本次评估自己的六个具名结果提供，没有就记 `unchecked`；
 * - `inherited_from_source`：产物是源字节的确定性几何 / 编码变换，视觉判断继承自源候选，
 *   不再写六个视觉占位项，改由调用方给出 `source.selection` 检查。
 * 两种策略互斥：继承模式不接受 `visualEvidence`，`required` 不接受 `sourceSelection`，
 * 防止用源证据冒充视觉证据。
 */
export type DeliveryVisualPolicy = "required" | "inherited_from_source";

/** 源候选门证据的映射结果；`manual` 批准由调用方映射成 `pass` 并把审核人与理由写进 `actual`。 */
export interface DeliverySourceSelectionCheck {
  status: "pass" | "fail" | "unchecked";
  ruleSource: string;
  expected?: unknown;
  actual?: unknown;
  detail?: string;
}

/** 调用方要求人工评审的检查项；`checkId` 在单次评估内必须唯一。 */
export interface DeliveryManualRequirement {
  checkId: string;
  ruleSource: string;
  reason: string;
}

/** 评估一次的输入：候选身份、源媒体与四类证据来源。 */
export interface EvaluateAndRecordDeliveryGateInput {
  /** 候选种类与 id，和 `policyVersion`、`sourceFingerprint` 一起构成复用键。 */
  candidateKind: string;
  candidateId: string;
  /** 源素材指纹；变了就重跑，不允许沿用旧结果。 */
  sourceFingerprint: string;
  /** 待探测的媒体路径，宿主文件系统路径，由调用方保证可读。 */
  mediaPath: string;
  profile: DeliverySpecProfile;
  /** 字幕 cue 由字幕 owner 提供，不从 ffprobe 推断；缺省表示没有可校验的 cue。 */
  subtitleCues?: readonly DeliverySubtitleCue[] | null;
  /** 缺省 `required`；见 {@link DeliveryVisualPolicy}。 */
  visualPolicy?: DeliveryVisualPolicy;
  /** 仅 `visualPolicy = "inherited_from_source"` 时必填，落库为 `quality_evidence / source.selection`。 */
  sourceSelection?: DeliverySourceSelectionCheck;
  /** 缺省按「未完成」处理，六个视觉项全部记 `unchecked`；继承模式下不得提供。 */
  visualEvidence?: DeliveryVisualEvidence;
  manualRequirements?: readonly DeliveryManualRequirement[];
  /**
   * 探测超时与命令注入，测试用；不传则用 `deliveryMediaProbe` 的默认实现。
   * `measureLoudness` 缺省随规格走：规格里有集成响度或真峰值规则就实测，否则不测。
   */
  probe?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    runCommand?: FfmpegCommandRunner;
    measureLoudness?: boolean;
    loudnessTimeoutMs?: number;
  };
}

/** 评估结果：run 与全部检查，外加本次是否复用以及本次产生的证据。 */
export interface DeliveryGateEvaluationResult {
  run: DeliveryGateRun;
  results: PersistedDeliveryGateResult[];
  status: DeliveryGateRunStatus;
  policyVersion: string;
  sourceFingerprint: string;
  /** true 表示复用了已有 run，没有重跑探测与规格校验。 */
  reused: boolean;
  /** 复用路径上为 null；只有本次真正探测过才有值。 */
  probe: DeliveryMediaProbeResult | null;
  /** 复用路径上为 null；只有本次真正评估过才有值。 */
  spec: DeliverySpecEvaluation | null;
}

/** 一条待落库的检查；`checkSource` 与 `status` 是落库列，其余字段透传。 */
interface PlannedCheck extends RecordDeliveryGateResultInput {
  checkSource: DeliveryGateCheckSource;
  status: DeliveryGateCheckStatus;
}

/** 事务内任一写库失败时抛出，用 `failure` 把原始 DomainFailure 带回外层返回。 */
class EvaluationTransactionFailure extends Error {
  constructor(readonly failure: DomainFailure) {
    super(failure.message);
  }
}

/** 去空白后非空才返回成功，否则 `invalid_input`；错误消息带字段名便于定位。 */
function requiredText(value: string | undefined, label: string): DomainResult<string> {
  const normalized = value?.trim();
  return normalized
    ? domainSuccess(normalized)
    : domainFailure("invalid_input", `${label} is required`);
}

/** 校验人工要求：三项文本都非空、`checkId` 不重复；返回裁剪后的副本。 */
function validateManualRequirements(
  requirements: readonly DeliveryManualRequirement[],
): DomainResult<DeliveryManualRequirement[]> {
  const normalized: DeliveryManualRequirement[] = [];
  const ids = new Set<string>();
  for (const requirement of requirements) {
    const checkId = requiredText(requirement.checkId, "manualRequirements.checkId");
    if (!checkId.ok) return checkId;
    const ruleSource = requiredText(requirement.ruleSource, "manualRequirements.ruleSource");
    if (!ruleSource.ok) return ruleSource;
    const reason = requiredText(requirement.reason, "manualRequirements.reason");
    if (!reason.ok) return reason;
    if (ids.has(checkId.value)) {
      return domainFailure("invalid_input", "manualRequirements checkId values must be unique");
    }
    ids.add(checkId.value);
    normalized.push({ checkId: checkId.value, ruleSource: ruleSource.value, reason: reason.value });
  }
  return domainSuccess(normalized);
}

/** 探测可用性本身记一条检查：不可用或未知都记 `unchecked`，绝不记 pass。 */
function probeCompletenessCheck(probe: DeliveryMediaProbeResult): PlannedCheck {
  return {
    checkSource: "completeness",
    checkId: "media.probe",
    status: probe.status === "available" ? "pass" : "unchecked",
    ruleSource: "deliveryMediaProbe.status",
    expected: { status: "available" },
    actual:
      probe.status === "available"
        ? { status: probe.status, cached: probe.cached }
        : { status: probe.status, error: probe.error.code },
    detail: probe.status === "available" ? undefined : `media_probe_${probe.status}`,
  };
}

/** 规格校验结果原样转成待落库检查；`ruleSource` 已由 `deliverySpecPolicy` 标好来源字段。 */
function specChecks(evaluation: DeliverySpecEvaluation): PlannedCheck[] {
  return evaluation.checks.map((candidate) => ({
    checkSource: "spec",
    checkId: candidate.id,
    status: candidate.status,
    ruleSource: candidate.ruleSource,
    expected: candidate.expected,
    actual: candidate.actual,
    detail: candidate.detail,
  }));
}

/** 源候选门证据（继承模式）转成待落库检查。 */
function sourceSelectionCheck(selection: DeliverySourceSelectionCheck): PlannedCheck {
  return {
    checkSource: "quality_evidence",
    checkId: "source.selection",
    status: selection.status,
    ruleSource: selection.ruleSource,
    expected: selection.expected,
    actual: selection.actual,
    detail: selection.detail,
  };
}

/** 视觉证据不可用时的占位检查：记 `unchecked`，`reason` 作为 detail 保留给评审人。 */
function unavailableVisualCheck(
  id: DeliveryGateCheckId,
  evidence: Exclude<DeliveryVisualEvidence, { availability: "available" }>,
): PlannedCheck {
  return {
    checkSource: "visual",
    checkId: id,
    status: "unchecked",
    ruleSource: VISUAL_RULE_SOURCES[id],
    expected: { status: "pass" },
    actual: { availability: evidence.availability },
    detail: evidence.reason?.trim() || `visual_${evidence.availability}`,
  };
}

/**
 * 视觉证据可用时按检查项转写：`uncertain` 升级成 `manual` 交人工判断。
 *
 * 同一 id 的结果必须恰好一条，零条或重复都记 `manual` 并写 detail，
 * 因为证据自相矛盾时不能替评审人做选择。
 */
function availableVisualCheck(
  id: DeliveryGateCheckId,
  candidates: readonly DeliveryGateCheck[],
): PlannedCheck {
  if (candidates.length !== 1) {
    return {
      checkSource: "visual",
      checkId: id,
      status: "manual",
      ruleSource: VISUAL_RULE_SOURCES[id],
      expected: { exactlyOneNamedResult: true, status: "pass" },
      actual: { resultCount: candidates.length },
      detail: candidates.length === 0 ? "visual_result_missing" : "visual_result_duplicated",
    };
  }
  const candidate = candidates[0];
  if (!candidate) throw new Error("visual_check_index_invariant");
  return {
    checkSource: "visual",
    checkId: id,
    status: candidate.status === "uncertain" ? "manual" : candidate.status,
    ruleSource: VISUAL_RULE_SOURCES[id],
    expected: { status: "pass" },
    actual: {
      status: candidate.status,
      evidenceFrames: candidate.evidenceFrames,
    },
    detail: candidate.status === "uncertain" ? "visual_result_uncertain" : undefined,
  };
}

/**
 * 把上游视觉结果适配成六个具名检查项。
 *
 * 证据缺失时整组记 `unchecked` 并返回手动评审理由。证据可用但整体 gate 为 `fail`
 * 而没有任何单项 fail 时，补一条 `visual-gate-outcome`，避免「整体失败但看不出去哪失败」。
 * 返回的 `manualReason` 非空表示需要人工确认。
 */
export function adaptExistingDeliveryVisualChecks(evidence: DeliveryVisualEvidence | undefined): {
  checks: PlannedCheck[];
  manualReason: string | null;
} {
  if (!evidence || evidence.availability !== "available") {
    const unavailable = evidence ?? { availability: "not_completed" as const };
    return {
      checks: DELIVERY_VISUAL_CHECK_IDS.map((id) => unavailableVisualCheck(id, unavailable)),
      manualReason: unavailable.reason?.trim() || `visual_${unavailable.availability}`,
    };
  }

  const checks = DELIVERY_VISUAL_CHECK_IDS.map((id) =>
    availableVisualCheck(
      id,
      evidence.result.checks.filter((candidate) => candidate.id === id),
    ),
  );
  const hasFail = checks.some((candidate) => candidate.status === "fail");
  if (evidence.result.gate === "fail" && !hasFail) {
    checks.push({
      checkSource: "manual",
      checkId: "visual-gate-outcome",
      status: "fail",
      ruleSource: "delivery_gate_check.outcome",
      expected: { gate: "pass" },
      actual: { gate: evidence.result.gate, reason: evidence.result.reason ?? null },
      detail: evidence.result.reason ?? "visual_gate_failed",
    });
  }
  return {
    checks,
    manualReason:
      evidence.result.gate === "manual" || checks.some((candidate) => candidate.status === "manual")
        ? "visual_result_requires_review"
        : null,
  };
}

/** 调用方要求的人工检查项，加上视觉结果要求评审时补的 `visual-review`（已要求则不重复）。 */
function manualChecks(
  visualManualReason: string | null,
  requirements: readonly DeliveryManualRequirement[],
): PlannedCheck[] {
  const checks: PlannedCheck[] = requirements.map((requirement) => ({
    checkSource: "manual",
    checkId: requirement.checkId,
    status: "manual",
    ruleSource: requirement.ruleSource,
    expected: { reviewRequired: false },
    actual: { reviewRequired: true, reason: requirement.reason },
    detail: requirement.reason,
  }));
  if (visualManualReason && !requirements.some(({ checkId }) => checkId === "visual-review")) {
    checks.push({
      checkSource: "manual",
      checkId: "visual-review",
      status: "manual",
      ruleSource: "deliveryGateEvaluator.visual",
      expected: { reviewRequired: false },
      actual: { reviewRequired: true, reason: visualManualReason },
      detail: visualManualReason,
    });
  }
  return checks;
}

/**
 * run 状态聚合：任一 fail → `fail`；全部 pass → `pass`；其余（含 manual、unchecked）→ `unchecked`。
 * `manual` 故意的落点是 `unchecked`，因为人工批准由 `deliveryGateAssertion` 判定，不在这一层放行。
 */
function aggregateRunStatus(checks: readonly PlannedCheck[]): "pass" | "fail" | "unchecked" {
  if (checks.some((candidate) => candidate.status === "fail")) return "fail";
  if (checks.some((candidate) => candidate.status !== "pass")) return "unchecked";
  return "pass";
}

/** 复用路径的返回值：`probe`/`spec` 为 null，表示本次没有重新取证。 */
function reusedResult(
  run: DeliveryGateRun,
  results: PersistedDeliveryGateResult[],
  status: DeliveryGateRunStatus,
  input: EvaluateAndRecordDeliveryGateInput,
): DomainResult<DeliveryGateEvaluationResult> {
  return domainSuccess(
    {
      run,
      results,
      status,
      policyVersion: input.profile.version.trim(),
      sourceFingerprint: input.sourceFingerprint.trim(),
      reused: true,
      probe: null,
      spec: null,
    },
    [],
    { reused: true },
  );
}

/**
 * 评估并落库一次交付门禁。
 *
 * 适配范围仅限确定性证据：本适配器不调用视觉模型，只消费既有的六个具名视觉结果（或继承模式下调用方给出的源候选门证据），
 * 所有检查都经 `deliveryGateCommands` 落库。已有当前结果（或 stale 但策略版本与源指纹
 * 都一致）时直接复用，返回 `reused: true`。写入在一个事务内完成，中途失败不留下半套结果。
 */
export async function evaluateAndRecordDeliveryGate(
  db: MarkArtLandDb,
  context: OperationContext,
  input: EvaluateAndRecordDeliveryGateInput,
): Promise<DomainResult<DeliveryGateEvaluationResult>> {
  const profileId = requiredText(input.profile.id, "profile.id");
  if (!profileId.ok) return profileId;
  const policyVersion = requiredText(input.profile.version, "profile.version");
  if (!policyVersion.ok) return policyVersion;
  const normalizedManual = validateManualRequirements(input.manualRequirements ?? []);
  if (!normalizedManual.ok) return normalizedManual;
  const inherited = (input.visualPolicy ?? "required") === "inherited_from_source";
  if (inherited && !input.sourceSelection) {
    return domainFailure(
      "invalid_input",
      "sourceSelection is required when visual evidence is inherited",
    );
  }
  if (inherited && input.visualEvidence) {
    return domainFailure(
      "invalid_input",
      "visualEvidence cannot be combined with inherited_from_source",
    );
  }
  if (!inherited && input.sourceSelection) {
    return domainFailure(
      "invalid_input",
      "sourceSelection requires visualPolicy inherited_from_source",
    );
  }

  const applicability = {
    candidateKind: input.candidateKind,
    candidateId: input.candidateId,
    policyVersion: policyVersion.value,
    sourceFingerprint: input.sourceFingerprint,
  };
  // `pending` 不算已有结论，要继续跑到出结果；stale 但策略版本与源指纹都没变时，
  // 说明 stale 来自别的维度（例如生命周期），沿用旧结论而不重跑探测。
  const existing = resolveDeliveryGate(db, context, applicability);
  if (!existing.ok) return existing;
  if (existing.value.applicability === "current" && existing.value.status !== "pending") {
    return reusedResult(existing.value.run, existing.value.results, existing.value.status, input);
  }
  if (
    existing.value.applicability === "stale" &&
    existing.value.run.policyVersion === policyVersion.value &&
    existing.value.run.sourceFingerprint === input.sourceFingerprint.trim()
  ) {
    return reusedResult(existing.value.run, existing.value.results, "stale", input);
  }

  const created = createOrReuseDeliveryGateRun(db, context, applicability);
  if (!created.ok) return created;
  const audioRule = input.profile.audio;
  const probe = await probeDeliveryMedia({
    mediaPath: input.mediaPath,
    sourceFingerprint: input.sourceFingerprint,
    measureLoudness: Boolean(audioRule?.integratedLufs || audioRule?.truePeak),
    ...input.probe,
  });
  const spec = evaluateDeliverySpec({
    profile: { ...input.profile, id: profileId.value, version: policyVersion.value },
    probe,
    subtitleCues: input.subtitleCues,
  });
  const visual =
    inherited && input.sourceSelection
      ? { checks: [sourceSelectionCheck(input.sourceSelection)], manualReason: null }
      : adaptExistingDeliveryVisualChecks(input.visualEvidence);
  const planned = [
    probeCompletenessCheck(probe),
    ...specChecks(spec),
    ...visual.checks,
    ...manualChecks(visual.manualReason, normalizedManual.value),
  ];
  const status = aggregateRunStatus(planned);

  // 一次事务写全套检查与 run 状态：任何一步失败都回滚，避免出现「run 已更新但检查不全」。
  try {
    return db.transaction((tx) => {
      const transactionalDb = tx;
      for (const check of planned) {
        const recorded = recordDeliveryGateResult(
          transactionalDb,
          context,
          created.value.id,
          check,
        );
        if (!recorded.ok) throw new EvaluationTransactionFailure(recorded);
      }
      const updated = setDeliveryGateRunStatus(transactionalDb, context, created.value.id, status);
      if (!updated.ok) throw new EvaluationTransactionFailure(updated);
      const results = listDeliveryGateResults(transactionalDb, context, created.value.id);
      if (!results.ok) throw new EvaluationTransactionFailure(results);
      return domainSuccess(
        {
          run: updated.value,
          results: results.value,
          status,
          policyVersion: policyVersion.value,
          sourceFingerprint: input.sourceFingerprint.trim(),
          reused: created.reused === true,
          probe,
          spec,
        },
        [],
        { reused: created.reused },
      );
    });
  } catch (error) {
    // 写库失败按原始 DomainFailure 返回；其他异常（如事务本身出错）折成 operation_failed。
    if (error instanceof EvaluationTransactionFailure) return error.failure;
    return domainFailure("operation_failed", "Delivery gate evaluation could not be persisted");
  }
}
