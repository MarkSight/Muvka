/**
 * 定义生成媒体的质量证据、汇总判定和有界修复提案。
 * 质量结论必须关联确切候选媒体，缺少证据时不能通过交付门禁。
 */
import { z } from "zod";
import { PlanIdSchema, productionError, productionOk } from "./creativePlan.js";
import type { ProductionResult } from "./creativePlan.js";

/**
 * QE — 质量证据与有界修复提案，见 `docs/backlogs/2026-09-06-unified-creation/contracts.md` §QE。
 *
 * G 负责产出证据，E 消费判定，E/D 消费提案。生成任务或普通载荷只能引用证据，不能预填 verdict；
 * 检查为空或不可用时保持 `uncertain`，不能变成 `pass`。
 */

/** 质量检查只能通过、失败或因证据不足而不确定。 */
export const QualityVerdictSchema = z.enum(["pass", "fail", "uncertain"]);
/** 质量检查的最终判定；uncertain 不等于 pass。 */
export type QualityVerdict = z.infer<typeof QualityVerdictSchema>;

/** 计划或策略可要求的质量检查类别。 */
export const QualityCheckKindSchema = z.enum([
  "technical",
  "identity",
  "fact",
  "audio",
  "timeline",
]);
/** 质量检查类别，与计划中的单项要求对应。 */
export type QualityCheckKind = z.infer<typeof QualityCheckKindSchema>;

/** 质量检查使用的媒体时间区间；结束时间不得早于开始时间。 */
export const QualityTimeRangeSchema = z
  .object({
    /** 区间起点，单位 ms。 */
    startMs: z.number().int().nonnegative(),
    /** 区间终点，单位 ms，可等于起点。 */
    endMs: z.number().int().nonnegative(),
  })
  .strict()
  .refine(({ startMs, endMs }) => endMs >= startMs, { message: "timeRange end before start" });
/** 按毫秒表示的媒体时间范围。 */
export type QualityTimeRange = z.infer<typeof QualityTimeRangeSchema>;

/** 与具体候选媒体、计划、策略和检查器版本绑定的质量证据。 */
export const QualityEvidenceSchema = z
  .object({
    evidenceId: PlanIdSchema,
    /** 判定所针对的确切候选媒体；用 candidateHash 固定版本，不依赖可变 URL。 */
    candidateId: PlanIdSchema,
    /** 候选媒体正文的内容哈希。 */
    candidateHash: z.string().min(1).max(256),
    planRef: z
      .object({ planId: PlanIdSchema, planVersion: z.number().int().nonnegative() })
      .strict(),
    policy: z
      .object({ policyId: PlanIdSchema, policyVersion: z.number().int().positive() })
      .strict(),
    checker: z
      .object({
        checkerId: z.string().min(1).max(200),
        checkerVersion: z.number().int().positive(),
      })
      .strict(),
    kind: QualityCheckKindSchema,
    /** 判定覆盖的媒体时间区间，起止都按毫秒记。 */
    timeRanges: z.array(QualityTimeRangeSchema).max(1000).default([]),
    verdict: QualityVerdictSchema,
    /** 人或机器可读的判定依据；每种 verdict 都必须说明原因。 */
    reason: z.string().min(1).max(4000),
    /** 本次判定使用的锚点或资产版本哈希。 */
    referenceHashes: z.array(z.string().min(1).max(256)).max(100).default([]),
    /** 检查器报告的粗粒度置信度，不是校准概率；null 表示未提供。 */
    confidence: z.enum(["low", "medium", "high"]).nullable().default(null),
    /** 证据采集时间，单位 ms。 */
    capturedAtMs: z.number().int().nonnegative(),
  })
  .strict();
/** 已绑定到确定候选媒体和规则版本的检查结果。 */
export type QualityEvidence = z.infer<typeof QualityEvidenceSchema>;

