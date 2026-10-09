/**
 * 连续性审计与生成准入结果的共享契约，统一页面、Agent 和批量入口的错误语义。
 * 不可验证证据与确定性失败始终分开，避免把未知误报为通过。
 */
import { z } from "zod";

/** 剧集级连续性策略；遗留值缺失时由所属模块按 manual 解释。 */
export const ContinuityPolicy = z.enum(["manual", "none", "inherit_previous_output"]);
export type ContinuityPolicy = z.infer<typeof ContinuityPolicy>;

/** 确定性审计问题对生成准入的影响方式。 */
export const ContinuityEnforcement = z.enum(["off", "warn", "block_deterministic"]);
export type ContinuityEnforcement = z.infer<typeof ContinuityEnforcement>;

/**
 * 审计结果将未知证据与通过状态分开。
 * `unverifiable` 表示无法从规范化关系证明语义细节；`unavailable` 表示读取模型本身不可用。
 */
export const ContinuityAuditStatus = z.enum([
  "pass",
  "warning",
  "unverifiable",
  "blocked",
  "unavailable",
]);
export type ContinuityAuditStatus = z.infer<typeof ContinuityAuditStatus>;

/**
 * 确定性审计读取模型返回的稳定规则码。
 * 前一组描述关系和文件存在性，后一组对应视觉闭环设计中的失败语义；名称保持一致，供各入口直接透传。
 */
export const ContinuityAuditCode = z.enum([
  "continuity_missing_image",
  "continuity_cross_project_reference",
  "continuity_dangling_reference",
  "continuity_conflicting_binding",
  "continuity_predecessor_output_missing",
  "continuity_role_incompatible",
  "continuity_derived_asset_state_conflict",
  "continuity_weather_unverifiable",
  "continuity_time_unverifiable",
  "continuity_clothing_unverifiable",
  "continuity_injury_unverifiable",
  "continuity_audit_unavailable",
  "ambiguous_identity",
  "reference_unavailable",
  "reference_capacity_insufficient",
  "continuity_state_conflict",
  "continuity_stale",
  "visual_gate_confirmation_required",
  "candidate_visual_mismatch",
  "unverifiable_legacy",
]);
export type ContinuityAuditCode = z.infer<typeof ContinuityAuditCode>;

/**
 * 表示一条问题能否由规范化事实证明。
 * `deterministic` 是审计可验证的比较；`unverifiable` 表示缺少可信证据或需要人工确认。
 * 两类始终分开：准入策略可阻断确定性问题，但不可验证项仍须作为确认要求返回，不能算作通过。
 */
export const ContinuityAuditDeterminism = z.enum(["deterministic", "unverifiable"]);
export type ContinuityAuditDeterminism = z.infer<typeof ContinuityAuditDeterminism>;

/** 审计问题关联对象的类别。 */
export const ContinuityObjectKind = z.enum([
  "episode",
  "storyboard",
  "video_track",
  "asset",
  "derived_asset",
  "video_candidate",
  "reference",
]);
export type ContinuityObjectKind = z.infer<typeof ContinuityObjectKind>;

/** 一条可执行处理的审计问题；调用方使用显式 id 定位，不应解析 `reason`。 */
export const ContinuityAuditItemSchema = z.object({
  code: ContinuityAuditCode,
  status: ContinuityAuditStatus.exclude(["pass"]),
  episodeId: z.string().min(1),
  shotId: z.string().min(1).optional(),
  trackId: z.string().min(1).optional(),
  object: z
    .object({
      kind: ContinuityObjectKind,
      id: z.string().min(1),
    })
    .optional(),
  reason: z.string().min(1),
  remediation: z.string().min(1),
  /**
   * 问题的推导方式。审计始终产出此值；线上字段保持可选以兼容既有数据和外部夹具。
   * 缺失时按未证明处理，不能当作通过。
   */
  determinism: ContinuityAuditDeterminism.optional(),
  /**
   * 提供给 UI/Agent 的机器可读事实，如素材 id、语义角色、门禁状态和过期差值。
   * 不得包含文件路径、URL、token 或密钥。
   */
  details: z.record(z.unknown()).optional(),
});
/** 页面和 Agent 用 code/object 定位问题，并用 remediation 展示处置建议。 */
export type ContinuityAuditItem = z.infer<typeof ContinuityAuditItemSchema>;

/** 一个剧集的审计状态及其问题列表。 */
export const ContinuityAuditResultSchema = z.object({
  episodeId: z.string().min(1),
  status: ContinuityAuditStatus,
  items: z.array(ContinuityAuditItemSchema),
});
/** 汇总单集状态及明细；旧问题缺少可验证性标签时仍按未证明处理。 */
export type ContinuityAuditResult = z.infer<typeof ContinuityAuditResultSchema>;

/** 稳定的 API 错误码；路由负责映射为本地化消息和 HTTP 状态。 */
export const ContinuityErrorCode = z.enum([
  "continuity_blocked",
  "continuity_confirmation_required",
  "continuity_unavailable",
]);
export type ContinuityErrorCode = z.infer<typeof ContinuityErrorCode>;

/** 生成准入可就绪、待确认、阻断或不可用；待确认须与硬阻断区分。 */
export const ContinuityAdmissionDecision = z.enum([
  "ready",
  "requires_confirmation",
  "blocked",
  "unavailable",
]);
export type ContinuityAdmissionDecision = z.infer<typeof ContinuityAdmissionDecision>;

const ContinuityAdmissionBaseSchema = z.object({
  audit: ContinuityAuditResultSchema,
});

/**
 * 准入结果使用判别联合，避免页面、Agent 和批量入口的确认及错误语义各自漂移。
 */
export const ContinuityAdmissionResultSchema = z.discriminatedUnion("decision", [
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("ready"),
    requiresConfirmation: z.literal(false),
    errorCode: z.null(),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("requires_confirmation"),
    requiresConfirmation: z.literal(true),
    errorCode: z.literal("continuity_confirmation_required"),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("blocked"),
    requiresConfirmation: z.literal(false),
    errorCode: z.literal("continuity_blocked"),
  }),
  ContinuityAdmissionBaseSchema.extend({
    decision: z.literal("unavailable"),
    requiresConfirmation: z.literal(false),
    errorCode: z.literal("continuity_unavailable"),
  }),
]);
/** 各决策对应固定的确认标记与错误码组合；调用方可按 decision 安全分支。 */
export type ContinuityAdmissionResult = z.infer<typeof ContinuityAdmissionResultSchema>;

/**
 * 分集连贯性确认记忆：用户确认一次 warn 级警告后按分集落库。
 * `fingerprint` 是确认时审计 finding 的稳定哈希；finding 没变就不重复弹确认，
 * 出现新 finding 或 `enforcement` 变更后自然失效。硬阻断与读模型不可用不走此通道。
 */
export const ContinuityAckSchema = z.object({
  fingerprint: z.string().min(1),
  enforcement: ContinuityEnforcement,
  confirmedAt: z.number().int().positive(),
});
/** {@link ContinuityAckSchema} 的推断类型；存储在 `script_episodes.continuity_ack`。 */
export type ContinuityAck = z.infer<typeof ContinuityAckSchema>;
