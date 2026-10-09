/**
 * 连续性准入的唯一服务端判据：把 `auditEpisodeContinuity` 的审计结果按分集的 `continuityEnforcement`
 * 折算成 `ready` / `requires_confirmation` / `blocked` / `unavailable` 与稳定错误码。
 *
 * 数据通道：`scriptEpisodes.continuityEnforcement` 与审计输入 → `continuityAudit` → 本模块 →
 * 页面、Agent 工具、批量与宣传入口的生成前置检查。
 * 不变量：只读且幂等，不改库、不创建任务、不重新推导任何视觉规则——强制等级只作用在审计自己带的
 * `deterministic`/`unverifiable` 标签上。调用方必须在普通任务入口策略之后、`createOrReuseActive`
 * 之前调用它，否则会出现「先建任务后拦截」的空跑。
 * 拒绝的可见后果：页面与 Agent 拿 `decision` + `errorCode` 展示原因与处置建议，任务不创建；
 * `requires_confirmation` 时用户显式传 `confirmed: true` 才放行，`blocked` 时确认也不能绕过。
 *
 * @see docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md（D-016、D-017）
 */
import { type MarkArtLandDb, scriptEpisodes } from "@markartland/db";
import {
  type ContinuityAck,
  ContinuityAckSchema,
  type ContinuityAdmissionResult,
  ContinuityAdmissionResultSchema,
  type ContinuityAuditResult,
  ContinuityEnforcement,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity, fingerprintContinuityAudit } from "./continuityAudit";
import { type DomainResult, domainFailure, domainSuccess } from "./dataObjects/contracts";

/** 准入输入：分集定位 + 用户是否已确认；`confirmed` 缺省为 false，只接受真布尔值（不接受字符串）。 */
const ContinuityAdmissionInputSchema = z
  .object({
    projectId: z.string().trim().min(1),
    episodeId: z.string().trim().min(1),
    confirmed: z.boolean().optional().default(false),
  })
  .strict();

/** {@link admitEpisodeContinuity} 的入参类型；`confirmed` 可省略。 */
export type ContinuityAdmissionInput = z.input<typeof ContinuityAdmissionInputSchema>;

/**
 * 判定某个分集当前能否开始生成。
 *
 * 判据按强制等级分叉（`deterministic` 的 `blocked` 项是唯一不可确认掉的项）：
 * - `off`：仅审计 `pass` 直接给 `ready`；其余状态不硬阻断，但要用户确认；
 *   读模型 `unavailable` 永远不给 `ready`。
 * - `warn`：确定性阻断与全部不可验证项都要求 `confirmed`；未确认则 `requires_confirmation`。
 * - `block_deterministic`：带 `deterministic` 标签的 `blocked` 项直接 `blocked`，确认也绕不过；
 *   只剩不可验证项时仍走确认，而不是算通过。
 *
 * 不回写审计结果、不改变分集设置；同一输入重复调用结果一致。
 */
