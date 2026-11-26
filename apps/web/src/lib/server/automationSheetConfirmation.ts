/**
 * 角色设定板自动确认：自动生产模式下，角色图生成成功并成为当前设定图后，由宿主策略代替用户
 * 点击「确认设定板」，让连续性准入不必再因为 `character_sheet_unconfirmed` 停下来等人。
 *
 * 数据通道：worker 图片生成成功分支（`targetKind === "asset"`）→ 本模块 →
 * `dataObjects/assetCommands.confirmCharacterSheet`；连续性解析（`continuityResolver`）之后就能把
 * 这个角色当已确认引用。
 * 边界：只在自动生产策略命中候选采用门时动作；只处理 `type === "character"` 且有当前设定图的资产；
 * 不采用图片、不改任何其它资产字段。
 * 不变量：
 *   1. review 模式下绝不写库（与旧行为逐字节一致）；
 *   2. 幂等：当前图已确认时不产生写入，返回 `already_confirmed`；
 *   3. fail-soft：任何异常都吞掉并返回失败原因，不许让已经成功的图片生成变成任务失败。
 * 留痕：`confirmCharacterSheet` 只写 `sheetConfirmedImagePath` 与 `updatedAt`（并上报
 * projectChange），没有 reviewer 字段；因此把自动化身份与策略版本编码进 `operationId`，
 * 日志里能看出这次确认来自策略而不是用户点击。
 */

import type { MuvkaDb } from "@muvka/db";
import { automationReason, isGateAutomated } from "@muvka/shared";
import { readAutomationPolicy } from "./automationPolicyStore";
import { confirmCharacterSheet, readCharacterSheetStatus } from "./dataObjects/assetCommands";
import type { OperationContext } from "./dataObjects/contracts";

/** 自动确认的入参：只需要项目与资产 id，调用方不需要构造 `OperationContext`。 */
export interface AutoConfirmCharacterSheetInput {
  projectId: string;
  assetId: string;
}

/**
 * 自动确认的稳定判据，便于测试与日志区分「没做」与「做成了」：
 *
 * - `auto_confirmed`：本次写入了确认记录；
 * - `already_confirmed`：当前设定图此前已确认（幂等命中，不写库）；
 * - `automation_inactive`：策略不是自动生产，或候选采用门被关掉；
 * - `not_character`：资产不是角色类（只有角色有设定板确认）；
 * - `sheet_missing`：角色既没有生成图也没有参考图，没有可确认的当前设定图；
 * - `asset_not_found`：资产不在该项目里；
 * - `failed`：读策略/写库的意外异常（已吞掉）。
 */
export type AutoConfirmCharacterSheetReason =
  | "auto_confirmed"
  | "already_confirmed"
  | "automation_inactive"
  | "not_character"
  | "sheet_missing"
  | "asset_not_found"
  | "failed";

/** 自动确认结果：`confirmed` 表示「当前设定图处于已确认状态」，不是「本次写了库」。 */
export interface AutoConfirmCharacterSheetResult {
  confirmed: boolean;
  reason: AutoConfirmCharacterSheetReason;
}

/** 失败结果（不区分具体原因时复用同一个对象形状）。 */
function notConfirmed(reason: AutoConfirmCharacterSheetReason): AutoConfirmCharacterSheetResult {
  return { confirmed: false, reason };
}

/**
 * 若自动生产策略生效且该资产是「有当前设定图的角色」，把当前设定图记为已确认。
 *
 * 幂等且 fail-soft：重复调用、非角色资产、没有设定图、策略为人工确认都不会抛错，只返回具名原因。
 * 调用方（worker）可以完全忽略返回值；图片已经生成成功的事实不受本函数影响。
 */
export function autoConfirmCharacterSheetIfEligible(
  db: MuvkaDb,
  input: AutoConfirmCharacterSheetInput,
): AutoConfirmCharacterSheetResult {
  try {
    if (!input.projectId.trim() || !input.assetId.trim()) return notConfirmed("failed");
    // shared 策略 v1 没有独立的「设定板确认」门；设定板图确认属于「生成的图能不能直接被后续
    // 流程采用」这一族，因此复用候选采用门：这个门被保留为人工时，设定板也照样等人点。
    if (!isGateAutomated(readAutomationPolicy(db), "candidateAdoption")) {
      return notConfirmed("automation_inactive");
    }
    const context: OperationContext = {
      projectId: input.projectId,
      actor: "system",
      source: "task",
      operationId: `${automationReason("sheet_confirmation")}:${input.assetId}`,
    };
    // 先读状态再确认：既拿到「是否已确认」做幂等短路，也把非角色 / 无设定图映射成具名原因。
    const status = readCharacterSheetStatus(db, context, input.assetId);
    if (!status.ok) {
      return notConfirmed(status.code === "not_found" ? "asset_not_found" : "not_character");
    }
    if (status.value.confirmed) return { confirmed: true, reason: "already_confirmed" };
    if (status.value.imagePath === null) return notConfirmed("sheet_missing");
    const confirmed = confirmCharacterSheet(db, context, input.assetId);
    if (!confirmed.ok) return notConfirmed("failed");
    return confirmed.reused === true
      ? { confirmed: true, reason: "already_confirmed" }
      : { confirmed: true, reason: "auto_confirmed" };
  } catch {
    // fail-soft：自动确认是生成成功之后的旁路动作，异常不得让任务失败。
    return notConfirmed("failed");
  }
}
