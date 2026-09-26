/**
 * 生成入口的连续性准入适配层：页面 route、Agent 与 promo 批处理在创建任务前都调这里拿结论。
 *
 * 数据通道：`admitGenerationConsumer` → `admitContinuityGeneration`（判定全在那边，本模块不改结果）→
 * 调用方在 `TaskCenter` 之前按 `decision` 放行或拒绝。
 * 已接入：`assets/generate`、`storyboards/generate`、`tracks/generate` 三个页面 route、Agent 的
 * `createTask`、promo 批处理视频阶段的 `promoBatchOrchestrator.requirePromoTargetAdmission`。
 * 未接入的生成路径（如 `canvas/edit` 的指令改图、promo 批处理的关键帧阶段）是否有意省略未核实。
 * 不变量：`ok` 恒为 `true`，拒绝不是函数失败；`errorCode` 只在 `decision === "ready"` 时为 `null`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入
 * 的调用形态。
 */
import type { MarkArtLandDb } from "@markartland/db";
import {
  type ContinuityGenerationAdmissionInput,
  admitContinuityGeneration,
} from "./continuityGenerationAdmission";

/**
 * 给一个生成目标跑共享连续性准入，并把判定翻成调用方已在用的对外错误码。
 *
 * 错误码映射：`requires_confirmation` → `continuity_confirmation_required`，`blocked` →
 * `continuity_blocked`，`unavailable` → `continuity_unavailable`；`ready` 时 `errorCode` 为 `null`。
 * `value` 原样带上共享 admission 的事实（`details` 给 UI/Agent 展示，`confirmation.pending` 列出还缺的
 * 确认输入），外加 `audit`：目标所属分集的审计结果，目标不属于任何分集时为 `null`。
 * 只读、无副作用，同一输入重复调用结果相同。
 */
export function admitGenerationConsumer(
  db: MarkArtLandDb,
  input: ContinuityGenerationAdmissionInput,
) {
  const result = admitContinuityGeneration(db, input);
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
