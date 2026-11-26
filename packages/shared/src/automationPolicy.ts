/**
 * 自动生产策略：生成完成后不再逐项等待人工确认，由确定性的宿主策略自动完成
 * 候选采用、关键帧批准、连续性确认、生产决策与交付评审；人工审阅降级为事后可选动作。
 *
 * 边界：本模块只有可序列化的策略数据与纯函数，不读库、不读环境变量、不执行副作用。
 * 读写在 `apps/web/src/lib/server/automationPolicy.ts`（`settings` 表的 `automation_policy` 一行）。
 *
 * 为什么放在 shared：页面、Agent、worker 与任务入口都要按同一份策略判断「能不能自动做」，
 * 任何一处各自推导都会让自动与人工两种语义漂移。
 *
 * 不变量：
 *   1. `mode: "review"` 时所有门恢复旧的人工确认语义，策略不得产生任何自动动作；
 *   2. 硬失败（视觉门 `fail`、连续性 `blocked`/`unavailable`）永远不能靠策略放行；
 *   3. 自动决定必须带固定执行者身份 {@link AUTOMATION_ACTOR_ID} 与可读理由，便于事后审计与撤销；
 *   4. 策略版本号进入留痕理由，改版后旧记录仍可解释。
 */

import { z } from "zod";

/**
 * 策略版本：写进每一条自动决定的 `reason`，也作为设置行内容的一部分。
 * 改判据时递增，旧记录仍按旧版本解释。
 */
export const AUTOMATION_POLICY_VERSION = "auto-production-v1";

/**
 * 自动决定的固定执行者身份。
 *
 * 它写进候选门证据的 `reviewerId`、生产事件 `actor`、连续性确认的 actor 与任务审计，
 * 让「这是策略自动做的」和「这是人点的」在所有既有读模型里都能区分开，不需要新增日志表。
 */
export const AUTOMATION_ACTOR_ID = "automation:auto-production";

/** 自动决定理由的统一前缀；后面的部分说明具体门与判据。 */
export const AUTOMATION_REASON_PREFIX = "auto-production";

/** 人工由自己逐项确认（旧行为）或由策略自动完成。 */
export const AutomationModeSchema = z.enum(["auto", "review"]);
/** 自动化模式：`auto` 全部门自动，`review` 恢复人工确认。 */
export type AutomationMode = z.infer<typeof AutomationModeSchema>;

/** 单个门的开关：`auto` 自动，`manual` 必须由人确认。 */
export const AutomationGateModeSchema = z.enum(["auto", "manual"]);
/** 单个门的自动化开关。 */
export type AutomationGateMode = z.infer<typeof AutomationGateModeSchema>;

/**
 * 可以自动化的门。每一项都对应代码里一个原本必须由人点击的停点：
 *
 * - `candidateAdoption`：图片 / 视频候选的采用（视觉门 `warn` / `unavailable` 时不再弹确认）；
 * - `keyframeApproval`：视频生成前的首尾帧关键帧批准；
 * - `continuityAck`：连续性准入的 `requires_confirmation`（视觉告警 / 身份变化）；
 * - `productionDecision`：生产运行待决事项（`decision_requested`）；
 * - `deliveryReview`：交付 / 导出前的评审门禁与人工门决定。
 */
export const AutomationGatesSchema = z
  .object({
    /** 候选采用：自动批准未硬失败的视觉门并采用。 */
    candidateAdoption: AutomationGateModeSchema.default("auto"),
    /** 关键帧批准：生成视频时自动批准本轨已采用的图片。 */
    keyframeApproval: AutomationGateModeSchema.default("auto"),
    /** 连续性确认：自动接受 warn 级连续性告警。 */
    continuityAck: AutomationGateModeSchema.default("auto"),
    /** 生产决策：自动用确定性默认答案回答待决事项。 */
    productionDecision: AutomationGateModeSchema.default("auto"),
    /** 交付评审：交付门没有人工评审记录时按媒体实测证据自动通过。 */
    deliveryReview: AutomationGateModeSchema.default("auto"),
  })
  .strict();

/** 各门自动化开关。 */
export type AutomationGates = z.infer<typeof AutomationGatesSchema>;

/** 所有门默认自动：这是产品默认值，也是「生成后无需人工确认」的承诺。 */
export const DEFAULT_AUTOMATION_GATES: AutomationGates = {
  candidateAdoption: "auto",
  keyframeApproval: "auto",
  continuityAck: "auto",
  productionDecision: "auto",
  deliveryReview: "auto",
};

/**
 * 候选采用的自动判据细节。
 *
 * `acceptProvisional` 为真时，视觉门 `warn`（有证据但没查完）与 `unavailable`（没有可用证据）
 * 也允许自动采用——它们是「没查出问题」，不是「查出了问题」。`fail` 永远不自动采用，
 * 而是交给自动修复 / 重生成或停在失败态。
 */
export const AutomationAdoptionSchema = z
  .object({
    /** 是否自动采用 provisional（warn / unavailable）结果；默认是。 */
    acceptProvisional: z.boolean().default(true),
    /** 是否采用没有连续性证据的旧候选；默认是。 */
    acceptLegacy: z.boolean().default(true),
    /** 单个目标一次最多自动采用多少个候选；只允许 1，多候选择优由重生成策略处理。 */
    maxAutoAdoptPerTarget: z.literal(1).default(1),
  })
  .strict();

