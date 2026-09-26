/**
 * 生产工作区交互事件的本地轻量记录（I-05）。
 *
 * 事件只存在内存里，不回传服务端；向外暴露聚合后的会话指标，用来回答「这次会话用户做了多少决策」这类问题，
 * 不外发 PII 或敏感聊天正文。
 *
 * 事件类型：
 * - `decision`：做了一次创作决策（采纳/修改/取消）
 * - `click`：点了按钮或其他可交互元素
 * - `attachment`：把资产/文件挂到决策或备注上
 * - `page_change`：切到生产区的另一个板块
 * - `active_minute`：观测到的一分钟活动
 *
 * 会话指标就是这些事件的计数汇总。
 */

// ── 类型 ──────────────────────────────────────────────────────────────────────

/** 事件类型：决策、点击、挂载、切页、活动分钟。 */
export type InteractionKind = "decision" | "click" | "attachment" | "page_change" | "active_minute";

/** 一次交互事件。 */
export interface InteractionEvent {
  kind: InteractionKind;
  /** epoch 毫秒时间戳。 */
  timestamp: number;
  /** 可选的自由文本说明——绝不写入敏感聊天正文。 */
  detail?: string;
}

/** 会话指标：各类事件的计数与首末事件的时间跨度。 */
export interface SessionMetrics {
  /** 决策条数。 */
  totalDecisions: number;
  /** 活动分钟条数，每观测到一分钟记一条。 */
  totalActiveMinutes: number;
  /** 切页次数。 */
  pageChanges: number;
  /** 挂载次数。 */
  attachments: number;
  /** 会话跨度，单位 ms：末条事件时间戳减首条，墙钟计时。 */
  sessionDurationMs: number;
  /** 点击条数。 */
  totalClicks: number;
}

// ── 内存事件表 ────────────────────────────────────────────────────────────────

/** 进程内的共享事件表；刷新页面即清空，不落库。 */
const events: InteractionEvent[] = [];
/** 事件条数上限，单位：条；到顶后从最旧的丢起，避免长时间会话把内存撑爆。 */
const SESSION_EVENT_LIMIT = 10000;

/**
 * 记一条交互事件。
 *
 * 非法输入（缺 `kind`、时间戳非正数）只告警并丢弃，不抛错——埋点失败不该挡住用户操作。
 * 条数超过 `SESSION_EVENT_LIMIT` 时丢掉最旧的，只留最新的。
 */
export function recordInteraction(event: InteractionEvent): void {
  // 先过一遍基本校验，挡住调用方传错形状。
  if (!event.kind || typeof event.timestamp !== "number" || event.timestamp <= 0) {
    console.warn("productionInteractionMetrics: invalid event skipped", event);
    return;
  }

  events.push(event);

  // 有界存储：只保留最新的一批。
  if (events.length > SESSION_EVENT_LIMIT) {
    const excess = events.length - SESSION_EVENT_LIMIT;
    events.splice(0, excess);
  }
}

/** 记一条决策事件的简写，时间戳取当前时刻。 */
export function recordDecision(detail?: string): void {
  recordInteraction({ kind: "decision", timestamp: Date.now(), detail });
}

/** 记一条点击事件的简写，时间戳取当前时刻。 */
export function recordClick(detail?: string): void {
  recordInteraction({ kind: "click", timestamp: Date.now(), detail });
}

/** 记一条挂载事件的简写，时间戳取当前时刻。 */
export function recordAttachment(detail?: string): void {
  recordInteraction({ kind: "attachment", timestamp: Date.now(), detail });
}

/** 记一条切页事件的简写，时间戳取当前时刻。 */
export function recordPageChange(detail?: string): void {
  recordInteraction({ kind: "page_change", timestamp: Date.now(), detail });
}

/** 记一条活动分钟的简写，时间戳取当前时刻。 */
export function recordActiveMinute(): void {
  recordInteraction({ kind: "active_minute", timestamp: Date.now() });
}

// ── 指标聚合 ──────────────────────────────────────────────────────────────────

/** 清空全部事件（会话开始或结束时调用）。 */
export function resetMetrics(): void {
  events.length = 0;
}

/** 汇总当前记录的事件；没有事件时全为 0（跨度也是 0，不是错误）。 */
export function getSessionMetrics(): SessionMetrics {
  if (events.length === 0) {
    return {
      totalDecisions: 0,
      totalActiveMinutes: 0,
      pageChanges: 0,
      attachments: 0,
      sessionDurationMs: 0,
      totalClicks: 0,
    };
  }

  const timestamps = events.map((e) => e.timestamp);
  const firstEvent = Math.min(...timestamps);
  const lastEvent = Math.max(...timestamps);

  return {
    totalDecisions: countByKind("decision"),
    totalActiveMinutes: countByKind("active_minute"),
    pageChanges: countByKind("page_change"),
    attachments: countByKind("attachment"),
    sessionDurationMs: lastEvent - firstEvent,
    totalClicks: countByKind("click"),
  };
}

/** 统计某一类事件的条数。 */
function countByKind(kind: InteractionKind): number {
  return events.filter((e) => e.kind === kind).length;
}

/** 返回全部事件的副本，供调试或外部上报使用。 */
export function getRecordedEvents(): readonly InteractionEvent[] {
  return [...events];
}
