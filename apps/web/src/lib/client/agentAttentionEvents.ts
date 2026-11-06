/**
 * Agent 注意事件：把两次会话列表快照的差异翻译成「回复完成 / 待审批 / 待回答 / 失败」事件。
 *
 * 数据通道：`GET /api/projects/<id>/agent/conversations` 的列表项（含 `active` 与最近一轮摘要）
 * → 本模块纯函数 → `systemNotifications` 发系统通知。
 * 不变量：
 *   1. 没有上一份快照（基线）不产生任何事件，避免把用户刚看着完成的回复再通知一遍。
 *   2. 只报相对上一份快照新出现的状态；上一份里没有的会话不报（翻页之外的老会话会这样出现）。
 *   3. 用户自己取消的轮次（`cancelled`）不通知。
 * 边界：只做差异判断，不发通知、不发请求、不持有快照。
 */

/** 轮次状态；与服务端 `AgentTranscriptTurnState` 同一口径（客户端不 import 服务端模块）。 */
export type AgentTurnState =
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** 会话列表项里与通知有关的字段。 */
export interface AgentConversationItem {
  id: string;
  title: string;
  /** 该会话此刻在服务端有轮次在跑。 */
  active: boolean;
  turn: {
    id: string;
    state: AgentTurnState;
    /** 终态写入时间，epoch 毫秒；未终结为 null。 */
    finishedAt: number | null;
    /** 仅 `waiting_input`：有待答问题为 `question`，否则是待审批 `approval`。 */
    pending: "approval" | "question" | null;
  } | null;
}

export type AgentAttentionKind =
  | "agent_replied"
  | "agent_needs_approval"
  | "agent_has_question"
  | "agent_failed";

export interface AgentAttentionEvent {
  kind: AgentAttentionKind;
  sessionId: string;
  turnId: string;
  title: string;
}

/** 一个会话在某次快照里的状态，用于下一次比对。 */
export interface AgentTurnSummary {
  active: boolean;
  turnId: string | null;
  state: AgentTurnState | null;
}

/** 会话列表 → 按会话 id 索引的快照，调用方保存给下一次比对。 */
export function agentAttentionSnapshot(
  items: readonly AgentConversationItem[],
): Map<string, AgentTurnSummary> {
  return new Map(
    items.map((item) => [
      item.id,
      { active: item.active, turnId: item.turn?.id ?? null, state: item.turn?.state ?? null },
    ]),
  );
}

/** 去重键，同时是系统通知的 tag 后缀。 */
export function agentAttentionEventKey(event: AgentAttentionEvent): string {
  return `${event.sessionId}:${event.turnId}:${event.kind}`;
}

/** 有没有值得后台轮询的会话：轮次在跑，或停在待审批 / 待回答。 */
export function hasAgentAttentionWork(items: readonly AgentConversationItem[]): boolean {
  return items.some((item) => item.active || item.turn?.state === "waiting_input");
}

/**
 * 比对两份快照，产出需要通知的事件，顺序跟随 `next`。
 *
 * `previous` 为 null 表示基线，直接返回空。上一份里该会话还在跑，或轮次 id 变了，才认为
 * 这次的终态是「新发生」的；待审批 / 待回答只要状态或轮次相对上一份有变化就报。
 */
export function agentAttentionEvents(
  previous: ReadonlyMap<string, AgentTurnSummary> | null,
  next: readonly AgentConversationItem[],
): AgentAttentionEvent[] {
  if (previous === null) return [];
  const events: AgentAttentionEvent[] = [];
  for (const item of next) {
    const before = previous.get(item.id);
    const turn = item.turn;
    if (!before || !turn) continue;
    const changed = before.turnId !== turn.id || before.state !== turn.state;
    const wasRunning = before.active || before.state === "running" || before.turnId !== turn.id;
    let kind: AgentAttentionKind | null = null;
    if (turn.state === "completed" && wasRunning) kind = "agent_replied";
    else if (turn.state === "waiting_input" && changed) {
      kind = turn.pending === "question" ? "agent_has_question" : "agent_needs_approval";
    } else if ((turn.state === "failed" || turn.state === "interrupted") && wasRunning) {
      kind = "agent_failed";
    }
    if (kind) events.push({ kind, sessionId: item.id, turnId: turn.id, title: item.title });
  }
  return events;
}
