/**
 * Agent 排队输入（`agent_queued_inputs`）的命令与查询口：回合运行期间用户追加的原话，
 * 在服务端持久化，等待被引导注入当前回合，或在回合结束后按序续跑。
 *
 * 数据通道：`agent/queue` 路由入队 → 本模块 → 回合内 `consumeSteeringInputs` 取出引导 /
 * 回合结束后 `consumeAllQueued` 取出续跑（设计 D-1002、D-1004）。
 * 隔离：每个入口都带 `projectId + sessionId` 条件；会话必须属于该项目且未软删，
 * 跨项目、跨会话的条目既读不到也改不动，只表现为 `queue_item_gone`，不泄漏它是否存在。
 * 不变量：
 *   1. 「取出」是单条 `DELETE … RETURNING`（同步、原子）：调用方拿到的行已不在队列，
 *      不存在「读到了却还没删」的窗口，所以引导不会被重复注入；
 *   2. `seq` 在会话内单调递增（同事务内 `max(seq)+1`），发送顺序只认它；
 *   3. `actorId` 来自路由里 `requireProject` 解析出的认证用户，续跑回合以它为身份，不来自请求体。
 * 本模块只有同步函数，由调用方决定事务边界；写操作不广播项目变更（队列不是项目状态）。
 * 失败语义：校验失败 `invalid_input`（`details.reason` 为 `empty_message` / `text_too_long`），
 * 会话不在项目内 `not_found`，条目已被取出 `not_found` 且 `details.reason = "queue_item_gone"`，
 * 队列已满 `operation_failed` 且 `details.reason = "agent_queue_full"`；路由按 reason 映射状态码。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：本文件是 `agentQueuedInputs` 唯一的写 owner。
 */

import type { SteeringInput } from "@muvka/agent";
import { type DbTransaction, type MuvkaDb, agentQueuedInputs, agentSessions } from "@muvka/db";
import { newId, now } from "@muvka/shared";
import { and, asc, count, eq, max } from "drizzle-orm";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts";

/** 单个会话最多同时排队的条数。 */
export const AGENT_QUEUE_MAX_ITEMS = 20;
/** 单条排队文本的字符数上限。 */
export const AGENT_QUEUE_MAX_TEXT = 16_000;

/** 对前端暴露的排队条目：不含身份、模型与界面上下文。 */
export interface QueuedInputView {
  id: string;
  text: string;
  steer: boolean;
  createdAt: number;
}

/** 续跑需要的完整条目：在视图之外带上入队时的模型覆盖、强度、界面上下文与认证身份。 */
export interface QueuedInputRow extends QueuedInputView {
  seq: number;
  actorId: string;
  model: string | null;
  effort: string | null;
  /** 入队时的界面上下文（与流式 POST 同一 schema）；null = 无，或存量文本不是合法 JSON。 */
  context: unknown | null;
}

type Db = MuvkaDb | DbTransaction;
type QueueScope = { projectId: string; sessionId: string };
type QueueRow = typeof agentQueuedInputs.$inferSelect;

function view(row: QueueRow): QueuedInputView {
  return { id: row.id, text: row.text, steer: row.steer === 1, createdAt: row.createdAt };
}

