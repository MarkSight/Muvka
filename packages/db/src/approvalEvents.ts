/**
 * 高风险工具审批的事件聚合：把 append-only 的审批凭证事件折叠成一个当前结论。
 *
 * 数据流：`approvalHost` 追加 `requested` / 终态事件 → 本模块聚合 → 调用方按结论放行或拒绝。
 * 只读事件行，不写库；过期判断用调用方传入的 `now`（epoch ms），便于同一事务内共享一个时间点。
 * 事件按 `createdAt` 升序、同毫秒再按 id 排序，保证同一批事件在任何调用点得到同一结论。
 */
import type { approvalEvents } from "./schema.js";

/** 审批事件的合法状态；与 `schema.ts` 的 `approval_events_status_check`、`legacySchema.ts` 的建表 CHECK 保持一致。 */
export const APPROVAL_EVENT_STATUSES = [
  "requested",
  "approved",
  "denied",
  "expired",
  "invalidated",
] as const;

/** 单条审批事件的状态。 */
export type ApprovalEventStatus = (typeof APPROVAL_EVENT_STATUSES)[number];
/** 聚合结果比单条事件多一个 `missing`：该 requestId 在库里一行事件都没有。 */
export type ApprovalAggregateStatus = ApprovalEventStatus | "missing";
/** `approval_events` 表的整行类型。 */
export type ApprovalEventRow = typeof approvalEvents.$inferSelect;
/** 聚合只需要这几个字段，调用方与测试可以传轻量对象。 */
export interface ApprovalEventForAggregation {
  id: string;
  requestId: string;
  /** 用 `string` 而不是联合类型，兼容从 SQLite 原样读回的裸值。 */
  status: string;
  /** 审批截止时刻，epoch ms；与传入的 `now` 比较判断是否已过期。 */
  expiresAt: number;
  /** 事件写入时刻，epoch ms；聚合按它排序。 */
  createdAt: number;
}

/** 一次审批请求的聚合结论。 */
export interface ApprovalAggregate {
  /** 终态，或 `missing`（没有任何事件行）。 */
  status: ApprovalAggregateStatus;
  /** 事件所属请求 id；`missing` 时为 null。 */
  requestId: string | null;
  /** 稳定错误码（`approval_*` 前缀），不是给用户看的文案。 */
  reason: string;
  /** 参与聚合的事件 id，按聚合顺序（`createdAt`，再 id）排列；`missing` 时为空数组。 */
  eventIds: string[];
}

/**
 * 把一次审批请求的事件折叠成当前结论。
 *
 * 判定顺序：
 *   1. 出现任一 `invalidated` 事件即失效，不再看后面的事件；
 *   2. 否则取第一条终态事件（`denied`/`expired`/`approved`）；`approved` 若 `expiresAt <= now` 记为过期；
 *   3. 没有任何终态事件时看最后一条事件的 `expiresAt`：已过则 `expired`，否则仍是 `requested`。
 * 纯函数，不改事件行；`now` 由调用方传入，让判定可测、可复现。
 */
export function aggregateApprovalEvents<T extends ApprovalEventForAggregation>(
  events: Iterable<T>,
  options: { now: number },
): ApprovalAggregate {
  // createdAt 是毫秒时间戳，同批写入可能相同，再按 id 定序，保证结果稳定。
  const ordered = [...events].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.id.localeCompare(right.id);
  });
  if (ordered.length === 0) {
    return { status: "missing", requestId: null, reason: "approval_missing", eventIds: [] };
  }

  const eventIds = ordered.map((event) => event.id);
  const requestId = ordered[0]?.requestId ?? null;
  let terminal: ApprovalEventStatus | null = null;
  let terminalReason = "";

  for (const event of ordered) {
    if (event.status === "invalidated") {
      // 失效优先于一切终态：命中即停，后面的事件不再参与判定。
      terminal = "invalidated";
      terminalReason = "approval_invalidated";
      break;
    }
    // `??=` / `||=` 只认第一条终态事件：事件按时间升序，先到的结论不被后来的同类事件覆盖。
    if (event.status === "denied") {
      terminal ??= "denied";
      terminalReason ||= "approval_denied";
      continue;
    }
    if (event.status === "expired") {
      terminal ??= "expired";
      terminalReason ||= "approval_expired";
      continue;
    }
    if (event.status === "approved") {
      // approved 事件自身带过期时间；已到期按过期处理，不能继续授权。
      if (event.expiresAt <= options.now) {
        terminal ??= "expired";
        terminalReason ??= "approval_expired";
      } else {
        terminal ??= "approved";
        terminalReason ||= "approval_approved";
      }
    }
  }

  if (terminal) return { status: terminal, requestId, reason: terminalReason, eventIds };

  // 始终没有终态事件：只剩 requested，按最后一条事件的过期时间决定是否算超时。
  const latest = ordered.at(-1);
  if (latest && latest.expiresAt <= options.now) {
    return { status: "expired", requestId, reason: "approval_expired", eventIds };
  }
  return { status: "requested", requestId, reason: "approval_requested", eventIds };
}
