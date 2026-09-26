/**
 * 身份/风格/声音/氛围锚点的解析与校验（contracts.md §Anchors）。
 *
 * 锚点用「assetId + revision + contentHash」把生成分组绑到已批准的资产版本上。本模块负责：
 * 把锚点引用拿到已批准的运行事件里核对、算出锚点变更会波及哪些分镜与分组、校验一次运行
 * 需要的锚点是否都还成立。
 * 边界：锚点只存引用，媒体本体在资产库里，绝不复制进方案；本模块不做审批，只读
 * `decision_resolved` 事件判定「已批准」。
 * 不可变约束：锚点携带的 revision 与 contentHash 是冻结值，资产后续再修订不会改变已有锚点
 * 的含义；要指向新版本必须换锚点或更新 revision，届时旧引用按失效（stale）处理。
 * 数据通道：运行决策事件（`decision_resolved`）→ 本模块 → 投影器决定哪些工作项要重做。
 *
 * @see docs/backlogs/2026-09-06-unified-creation/F-backlog.md（F-02 身份风格声音锚点与语义引用）
 */

import {
  type CreativePlan,
  type PlanValidation,
  type PlanValidationIssue,
  type ProductionResult,
  productionOk,
} from "@markartland/shared";
import type { RunEvent } from "@markartland/shared";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/**
 * 锚点引用在已批准事件上的核对结果。
 */
export interface AnchorResolution {
  /** 锚点的 assetId + revision + contentHash 是否在已批准事件里精确命中。 */
  valid: boolean;
  /** 已批准媒体的内容散列，能查到才有值。 */
  contentHash?: string;
  /** 该资产最后一次被批准的修订号，能查到才有值。 */
  lastApprovedRevision?: number;
  /** 结论文案，供日志与排查使用，不是用户文案。 */
  note?: string;
}

/**
 * 我们关心的锚点批准事件载荷形状。
 */
interface AnchorApprovalPayload {
  assetId?: string;
  revision?: number;
  contentHash?: string;
  /** 旧调用方把结论放在载荷根上，运行决策放在 `answer` 下；两种都接受，
   * 但不管哪种都必须显式给出批准结论。 */
  resolution?: string;
  answer?: { resolution?: string };
}

/** 载荷根或 `answer` 下任一处的结论为 `approved` 即视为批准。 */
function isApprovedPayload(payload: AnchorApprovalPayload): boolean {
  return payload.resolution === "approved" || payload.answer?.resolution === "approved";
}

// ── 辅助函数 ───────────────────────────────────────────────────────────────────

/**
 * 判断一条运行事件是不是覆盖指定资产的批准。
 * 只认 `decision_resolved` 类型且结论为 `approved` 的事件；载荷里的 `assetId` 必须一致。
 * `revision` 与 `contentHash` 只有双方都给出时才比对——载荷缺字段时按「不构成反证」放行，
 * 避免旧事件因为少字段被误判成未批准。
 */
function isApprovalForAsset(
  event: RunEvent,
  assetId: string,
  revision?: number,
  contentHash?: string,
): boolean {
  if (event.type !== "decision_resolved") return false;
  const payload = event.payload as AnchorApprovalPayload;
  if (!isApprovedPayload(payload)) return false;
  if (payload.assetId !== assetId) return false;
  if (revision !== undefined && payload.revision !== undefined && payload.revision !== revision) {
    return false;
  }
  if (
    contentHash !== undefined &&
    payload.contentHash !== undefined &&
    payload.contentHash !== contentHash
  ) {
    return false;
  }
  return true;
}

/**
 * 从事件里收集每个资产的最后一次批准结果。
 * 事件按传入顺序遍历，后出现的覆盖先出现的；只取显式给出的 revision/contentHash，
 * 缺失字段保持 `undefined` 而不是沿用上一个值。
 */
function lastApprovedForAsset(
  assetId: string,
  approvedEvents: RunEvent[],
): { revision?: number; contentHash?: string } {
  let lastRevision: number | undefined;
  let lastHash: string | undefined;
  for (const event of approvedEvents) {
    if (event.type !== "decision_resolved") continue;
    const payload = event.payload as AnchorApprovalPayload;
    if (payload.assetId === assetId && isApprovedPayload(payload)) {
      if (payload.revision !== undefined) {
        lastRevision = payload.revision;
      }
      if (payload.contentHash !== undefined) {
        lastHash = payload.contentHash;
      }
    }
  }
  return { revision: lastRevision, contentHash: lastHash };
}

// ── 公开 API ─────────────────────────────────────────────────────────────────