/** 校验证据结构；失败返回 invalid_input，并最多附带 20 条校验问题。 */
export function validateQualityEvidence(input: unknown): ProductionResult<QualityEvidence> {
  const parsed = QualityEvidenceSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "quality evidence schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}

/**
 * 汇总证据为单一判定：任一 `fail` 即失败；非空且全部 `pass` 才通过。
 * 空证据、不可用检查器或任一未知结果均为 `uncertain`，不确定不能升级为通过。
 */
export function resolveQualityVerdict(evidences: readonly QualityEvidence[]): QualityVerdict {
  if (evidences.length === 0) return "uncertain";
  let sawUncertain = false;
  for (const evidence of evidences) {
    if (evidence.verdict === "fail") return "fail";
    if (evidence.verdict === "uncertain") sawUncertain = true;
  }
  return sawUncertain ? "uncertain" : "pass";
}

/**
 * 判断证据能否支持交付门禁通过：每个必需类别都须有匹配候选哈希且汇总为 `pass` 的证据。
 */
export function canGatePassOnEvidence(options: {
  evidences: readonly QualityEvidence[];
  requiredKinds: readonly QualityCheckKind[];
  candidateHash: string;
}): boolean {
  const { evidences, requiredKinds, candidateHash } = options;
  // 无证据或无必需检查项都不能构成 pass：gate 必须有真实证据与明确要求。
  if (evidences.length === 0 || requiredKinds.length === 0) return false;
  const byKind = new Map<QualityCheckKind, QualityEvidence[]>();
  for (const evidence of evidences) {
    if (evidence.candidateHash !== candidateHash) continue;
    const bucket = byKind.get(evidence.kind) ?? [];
    bucket.push(evidence);
    byKind.set(evidence.kind, bucket);
  }
  return requiredKinds.every((kind) => {
    const bucket = byKind.get(kind);
    if (!bucket || bucket.length === 0) return false;
    return resolveQualityVerdict(bucket) === "pass";
  });
}

// ── 修复提案：单次、具体且可审计的生产决策 ──────────────────────────────────

/** 修复提案可作用的计划、素材或生成结果类别。 */
export const RepairChangeTargetSchema = z.enum([
  "plan",
  "anchor",
  "materials",
  "timeline",
  "prompt",
  "regenerate",
]);
/** 修复提案的目标类别。 */
export type RepairChangeTarget = z.infer<typeof RepairChangeTargetSchema>;

/** 将质量证据和有限范围的建议变更绑定，供执行层授权。 */
export const RepairProposalSchema = z
  .object({
    proposalId: PlanIdSchema,
    reason: z.string().min(1).max(4000),
    evidenceIds: z.array(PlanIdSchema).max(100).default([]),
    affected: z
      .object({
        shotIds: z.array(PlanIdSchema).max(200).default([]),
        groupIds: z.array(PlanIdSchema).max(200).default([]),
        anchorIds: z.array(PlanIdSchema).max(200).default([]),
        deliverableIds: z.array(PlanIdSchema).max(200).default([]),
      })
      .strict()
      .default({}),
    proposedChanges: z
      .array(
        z
          .object({
            target: RepairChangeTargetSchema,
            field: z.string().min(1).max(200).optional(),
            description: z.string().min(1).max(2000),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    regeneration: z
      .object({
        needed: z.boolean(),
        /** 只列修复可提议的 7 种模式，不含 `fl2va`、`ref2va` 两个部署子模式。 */
        mode: z
          .enum(["text", "first", "last", "first_last", "reference", "edit", "extend"])
          .optional(),
        instruction: z.string().max(4000).optional(),
      })
      .strict(),
    /** 预算估算状态；unknown 金额不等于零，也不能按免费处理。 */
    budget: z
      .object({
        status: z.enum(["within_authorization", "requires_approval", "unknown"]),
        /** 估算金额的最小货币单位；未知时省略。 */
        estimateMinor: z.number().int().nonnegative().optional(),
        currency: z.string().min(3).max(8).optional(),
        /** true 表示估算中至少一项金额未知。 */
        unknownAmount: z.boolean().default(false),
      })
      .strict(),
    /** 从 1 开始的修复轮次，最大 10；自动修复轮数由调用方策略进一步限制。 */
    attempt: z.number().int().positive().max(10),
  })
  .strict()
  .refine(
    ({ regeneration, affected }) => {
      if (!regeneration.needed) return true;
      return affected.groupIds.length > 0 || affected.shotIds.length > 0;
    },
    { message: "regeneration proposal must name affected groups or shots" },
  )
  .refine(({ budget }) => budget.status !== "unknown" || budget.unknownAmount, {
    message: "unknown budget status must set unknownAmount",
  });
/** 可授权的修复提案；需要重新生成时必须指出受影响的组或镜头。 */
export type RepairProposal = z.infer<typeof RepairProposalSchema>;

/** 校验修复提案；失败返回 invalid_input，并最多附带 20 条校验问题。 */
export function validateRepairProposal(input: unknown): ProductionResult<RepairProposal> {
  const parsed = RepairProposalSchema.safeParse(input);
  if (!parsed.success) {
    return productionError("invalid_input", "repair proposal schema validation failed", {
      details: { issues: parsed.error.issues.slice(0, 20).map((i) => i.message) },
    });
  }
  return productionOk(parsed.data);
}