export function admitEpisodeContinuity(
  db: MarkArtLandDb,
  input: ContinuityAdmissionInput,
): DomainResult<ContinuityAdmissionResult> {
  const parsed = ContinuityAdmissionInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid continuity admission input", {
      details: parsed.error.flatten(),
    });
  }

  const { projectId, episodeId, confirmed } = parsed.data;
  const audit = auditEpisodeContinuity(db, { projectId, episodeId });
  // 读模型不可用单独一档：`requiresConfirmation` 固定 false（没有确认放行的路径），
  // 界面文案也写明「不视为通过」。
  if (audit.status === "unavailable") {
    return admissionResult({
      decision: "unavailable",
      requiresConfirmation: false,
      errorCode: "continuity_unavailable",
      audit,
    });
  }

  let enforcement: z.infer<typeof ContinuityEnforcement>;
  let ack: ContinuityAck | null;
  try {
    // 强制等级按项目 + 分集定位，杜绝跨项目读到别人的设置；行不存在或不合法都走 operation_failed。
    const episode = db
      .select({
        enforcement: scriptEpisodes.continuityEnforcement,
        ack: scriptEpisodes.continuityAck,
      })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
      .get();
    const parsedEnforcement = ContinuityEnforcement.safeParse(episode?.enforcement);
    if (!parsedEnforcement.success) {
      return domainFailure("operation_failed", "Episode continuity enforcement is invalid");
    }
    enforcement = parsedEnforcement.data;
    // 确认记忆随行读出；存量坏值按「未确认」处理，不影响准入放行语义。
    const parsedAck = ContinuityAckSchema.safeParse(episode?.ack ?? null);
    ack = parsedAck.success ? parsedAck.data : null;
  } catch {
    // 读库失败与审计不可用同义：按不可用返回，并补一条合成审计项让界面有可展示的原因。
    return admissionResult({
      decision: "unavailable",
      requiresConfirmation: false,
      errorCode: "continuity_unavailable",
      audit: unavailableAudit(episodeId),
    });
  }

  // `off` 与 `pass` 是仅有的两种直接放行：`off` 下非 pass 的发现仍要走确认，不静默放过。
  if (enforcement === "off" || audit.status === "pass") {
    return admissionResult({
      decision: "ready",
      requiresConfirmation: false,
      errorCode: null,
      audit,
    });
  }

  // 只有 `deterministic` 的 `blocked` 项不可确认掉，且只有 `block_deterministic` 把它变成硬阻断。
  const deterministicBlock = hasDeterministicBlock(audit);
  if (enforcement === "block_deterministic" && deterministicBlock) {
    return admissionResult({
      decision: "blocked",
      requiresConfirmation: false,
      errorCode: "continuity_blocked",
      audit,
    });
  }

  // 确认记忆命中与显式 `confirmed: true` 同义：用户确认时的指纹与档位都和当前一致。
  // 指纹覆盖 finding 的增减与指向变化（见 `fingerprintContinuityAudit`），所以「出现新问题
  // 必须重新确认」仍然成立；`blocked` 分支在上面已经返回，确认记忆绕不过硬阻断。
  const ackMatches =
    ack !== null &&
    ack.enforcement === enforcement &&
    ack.fingerprint === fingerprintContinuityAudit(audit);
  if (confirmed || ackMatches) {
    return admissionResult({
      decision: "ready",
      requiresConfirmation: false,
      errorCode: null,
      audit,
    });
  }

  return admissionResult({
    decision: "requires_confirmation",
    requiresConfirmation: true,
    errorCode: "continuity_confirmation_required",
    audit,
  });
}

/**
 * 是否存在可证明的阻断项：`blocked` 且 determinism 为 `deterministic`。
 *
 * 没有 determinism 标签的项按「未证明」处理，因此只能要求确认，永远不会升级成硬阻断。
 */
function hasDeterministicBlock(audit: ContinuityAuditResult): boolean {
  return audit.items.some(
    (item) => item.status === "blocked" && item.determinism === "deterministic",
  );
}

/**
 * 合成一条「审计不可用」的审计结果，替代真实审计的返回值。
 *
 * 用于读库失败这一分支：让界面与 Agent 拿到和真实审计同形状的结构（一条 `unavailable` 项），
 * 而不是空结果被误当成通过。`reason`/`remediation` 是英文原文，在连续性面板的「技术细节」展开区
 * 原样展示。
 */
function unavailableAudit(episodeId: string): ContinuityAuditResult {
  return {
    episodeId,
    status: "unavailable",
    items: [
      {
        code: "continuity_audit_unavailable",
        status: "unavailable",
        episodeId,
        determinism: "unverifiable",
        object: { kind: "episode", id: episodeId },
        reason: "The deterministic continuity read model is unavailable.",
        remediation:
          "Retry after the episode data is available; do not treat this result as a pass.",
      },
    ],
  };
}

/**
 * 用共享 schema 归一化准入结果再包装成成功。
 *
 * 判别联合保证各决策与 `requiresConfirmation`/`errorCode` 的组合固定，这里包一层是为了让
 * 手写的字面量在出口处立刻过一遍校验，错组合在开发期就抛出来。
 */
function admissionResult(
  value: ContinuityAdmissionResult,
): DomainResult<ContinuityAdmissionResult> {
  return domainSuccess(ContinuityAdmissionResultSchema.parse(value));
}
