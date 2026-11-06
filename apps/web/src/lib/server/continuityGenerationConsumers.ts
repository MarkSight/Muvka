/**
 * 生成入口的连续性准入适配层：页面 route、Agent 与 promo 批处理在创建任务前都调这里拿结论。
 *
 * 数据通道：`admitGenerationConsumer` → `admitContinuityGeneration`（判定全在那边，本模块只复用可归因确认）→
 * 调用方在 `TaskCenter` 之前按 `decision` 放行或拒绝。
 * 已接入：`assets/generate`、`storyboards/generate`、`tracks/generate` 三个页面 route、Agent 的
 * `createTask`、promo 批处理视频阶段的 `promoBatchOrchestrator.requirePromoTargetAdmission`。
 * 未接入的生成路径（如精修任务、promo 批处理的关键帧阶段）是否有意省略未核实；精修结果永远等用户选用，选用时过候选门。
 * 不变量：准入拒绝在成功结果里表达，确认写入失败返回领域错误；`errorCode` 只在 `decision === "ready"` 时为 `null`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入
 * 的调用形态。
 */
import type { MuvkaDb } from "@muvka/db";
import {
  type ContinuityGenerationAdmissionInput,
  admitContinuityGeneration,
} from "./continuityGenerationAdmission";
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
        : baseline;
  if (
    result.ok &&
    result.value.decision === "ready" &&
    current.decision === "requires_confirmation" &&
    !remembered &&
    typeof fingerprint === "string" &&
    typeof input.actor === "string" &&
    typeof input.reason === "string"
  ) {
    const saved = writeContinuityGenerationAck(db, key, {
      fingerprint,
      actor: input.actor,
      reason: input.reason,
    });
    if (!saved.ok) return saved;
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