/** 候选自动采用细节。 */
export type AutomationAdoption = z.infer<typeof AutomationAdoptionSchema>;

/** 生产运行失败后的自动修复预算；0 表示不自动修复，直接停在失败态。 */
export const AutomationRepairSchema = z
  .object({
    /** 同一操作连续自动修复的最大次数。 */
    maxRepairAttempts: z.number().int().min(0).max(5).default(1),
    /** 自动重新生成前是否复用同一提示词；默认复用。 */
    reusePrompt: z.boolean().default(true),
  })
  .strict();

/** 自动修复预算。 */
export type AutomationRepair = z.infer<typeof AutomationRepairSchema>;

/**
 * 完整自动生产策略。
 *
 * `mode` 是总开关；`review` 时忽略所有门开关，恢复逐项人工确认。
 * `gates` 允许在 `auto` 总模式下单独保留某个门为人工（例如只保留交付评审）。
 */
export const AutomationPolicySchema = z
  .object({
    /** 策略版本；读取时由 schema 补默认值，落库时原样保存。 */
    version: z.literal(AUTOMATION_POLICY_VERSION).default(AUTOMATION_POLICY_VERSION),
    /** 总开关：auto 自动生产，review 逐项人工确认（旧行为）。 */
    mode: AutomationModeSchema.default("auto"),
    /** 每个门的单独开关；总开关为 review 时全部不生效。 */
    gates: AutomationGatesSchema.default(DEFAULT_AUTOMATION_GATES),
    /** 候选自动采用判据。 */
    adoption: AutomationAdoptionSchema.default({
      acceptProvisional: true,
      acceptLegacy: true,
      maxAutoAdoptPerTarget: 1,
    }),
    /** 失败自动修复预算。 */
    repair: AutomationRepairSchema.default({ maxRepairAttempts: 1, reusePrompt: true }),
  })
  .strict();

/** 完整自动生产策略。 */
export type AutomationPolicy = z.infer<typeof AutomationPolicySchema>;

/** 逐项人工确认（兼容旧行为）；测试与显式关闭自动生产时使用。 */
export function reviewAutomationPolicy(): AutomationPolicy {
  return AutomationPolicySchema.parse({ mode: "review" });
}

/**
 * 产品默认策略：自动生产。
 *
 * `MUVKA_AUTOMATION_MODE=review` 可以整体回退到人工确认（部署级开关）；
 * 只接受这两个值，其它值按默认 auto 处理，不做隐式猜测。
 */
export function defaultAutomationPolicy(
  envMode: string | undefined = process.env.MUVKA_AUTOMATION_MODE,
): AutomationPolicy {
  return AutomationPolicySchema.parse({ mode: envMode === "review" ? "review" : "auto" });
}

/** 总开关是否为自动生产。 */
export function isAutomationActive(policy: AutomationPolicy): boolean {
  return policy.mode === "auto";
}

/**
 * 某个门在当前策略下是否自动。
 *
 * 总开关关掉时所有门都是人工；总开关打开时再看该门的独立开关。
 */
export function isGateAutomated(policy: AutomationPolicy, gate: keyof AutomationGates): boolean {
  return policy.mode === "auto" && policy.gates[gate] === "auto";
}

/**
 * 视觉门的四态之外还有两个「不能当通过」的状态；自动采用只接受 `pass` / `manual` /
 * `warn` / `unavailable` / `legacy_unverifiable`，`fail` 与指纹过期永远不自动采用。
 *
 * 这个函数只回答「策略是否允许」，不回答「证据是否满足」：`stale` 与 `fail` 由调用方在
 * 门证据上判断，二者优先级更高。
 */
export function policyAllowsCandidateAdoption(
  policy: AutomationPolicy,
  gate: {
    status: "pass" | "manual" | "warn" | "unavailable" | "fail" | "legacy_unverifiable";
    stale?: boolean;
  },
): boolean {
  if (!isGateAutomated(policy, "candidateAdoption")) return false;
  if (gate.status === "fail" || gate.stale === true) return false;
  if (gate.status === "legacy_unverifiable") return policy.adoption.acceptLegacy;
  if (gate.status === "warn" || gate.status === "unavailable") {
    return policy.adoption.acceptProvisional;
  }
  return true;
}

/**
 * 连续性准入的自动确认契约。
 *
 * 只对 `requires_confirmation`（warn 级告警）生效；`blocked` / `unavailable` 是确定性阻断，
 * 不产生确认。返回 null 表示这个门仍要由人确认。
 */
export function policyContinuityConfirmation(
  policy: AutomationPolicy,
): { confirmed: true; actor: string; reason: string } | null {
  if (!isGateAutomated(policy, "continuityAck")) return null;
  return {
    confirmed: true,
    actor: AUTOMATION_ACTOR_ID,
    reason: `${AUTOMATION_REASON_PREFIX}:${AUTOMATION_POLICY_VERSION}:continuity_ack`,
  };
}

/** 自动门决定写进证据的固定理由；`detail` 说明具体门与判据。 */
export function automationReason(detail: string): string {
  return `${AUTOMATION_REASON_PREFIX}:${AUTOMATION_POLICY_VERSION}:${detail}`;
}

/** 判断一条既有的门证据/确认是不是策略自动产生的（用于 UI 区分「自动」与「人工」）。 */
export function isAutomationActor(actor: string | null | undefined): boolean {
  return actor === AUTOMATION_ACTOR_ID;
}