/**
 * 把锚点引用拿到已批准事件集合上核对。
 *
 * 判定规则：
 * - 该 `assetId` 至少出现在一条已批准的 `decision_resolved` 事件里；
 * - 双方都给出 contentHash 时必须一致。
 *
 * 无论精确命中与否，都会回填该资产最后一次批准的修订号与散列，方便报「锚点指向 revision 3，
 * 但最后批准的是 revision 5」这类原因。`assetId` 或 `contentHash` 为空、找不到批准事件、
 * 或只批准了别的修订时都返回 `valid: false`。
 */
export function resolveAnchorRef(
  assetId: string,
  revision: number,
  contentHash: string,
  approvedEvents: RunEvent[],
): AnchorResolution {
  if (!assetId || !contentHash) {
    return { valid: false, note: "assetId and contentHash must be non-empty" };
  }

  // 先按 assetId 把该资产的所有批准事件挑出来
  const matching = approvedEvents.filter((event) => isApprovalForAsset(event, assetId));

  if (matching.length === 0) {
    return {
      valid: false,
      note: `no approved event found for asset "${assetId}"`,
    };
  }

  // 要求修订号与内容散列都精确一致
  const exactMatch = matching.some((event) => {
    const payload = event.payload as AnchorApprovalPayload;
    return payload.revision === revision && payload.contentHash === contentHash;
  });

  if (exactMatch) {
    return {
      valid: true,
      contentHash,
      lastApprovedRevision: revision,
      note: `anchor matches approved event for asset "${assetId}" at revision ${revision}`,
    };
  }

  // 该资产有批准记录，但没有这一版：报出最后批准的修订号，让调用方判断是过期还是缺失
  const last = lastApprovedForAsset(assetId, approvedEvents);
  return {
    valid: false,
    contentHash: last.contentHash,
    lastApprovedRevision: last.revision,
    note:
      last.revision !== undefined
        ? `asset "${assetId}" was approved at revision ${last.revision} but anchor requests revision ${revision}`
        : `no approved revision for asset "${assetId}"`,
  };
}

/**
 * 算出锚点变更会波及哪些分镜与分组。
 *
 * 先找出 `anchorIds` 里含该锚点的分组，再展开这些分组的 `shotIds`。方案里只有分组持有锚点
 * 引用（分镜不直接引锚点），所以分镜集合就是受影响分组镜头的并集。
 * 这是纯依赖闭包：返回的集合告诉投影器该重做哪些工作项，不做任何读写。
 */
export function computeAnchorInvalidation(
  anchorId: string,
  plan: CreativePlan,
): { affectedShotIds: string[]; affectedGroupIds: string[] } {
  const affectedGroupIds = plan.groups
    .filter((group) => group.anchorIds.includes(anchorId))
    .map((group) => group.id);

  // 受影响分组里的镜头；分组引用的锚点失效时，它名下的镜头都要重投影
  const shotIdsInGroups = new Set(
    affectedGroupIds.flatMap((groupId) => {
      const group = plan.groups.find((g) => g.id === groupId);
      return group ? group.shotIds : [];
    }),
  );

  const affectedShotIds = [...shotIdsInGroups];

  return { affectedShotIds, affectedGroupIds };
}

/**
 * 校验一次运行所需的分组锚点是否都能在已批准事件里核实。
 *
 * 只检查被分组引用到的锚点；没有任何分组引用的锚点不参与校验。失败分两种：查得到最后批准
 * 修订号记 `stale_revision`（版本漂移），查不到任何批准记录记 `reference_unavailable`；
 * 两者都带 `field` 指向具体的锚点，便于前端定位。
 * `warnings` 当前恒为空数组，保留字段是为了兼容既有的 `PlanValidation` 返回类型。
 */
export function validateAnchorsForRun(
  plan: CreativePlan,
  approvedEvents: RunEvent[],
): PlanValidation {
  const errors: PlanValidationIssue[] = [];
  const warnings: PlanValidationIssue[] = [];

  // 只校验被分组引用到的锚点
  const referencedAnchorIds = new Set(plan.groups.flatMap((group) => group.anchorIds));

  for (const anchor of plan.anchors) {
    if (!referencedAnchorIds.has(anchor.id)) continue;

    // 锚点冻结的是 assetId + revision + contentHash，三者一致才算有效
    const resolution = resolveAnchorRef(
      anchor.assetId,
      anchor.revision,
      anchor.contentHash,
      approvedEvents,
    );

    if (!resolution.valid) {
      // 有批准过别的修订就是漂移，否则是压根没有批准记录
      errors.push({
        code:
          resolution.lastApprovedRevision !== undefined
            ? "stale_revision"
            : "reference_unavailable",
        message:
          resolution.lastApprovedRevision !== undefined
            ? `anchor "${anchor.id}" (asset "${anchor.assetId}") references revision ${anchor.revision} but last approved revision is ${resolution.lastApprovedRevision}`
            : `anchor "${anchor.id}" (asset "${anchor.assetId}") has no approved event`,
        field: `anchors.${anchor.id}`,
      });
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