function parseContext(value: string | null): unknown | null {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function fullRow(row: QueueRow): QueuedInputRow {
  return {
    ...view(row),
    seq: row.seq,
    actorId: row.actorId,
    model: row.model,
    effort: row.effort,
    context: parseContext(row.context),
  };
}

/** `DELETE … RETURNING` 不保证返回顺序，调用方要的发送顺序在这里统一按 seq 排。 */
function bySeq(rows: QueueRow[]): QueueRow[] {
  return [...rows].sort((left, right) => left.seq - right.seq);
}

function scopeWhere(scope: QueueScope) {
  return and(
    eq(agentQueuedInputs.projectId, scope.projectId),
    eq(agentQueuedInputs.sessionId, scope.sessionId),
  );
}

function itemGone() {
  return domainFailure("not_found", "Queued input is no longer in the queue", {
    details: { reason: "queue_item_gone" },
  });
}

/**
 * 入队一条用户原话。会话必须是本项目的未删会话；文本去首尾空白后 1～16,000 字符；
 * 满 20 条拒绝。`seq`、条数检查与插入在同一事务内，并发入队不会撞唯一键。
 */
export function enqueueAgentInput(
  db: Db,
  input: {
    projectId: string;
    sessionId: string;
    actorId: string;
    text: string;
    model?: string | null;
    effort?: string | null;
    context?: unknown;
  },
): DomainResult<QueuedInputView> {
  const text = input.text.trim();
  if (!text) {
    return domainFailure("invalid_input", "Queued message is empty", {
      details: { reason: "empty_message" },
    });
  }
  if (text.length > AGENT_QUEUE_MAX_TEXT) {
    return domainFailure("invalid_input", "Queued message is too long", {
      details: { reason: "text_too_long", limit: AGENT_QUEUE_MAX_TEXT },
    });
  }
  const actorId = input.actorId.trim();
  if (!actorId) return domainFailure("invalid_input", "actorId is required");
  return db.transaction((tx) => {
    const session = tx
      .select({ id: agentSessions.id })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.id, input.sessionId),
          eq(agentSessions.projectId, input.projectId),
          eq(agentSessions.deletedAt, 0),
        ),
      )
      .get();
    if (!session) return domainFailure("not_found", "Agent session not found");
    const stats = tx
      .select({ total: count(), last: max(agentQueuedInputs.seq) })
      .from(agentQueuedInputs)
      .where(scopeWhere(input))
      .get();
    if ((stats?.total ?? 0) >= AGENT_QUEUE_MAX_ITEMS) {
      return domainFailure("operation_failed", "Agent queue is full", {
        details: { reason: "agent_queue_full", limit: AGENT_QUEUE_MAX_ITEMS },
      });
    }
    const row = tx
      .insert(agentQueuedInputs)
      .values({
        id: newId("aqi"),
        projectId: input.projectId,
        sessionId: input.sessionId,
        seq: (stats?.last ?? 0) + 1,
        text,
        steer: 0,
        actorId,
        model: input.model ?? null,
        effort: input.effort ?? null,
        context: input.context === undefined ? null : JSON.stringify(input.context),
        createdAt: now(),
      })
      .returning()
      .get();
    return domainSuccess(view(row));
  });
}

/** 会话当前的排队条目，按发送顺序。 */
export function listAgentQueue(db: Db, scope: QueueScope): QueuedInputView[] {
  return db
    .select()
    .from(agentQueuedInputs)
    .where(scopeWhere(scope))
    .orderBy(asc(agentQueuedInputs.seq))
    .all()
    .map(view);
}

/** 把排队条目标为引导；单向（排队 → 引导），重复标记幂等。条目已被取出返回 `queue_item_gone`。 */
export function markAgentQueueSteer(
  db: Db,
  input: QueueScope & { itemId: string },
): DomainResult<QueuedInputView> {
  const row = db
    .update(agentQueuedInputs)
    .set({ steer: 1 })
    .where(and(scopeWhere(input), eq(agentQueuedInputs.id, input.itemId)))
    .returning()
    .get();
  return row ? domainSuccess(view(row)) : itemGone();
}

/** 删除并返回一条（「取回编辑」与「删除」共用）；条目已被取出返回 `queue_item_gone`。 */
export function retrieveAgentQueueItem(
  db: Db,
  input: QueueScope & { itemId: string },
): DomainResult<QueuedInputView> {
  const row = db
    .delete(agentQueuedInputs)
    .where(and(scopeWhere(input), eq(agentQueuedInputs.id, input.itemId)))
    .returning()
    .get();
  return row ? domainSuccess(view(row)) : itemGone();
}

/** 取出全部已标为引导的条目（删除并返回，按 seq），交给回合在工具轮边界注入。 */
export function consumeSteeringInputs(db: Db, scope: QueueScope): SteeringInput[] {
  return bySeq(
    db
      .delete(agentQueuedInputs)
      .where(and(scopeWhere(scope), eq(agentQueuedInputs.steer, 1)))
      .returning()
      .all(),
  ).map((row) => ({ id: row.id, text: row.text }));
}

/** 取出会话的全部排队条目（删除并返回，按 seq，带模型 / 强度 / 上下文 / 身份），回合结束后续跑用。 */
export function consumeAllQueued(db: Db, scope: QueueScope): QueuedInputRow[] {
  return bySeq(db.delete(agentQueuedInputs).where(scopeWhere(scope)).returning().all()).map(
    fullRow,
  );
}

/** 清空会话的排队，返回清掉的条数（删除会话时用）。 */
export function clearAgentQueue(db: Db, scope: QueueScope): number {
  return db.delete(agentQueuedInputs).where(scopeWhere(scope)).run().changes;
}

export function countAgentQueue(db: Db, scope: QueueScope): number {
  return (
    db.select({ total: count() }).from(agentQueuedInputs).where(scopeWhere(scope)).get()?.total ?? 0
  );
}
