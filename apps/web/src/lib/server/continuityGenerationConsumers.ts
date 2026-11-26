/**
 * 生成入口的连续性准入适配层：页面 route、Agent 与 promo 批处理在创建任务前都调这里拿结论。
 *
 * 数据通道：`admitGenerationConsumer` → `admitContinuityGeneration`（判定全在那边，本模块只复用可归因确认）→
 * 调用方在 `TaskCenter` 之前按 `decision` 放行或拒绝。
 * 已接入：`assets/generate`、`storyboards/generate`、`tracks/generate` 三个页面 route、Agent 的
 * `createTask`、promo 批处理视频阶段的 `promoBatchOrchestrator.requirePromoTargetAdmission`。
 * 未接入的生成路径（如精修任务、promo 批处理的关键帧阶段）是否有意省略未核实；精修结果永远等用户选用，选用时过候选门。
 * 自动生产：策略 `continuityAck` 命中时，`requires_confirmation`（warn 级）由策略用固定自动化身份
 * 代替用户确认，并像用户确认一样保存目标级与分集级记忆；`blocked` / `unavailable` 绝不因策略放行。
 * 不变量：准入拒绝在成功结果里表达，确认写入失败返回领域错误；`errorCode` 只在 `decision === "ready"` 时为 `null`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入
 * 的调用形态。
 */
import type { MuvkaDb } from "@muvka/db";
import { policyContinuityConfirmation } from "@muvka/shared";
import { readAutomationPolicy } from "./automationPolicyStore";
import { fingerprintContinuityAudit } from "./continuityAudit";
import {
  type ContinuityGenerationAdmissionInput,
  admitContinuityGeneration,
} from "./continuityGenerationAdmission";
import { writeEpisodeContinuityAck } from "./dataObjects/continuityCommands";
import {
  continuityGenerationAckKey,
  readContinuityGenerationAck,
  writeContinuityGenerationAck,
} from "./dataObjects/continuityGenerationAckCommands";

/**
 * 给一个生成目标跑共享连续性准入，并把判定翻成调用方已在用的对外错误码。
 *
 * 错误码映射：`requires_confirmation` → `continuity_confirmation_required`，`blocked` →
 * `continuity_blocked`，`unavailable` → `continuity_unavailable`；`ready` 时 `errorCode` 为 `null`。
 * `value` 原样带上共享 admission 的事实（`details` 给 UI/Agent 展示，`confirmation.pending` 列出还缺的
 * 确认输入），外加 `audit`：目标所属分集的审计结果，目标不属于任何分集时为 `null`。
 * 未确认时只读；严格确认且放行时幂等保存目标级记忆，重启后仍可复用。同一风险命中仍重跑底层准入。
 * 自动生产策略命中 `continuityAck` 时，未确认的 `requires_confirmation` 改由策略的固定自动化身份
 * 确认（与用户确认走同一条严格契约），并把归因写进目标级记忆；分集级也需要确认时补写分集级记忆。
 * `blocked` / `unavailable` 不经过确认路径，策略对它们没有任何影响。
 */
export function admitGenerationConsumer(db: MuvkaDb, input: ContinuityGenerationAdmissionInput) {
  // 先不带确认计算当前风险，再决定是否能复用用户接受过的同一份风险。
  const baseline = admitContinuityGeneration(db, {
    ...input,
    confirmed: false,
    actor: undefined,
    reason: undefined,
  });
  if (!baseline.ok) return baseline;
  const current = baseline.value;
  const key = continuityGenerationAckKey(current.projectId, current.targetKind, current.targetId);
  const fingerprint = current.details.confirmationFingerprint;
  const ack =
    current.decision === "requires_confirmation" ? readContinuityGenerationAck(db, key) : null;
  const remembered = typeof fingerprint === "string" && ack?.fingerprint === fingerprint;
  // 自动生产只在「调用方没确认、也没有可复用记忆」时接管；策略只可能影响 requires_confirmation，
  // blocked / unavailable 连确认路径都不进，所以不会因为策略变成 ready。
  const policyConfirmation =
    current.decision === "requires_confirmation" && !remembered && input.confirmed !== true
      ? policyContinuityConfirmation(readAutomationPolicy(db))
      : null;
  const result =
    remembered && ack
      ? admitContinuityGeneration(db, {
          ...input,
          confirmed: true,
          actor: ack.actor,
          reason: ack.reason,
        })
      : input.confirmed === true
        ? admitContinuityGeneration(db, input)
        : policyConfirmation !== null
          ? admitContinuityGeneration(db, {
              ...input,
              confirmed: policyConfirmation.confirmed,
              actor: policyConfirmation.actor,
              reason: policyConfirmation.reason,
            })
          : baseline;
  // 本次把 requires_confirmation 真正变成 ready、且不是复用旧记忆时，按确认来源写目标级归因。
  if (
    result.ok &&
    result.value.decision === "ready" &&
    current.decision === "requires_confirmation" &&
    !remembered &&
    typeof fingerprint === "string"
  ) {
    const attribution =
      input.confirmed === true
        ? typeof input.actor === "string" && typeof input.reason === "string"
          ? { actor: input.actor, reason: input.reason }
          : null
        : policyConfirmation;
    if (attribution !== null) {
      const saved = writeContinuityGenerationAck(db, key, {
        fingerprint,
        actor: attribution.actor,
        reason: attribution.reason,
      });
      if (!saved.ok) return saved;
    }
  }
  // 分集级决策同样需要确认时，自动确认也要留下分集级记忆：同集其它目标与面板不必再重复弹窗。
  // 指纹用本次准入实际消费的审计结果，保证「确认的就是判定看到的那份风险」。
  if (
    policyConfirmation !== null &&
    result.ok &&
    result.value.decision === "ready" &&
    current.episodeId !== null &&
    current.episode?.decision === "requires_confirmation"
  ) {
    const savedEpisode = writeEpisodeContinuityAck(
      db,
      {
        projectId: current.projectId,
        actor: "system",
        source: "task",
        operationId: `automation-continuity-ack:${current.projectId}:${current.episodeId}`,
      },
      {
        scriptEpisodeId: current.episodeId,
        fingerprint: fingerprintContinuityAudit(current.episode.audit),
      },
    );
    if (!savedEpisode.ok) return savedEpisode;
  }
  if (!result.ok) return result;
  const admission = result.value;
  if (admission.decision === "ready") {
    return {
      ok: true as const,
      value: { ...admission, errorCode: null, audit: admission.episode?.audit ?? null },
    };
  }
  const errorCode =
    admission.decision === "requires_confirmation"
      ? "continuity_confirmation_required"
      : admission.decision === "blocked"
        ? "continuity_blocked"
        : "continuity_unavailable";
  return {
    ok: true as const,
    value: {
      ...admission,
      errorCode,
      audit: admission.episode?.audit ?? null,
    },
  };
}
