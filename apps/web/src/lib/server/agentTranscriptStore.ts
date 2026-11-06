/**
 * 会话 transcript 的节流落库器：把事件折叠与写库分开，流式增量不逐条写盘，轮次收尾与关键事件立即落库。
 *
 * 数据通道：session 事件 → 事件折叠（{@link applyAgentTranscriptEvent}）→ 快照 → `agentSessions.transcript`。
 * 时序：文本类增量采用「首个增量起 200ms 落一次」的节流（不是防抖，后续增量不会推迟这次写入）；
 * 轮次开始、工具调用/结果、审批、提问、引导注入、usage 这些结构性事件会立刻落库，保证进程崩溃时历史至少停在结构边界上。
 * 边界：不自己读写数据库，`save` 由调用方提供（路由把它绑到具体会话行）。
 */

import type { SessionEvent } from "@muvka/agent";
import {
  type AgentTranscriptSnapshot,
  type AgentTranscriptUsage,
  applyAgentTranscriptEvent,
  finishAgentTranscriptTurn,
  persistedAgentTranscript,
} from "./agentTranscript";

/**
 * 创建一轮的持久化器。`initial` 是已加载的快照（就地接续，不重头构建），
 * `save` 收到的是已剥掉内存字段的落库形态。
 *
 * `throttleMs` 默认 200ms；测试可传 0 让定时器立即触发。未 flush 的改动只存在于内存，
 * 所以调用方在轮次终结时必须调用 `finish`（它内部会 flush）。
 */
export function createAgentTranscriptPersistence(options: {
  initial: AgentTranscriptSnapshot;
  save: (snapshot: ReturnType<typeof persistedAgentTranscript>) => void;
  throttleMs?: number;
}) {
  let snapshot = options.initial;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const throttleMs = options.throttleMs ?? 200;

  /** 立即落库并清掉待触发的定时器；重复调用是安全的（无待写内容时也会写一次当前快照）。 */
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    options.save(persistedAgentTranscript(snapshot));
  };

  /** 已有待触发定时器就不重排——节流窗口从本轮首个增量开始算。 */
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(flush, throttleMs);
  };

  return {
    /**
     * 折叠一条事件并按类型决定落库时机：文本/推理增量走节流，
     * 结构性事件（见文件头）立即落库，其它事件只改内存。
     */
    record(
      event: SessionEvent,
      eventOptions: { displayToolResult?: unknown; usage?: AgentTranscriptUsage } = {},
    ) {
      snapshot = applyAgentTranscriptEvent(snapshot, event, eventOptions);
      if (
        event.type === "assistant_delta" ||
        event.type === "reasoning_delta" ||
        event.type === "assistant_text"
      ) {
        schedule();
      } else if (
        event.type === "turn_started" ||
        event.type === "tool_call" ||
        event.type === "tool_result" ||
        event.type === "approval" ||
        event.type === "user_question" ||
        event.type === "steer_injected" ||
        event.type === "usage"
      ) {
        flush();
      }
    },
    /** 收成终态并立即落库；轮次结束时必须调用，否则最后的改动只留在内存。 */
    finish(outcome: Parameters<typeof finishAgentTranscriptTurn>[1]) {
      snapshot = finishAgentTranscriptTurn(snapshot, outcome);
      flush();
    },
    /**
     * 对内存快照应用一次纯函数变换并立即落库，用于事件之外的改动（引导、未发送消息等）。
     * `update` 必须返回新快照，不得修改传入对象。
     */
    apply(update: (current: AgentTranscriptSnapshot) => AgentTranscriptSnapshot) {
      snapshot = update(snapshot);
      flush();
    },
    flush,
    /** 当前内存快照（未落库的改动也在里面）；调用方不得修改返回对象。 */
    snapshot() {
      return snapshot;
    },
  };
}
