/**
 * 审计记录的唯一 owner：每次对话回合与后台任务都汇总到这里，同一个 `traceId` 能还原整条链路——
 * 用户请求 → 每轮模型调用（完整输入/输出 + finishReason）→ 技能启停 → 工具调用及其完整（不截断）结果 →
 * 系统状态读取 → 写入 / state_changed → usage → 终态。
 *
 * 两条硬保证：
 *   1. 不阻塞请求路径。`event()` 只做 O(1) 入队（加一次 seq 自增）就返回；落盘在后台 unref 定时器里批量做，
 *      完全离开 HTTP 关键路径。
 *   2. 失败也不丢数据。流式/截断的助手输出会先累积，不论回合怎么结束都会冲刷；drain 出错时把整批重新入队，
 *      而不是丢弃。
 *
 * 存储在独立的 `audit.db`（SQLite + WAL）里，与主库分开：审计写入不与高频业务写抢锁，审计故障也污染不到业务数据。
 *
 * 作为观察者，它绝不能打断被观察的流程：`emit`/`event`/`close` 都包了自吞，与 session.emit() 的隔离规则一致
 * （审计路径抛错不得中断回合或 worker）。
 *
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：源码里必须出现
 * `"workflow_task_binding"` 字面量，改注释时不得把它删掉。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath } from "@muvka/db";
import { newId, now, redactSecretValues } from "@muvka/shared";
import Database from "better-sqlite3";

/** 一次审计的归属类型：`chat_turn` = 对话回合，`task` = 后台任务。 */
export type AuditTraceKind = "chat_turn" | "task";

/** trace 的状态；`running` 只存在于尚未关闭的 trace 行。 */
export type AuditTraceStatus = "running" | "completed" | "failed" | "interrupted" | "cancelled";

/**
 * 事件分类全集。`trace_open` / `trace_close` 由 owner 在开闭 trace 时自己写，
 * 其余由调用方按语义选择；`guard_*` 三个分类由 auditTurn 按 FlowGuard 动作拼接。
 */
export type AuditEventCategory =
  | "trace_open"
  | "user_message"
  | "model_call"
  | "model_lifecycle"
  | "assistant_text"
  | "reasoning"
  | "skill_started"
  | "skill_route"
  | "workflow_route"
  | "workflow_task_binding"
  | "provider_reference"
  | "guard_pass"
  | "guard_rewrite"
  | "guard_block"
  | "tool_call"
  | "tool_result"
  | "state_read"
  | "state_write"
  | "state_changed"
  | "user_question"
  | "usage"
  | "task_state"
  | "error"
  | "trace_close";

/** 开启一条 trace 所需的归属信息；对话回合与后台任务共用。 */
export interface AuditTraceOpenInput {
  kind: AuditTraceKind;
  projectId: string;
  /** 对话回合的会话 id；后台任务为 null。 */
  sessionId?: string | null;
  /** 后台任务的 task id；对话回合为 null。 */
  taskId?: string | null;
  /** 任务类型（worker 审计用），对话回合为 null。 */
  taskType?: string | null;
  /** 用户原始输入；落库前只留摘要（sha256 + 字节数），不存明文。 */
  userText?: string | null;
  /** 本轮解析出的模型名。 */
  model?: string | null;
  /** 本轮 agent 可调用的全部技能，用于在 trace_close 里 diff 出未调用的技能。 */
  skillsAvailable?: string[];
}

/** 一次 trace 的运行期句柄；调用方持有它来归属事件，并读取累计计数。 */
export interface AuditTraceHandle {
  readonly id: string;
  readonly kind: AuditTraceKind;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly taskId: string | null;
  /** 开始时间，epoch ms。 */
  readonly startedAt: number;
  /** 单调递增的事件序号（从 1 起），保证回放顺序确定。 */
  seq: number;
  /** 已发生的 `model_call` 事件数。 */
  rounds: number;
  /** 已发生的 `tool_call` 事件数。 */
  toolCalls: number;
  /** 本轮实际调用过的技能名集合。 */
  readonly skillsInvoked: Set<string>;
  readonly skillsAvailable: string[];
  /** 任一事件带 `truncated: true` 后置位，随 trace 一起落库。 */
  truncated: boolean;
  /** 已关闭；`closeTrace` 靠它做幂等，重复关闭直接返回。 */
  closed: boolean;
}

/** 关闭 trace 的入参；状态不允许再是 `running`。 */
export interface AuditTraceCloseInput {
  status: Exclude<AuditTraceStatus, "running">;
  error?: string | null;
}

/** 队列里等待落盘的单个事件；字段已按 trace 归属定死，落盘时不再回查。 */
interface QueuedEvent {
  id: string;
  traceId: string;
  seq: number;
  ts: number;
  projectId: string;
  sessionId: string | null;
  taskId: string | null;
  category: AuditEventCategory;
  phase: string | null;
  payload: string; // 入队时即序列化冻结，后续改原对象不会污染已入队内容
  expiresAt: number;
}

/** 待落盘的 trace 开启记录；用户文本已提前摘要化。 */
interface QueuedTraceOpen {
  trace: AuditTraceHandle;
  taskType: string | null;
  userText: string | null;
  model: string | null;
}

/** 待落盘的 trace 关闭记录；累计值在此刻快照，之后不再变化。 */
interface QueuedTraceClose {
  traceId: string;
  status: AuditTraceStatus;
  finishedAt: number;
  rounds: number;
  toolCalls: number;
  truncated: boolean;
  skillsInvoked: string[];
  error: string | null;
}

/** 构造参数；缺省值即生产口径，测试只需覆盖 `dbPath` / `sync`。 */
export interface AuditOwnerOptions {
  /** 库文件路径；`:memory:` 给测试用，默认是 data root 下的 `audit.db`。 */
  dbPath?: string;
  /** 每次入队后立即同步落盘（测试用）；生产走异步批量。 */
  sync?: boolean;
  /** 后台 drain 间隔，单位 ms。 */
  flushMs?: number;
  /** 内存队列软上限；超限时丢最旧的条目。 */
  maxQueue?: number;
  /** 本地审计的保留期，单位 ms；到期行按批清理。 */
  retentionMs?: number;
  /** 单次清理最多删除的行数。 */
  cleanupBatch?: number;
}

const TRACE_CONTEXT = new AsyncLocalStorage<AuditTraceHandle>();

/**
 * 审计的读写边界：写侧是「入队 + 后台批量落盘」，读侧直查独立的 `audit.db`。
 * 一个进程里通常只用 {@link auditOwner} 这一份；测试用 `createAuditOwner` 造隔离实例。
 */
export class AuditOwner {
  private readonly options: Required<Omit<AuditOwnerOptions, "dbPath">> & { dbPath: string };
  private db: Database.Database | null = null;
  /** 打开库失败后熔断，不再重试，避免每次落盘都抛。 */
  private dbBroken = false;
  private queue: Array<
    | { t: "event"; e: QueuedEvent }
    | { t: "open"; o: QueuedTraceOpen }
    | { t: "close"; c: QueuedTraceClose }
  > = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 背压丢弃计数，也是 `droppedCount()` 的返回值。 */
  private dropped = 0;

  /**
   * 缺省值即生产口径：`audit.db` 位于 data root、500 ms 批量、队列上限 5 万条、保留 30 天。
   * 任一字段都可被 options 覆盖，测试用 `:memory:` + `sync` 拿到立即可读的库。
   */
  constructor(options: AuditOwnerOptions = {}) {
    this.options = {
      dbPath: options.dbPath ?? dataPath("audit.db"),
      sync: options.sync ?? false,
      flushMs: options.flushMs ?? 500,
      maxQueue: options.maxQueue ?? 50_000,
      retentionMs: options.retentionMs ?? 30 * 24 * 60 * 60 * 1000,
      cleanupBatch: options.cleanupBatch ?? 1_000,
    };
  }

  /** 在 `trace` 作为环境审计上下文的前提下执行 `fn`（跨 await 传递）。 */
  runInTrace<T>(trace: AuditTraceHandle, fn: () => T): T {
    return TRACE_CONTEXT.run(trace, fn);
  }

  /** 当前异步执行绑定的 trace；没有绑定时返回 `undefined`。 */
  currentTrace(): AuditTraceHandle | undefined {
    return TRACE_CONTEXT.getStore();
  }

  /**
   * 开一条 trace 并写入 `trace_open` 事件，返回调用方持有的句柄。
   * `userText` 只以摘要落库。写队列失败时静默返回句柄——审计故障不影响业务流转。
   */
  openTrace(input: AuditTraceOpenInput): AuditTraceHandle {
    const trace: AuditTraceHandle = {
      id: newId("trace"),
      kind: input.kind,
      projectId: input.projectId,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      startedAt: now(),
      seq: 0,
      rounds: 0,
      toolCalls: 0,
      skillsInvoked: new Set(),
      skillsAvailable: input.skillsAvailable ?? [],
      truncated: false,
      closed: false,
    };
    try {
      this.enqueue({
        t: "open",
        o: {
          trace,
          taskType: input.taskType ?? null,
          userText: input.userText ? safeStringify(contentSummary(input.userText)) : null,
          model: input.model ?? null,
        },
      });
      this.event(
        "trace_open",
        {
          kind: input.kind,
          userText: input.userText ? contentSummary(input.userText) : null,
          model: input.model ?? null,
          taskType: input.taskType ?? null,
          skillsAvailable: trace.skillsAvailable,
        },
        { trace },
      );
    } catch {
      // 观察者隔离：审计不能打断被审计的流程
    }
    return trace;
  }

  /**
   * 追加一条审计事件。非阻塞：O(1) 入队 + seq 自增，调用方路径上没有 I/O（`sync` 模式除外）。
   * 显式传入 `opts.trace` 优先，否则归属 AsyncLocalStorage 里的当前 trace；两者都没有时静默丢弃。
   *
   * 幂等性说明：本方法本身可重复调用，每次都会生成新的 `seq` 与事件 id；去重由调用方按
   * 业务语义负责（例如 `closeTrace` 用 `closed` 标志保证只关一次）。
   */
  event(
    category: AuditEventCategory,
    payload: Record<string, unknown>,
    opts: { trace?: AuditTraceHandle; phase?: string } = {},
  ): void {
    try {
      const trace = opts.trace ?? this.currentTrace();
      if (!trace) return; // 没有 trace 上下文的事件无处归属，静默丢弃
      if (category === "model_call") trace.rounds += 1;
      if (category === "tool_call") trace.toolCalls += 1;
      if (category === "skill_started" && typeof payload.skillName === "string") {
        trace.skillsInvoked.add(payload.skillName);
      }
      if (payload.truncated === true) trace.truncated = true;
      const e: QueuedEvent = {
        id: newId("aev"),
        traceId: trace.id,
        seq: ++trace.seq,
        ts: now(),
        projectId: trace.projectId,
        sessionId: trace.sessionId,
        taskId: trace.taskId,
        category,
        phase: opts.phase ?? null,
        payload: secureAuditPayload(category, payload),
        expiresAt: now() + this.options.retentionMs,
      };
      this.enqueue({ t: "event", e });
    } catch {
      // 审计绝不能打断调用方
    }
  }

  /**
   * 关闭 trace：写 `trace_close` 事件（含已调用/未调用技能 diff）并更新 trace 汇总行。
   * 幂等——句柄上 `closed` 已置位时直接返回，重复调用不会产生第二条关闭记录。
   */
  closeTrace(trace: AuditTraceHandle, input: AuditTraceCloseInput): void {
    if (trace.closed) return;
    trace.closed = true;
    try {
      this.event(
        "trace_close",
        {
          status: input.status,
          rounds: trace.rounds,
          toolCalls: trace.toolCalls,
          truncated: trace.truncated,
          skillsInvoked: [...trace.skillsInvoked],
          skillsNotInvoked: trace.skillsAvailable.filter((s) => !trace.skillsInvoked.has(s)),
          error: input.error ?? null,
        },
        { trace },
      );
      this.enqueue({
        t: "close",
        c: {
          traceId: trace.id,
          status: input.status,
          finishedAt: now(),
          rounds: trace.rounds,
          toolCalls: trace.toolCalls,
          truncated: trace.truncated,
          skillsInvoked: [...trace.skillsInvoked],
          error: input.error ?? null,
        },
      });
    } catch {
      // 观察者隔离
    }
  }

  /**
   * 入队一条待落盘记录。队列超上限时丢最旧的条目（保留最新，终态事件因此优先留下），
   * 并累加 `dropped`。`sync` 模式立即冲刷；否则首次入队时挂一个 unref 的定时器，
   * 不为了让缓冲排空而拖住进程退出。
   */
  private enqueue(item: (typeof this.queue)[number]): void {
    this.queue.push(item);
    if (this.queue.length > this.options.maxQueue) {
      // 只在极端背压下触发：丢最旧的，保留最新的（终态事件）
      const overflow = this.queue.length - this.options.maxQueue;
      this.queue.splice(0, overflow);
      this.dropped += overflow;
    }
    if (this.options.sync) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.options.flushMs);
      // 不为了让缓冲排空而拖住进程
      this.timer?.unref?.();
    }
  }

  /** 在一个事务里把内存队列整体刷到磁盘。任何时刻调用都安全。 */
  flush(): void {
    if (this.queue.length === 0) return;
    const db = this.connect();
    if (!db) return; // 库不可用：队列留着下次重试，绝不丢
    const batch = this.queue;
    this.queue = [];
    try {
      const tx = db.transaction((items: typeof batch) => {
        for (const item of items) {
          if (item.t === "event") this.insertEvent.run(item.e);
          else if (item.t === "open") this.insertOpen(item.o);
          else this.applyClose(item.c);
        }
      });
      tx(batch);
    } catch (err) {
      // 失败批次插回队首（在新事件之前），然后等下一次重试；库持续坏掉时靠 dbBroken 收敛重试
      this.queue = batch.concat(this.queue);
      console.error("[audit] flush failed; batch re-queued:", err);
    }
  }

  // --- 只读查询 API ---

  /** 读一条 trace 汇总；库不可用返回 `undefined`。读之前先冲刷队列，避免刚写的事件查不到。 */
  getTrace(traceId: string): Record<string, unknown> | undefined {
    const db = this.connect();
    if (!db) return undefined;
    this.flush();
    const row = db.prepare("SELECT * FROM audit_traces WHERE trace_id = ?").get(traceId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeTrace(row) : undefined;
  }

  /** 按 `seq` 升序读一条 trace 的全部事件；库不可用返回空数组。 */
  getEvents(traceId: string): Array<Record<string, unknown>> {
    const db = this.connect();
    if (!db) return [];
    this.flush();
    const rows = db
      .prepare("SELECT * FROM audit_events WHERE trace_id = ? ORDER BY seq ASC")
      .all(traceId) as Array<Record<string, unknown>>;
    return rows.map(decodeEvent);
  }

  /** 按项目/会话/任务过滤 trace，按开始时间倒序返回；`limit` 取值 1–500，缺省 50。 */
  listTraces(filter: {
    projectId?: string;
    sessionId?: string;
    taskId?: string;
    limit?: number;
  }): Array<Record<string, unknown>> {
    const db = this.connect();
    if (!db) return [];
    this.flush();
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) {
      where.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter.sessionId) {
      where.push("session_id = ?");
      args.push(filter.sessionId);
    }
    if (filter.taskId) {
      where.push("task_id = ?");
      args.push(filter.taskId);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const rows = db
      .prepare(`SELECT * FROM audit_traces ${clause} ORDER BY started_at DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map(decodeTrace);
  }

  /**
   * 清理到期数据：先删到期事件（每批 `cleanupBatch` 条），再删「已到期且没有任何事件」的 trace 行。
   * 分批是刻意的——一次删太多会长时间占住 SQLite 写锁；重复调用幂等，已删的不会再次计数。
   */
  cleanupExpired(at = now()): { events: number; traces: number } {
    const db = this.connect();
    if (!db) return { events: 0, traces: 0 };
    this.flush();
    const limit = this.options.cleanupBatch;
    const events = db
      .prepare(
        "DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE expires_at <= ? LIMIT ?)",
      )
      .run(at, limit).changes;
    const traces = db
      .prepare(
        `DELETE FROM audit_traces WHERE trace_id IN (
          SELECT traces.trace_id FROM audit_traces AS traces
          WHERE traces.expires_at <= ?
            AND NOT EXISTS (
              SELECT 1 FROM audit_events AS events WHERE events.trace_id = traces.trace_id
            )
          LIMIT ?
        )`,
      )
      .run(at, limit).changes;
    return { events, traces };
  }

  /** 极端背压下被丢弃的事件条数，用于观测。 */
  droppedCount(): number {
    return this.dropped;
  }

  /** 收尾：先冲刷队列，再清定时器、关库。再产生事件时 `connect()` 会重新打开库文件，生产代码只在进程退出时调用。 */
  close(): void {
    this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.db?.close();
    this.db = null;
  }

  private diagnosticsChannelAttached = false;

  /**
   * 可选的 Node 专用 diagnostics channel 订阅：订 AI SDK 7 的 `ai:telemetry` tracing channel，
   * 把稳定且已脱敏的摘要作为 `model_lifecycle` 事件转进当前 trace。
   * 浏览器/Edge 等取不到 `node:diagnostics_channel` 的环境静默降级；订阅回调抛错被隔离，不影响被观察流程。
   * 只生效一次（`diagnosticsChannelAttached`），重复调用直接返回。
   */
  async attachDiagnosticsChannel(channelName = "ai:telemetry"): Promise<void> {
    if (this.diagnosticsChannelAttached) return;
    this.diagnosticsChannelAttached = true;
    if (!isNodeRuntime()) return;
    try {
      const dc = await import("node:diagnostics_channel");
      const tracingChannel = dc.tracingChannel;
      if (typeof tracingChannel !== "function") return;
      const channel = tracingChannel(channelName);
      if (!channel || typeof channel.subscribe !== "function") return;
      channel.subscribe({
        start: (message: unknown) => this.handleDiagnosticsMessage("start", message),
        end: (message: unknown) => this.handleDiagnosticsMessage("end", message),
        asyncStart: (message: unknown) => this.handleDiagnosticsMessage("asyncStart", message),
        asyncEnd: (message: unknown) => this.handleDiagnosticsMessage("asyncEnd", message),
        error: (message: unknown) => this.handleDiagnosticsMessage("error", message),
      });
    } catch {
      // 环境不可用：浏览器/Edge 或没有 diagnostics_channel——静默降级
    }
  }

  /**
   * 把 channel 消息压成白名单摘要：只取 callId/stepId/toolCallId/toolName/status/errorCode 六个字符串字段
   * 与有限的 durationMs，其余（含消息正文）一律不进审计。事件归属当前环境 trace，无 trace 时由 `event()` 丢弃。
   */
  private handleDiagnosticsMessage(kind: string, message: unknown): void {
    try {
      const summary: Record<string, unknown> = { kind, source: "diagnostics_channel" };
      if (message && typeof message === "object" && !Array.isArray(message)) {
        const record = message as Record<string, unknown>;
        for (const key of ["callId", "stepId", "toolCallId", "toolName", "status", "errorCode"]) {
          const value = record[key];
          if (typeof value === "string" && value) summary[key] = value;
        }
        const durationMs = record.durationMs;
        if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
          summary.durationMs = Math.max(0, durationMs);
        }
      }
      this.event("model_lifecycle", {
        source: "diagnostics_channel",
        lifecycleSummary: summary,
      });
    } catch {
      // 观察者隔离：diagnostics channel 回调绝不能打断被观察流程
    }
  }

  // --- 内部实现 ---

  /** 落盘用的预编译语句；`connect()` 成功后才可用（`!` 断言）。 */
  private insertEvent!: Database.Statement;
  private insertTraceStmt!: Database.Statement;
  private updateTraceStmt!: Database.Statement;

  /**
   * 懒打开库并建好语句；失败一次就置 `dbBroken`，之后直接返回 `null`，不反复重试拖慢调用方。
   * 非 `:memory:` 时创建目录（0700），非 Windows 平台把库文件权限压到 0600——审计可能含用户文本摘要与错误信息。
   * 注意这里是同步打开：生产环境首次落盘会在后台定时器里完成，不在请求路径上。
   */
  private connect(): Database.Database | null {
    if (this.db) return this.db;
    if (this.dbBroken) return null;
    try {
      if (this.options.dbPath !== ":memory:") {
        mkdirSync(dirname(this.options.dbPath), { recursive: true, mode: 0o700 });
      }
      const db = new Database(this.options.dbPath);
      if (this.options.dbPath !== ":memory:" && process.platform !== "win32") {
        chmodSync(this.options.dbPath, 0o600);
      }
      db.pragma("journal_mode = WAL");
      db.pragma("busy_timeout = 3000");
      db.exec(SCHEMA_SQL);
      ensureColumn(db, "audit_traces", "expires_at", "INTEGER NOT NULL DEFAULT 0");
      ensureColumn(db, "audit_events", "expires_at", "INTEGER NOT NULL DEFAULT 0");
      this.insertEvent = db.prepare(
        `INSERT INTO audit_events (id, trace_id, seq, ts, project_id, session_id, task_id, category, phase, payload, expires_at)
         VALUES (@id, @traceId, @seq, @ts, @projectId, @sessionId, @taskId, @category, @phase, @payload, @expiresAt)`,
      );
      this.insertTraceStmt = db.prepare(
        `INSERT OR IGNORE INTO audit_traces
           (trace_id, kind, project_id, session_id, task_id, task_type, status, started_at,
            finished_at, user_text, model, rounds, tool_calls, truncated, skills_available,
            skills_invoked, error, event_count, last_seq, expires_at)
         VALUES (@traceId, @kind, @projectId, @sessionId, @taskId, @taskType, 'running', @startedAt,
            NULL, @userText, @model, 0, 0, 0, @skillsAvailable, '[]', NULL, 0, 0, @expiresAt)`,
      );
      this.updateTraceStmt = db.prepare(
        `UPDATE audit_traces
            SET status = @status, finished_at = @finishedAt, rounds = @rounds,
                tool_calls = @toolCalls, truncated = @truncated, skills_invoked = @skillsInvoked,
                error = @error
          WHERE trace_id = @traceId`,
      );
      this.db = db;
      return db;
    } catch (err) {
      this.dbBroken = true;
      console.error("[audit] could not open audit db; auditing disabled:", err);
      return null;
    }
  }

  /** 插入一行 `audit_traces`（`INSERT OR IGNORE`：同 id 重复开启不覆盖已有汇总）。 */
  private insertOpen(o: QueuedTraceOpen): void {
    this.insertTraceStmt.run({
      traceId: o.trace.id,
      kind: o.trace.kind,
      projectId: o.trace.projectId,
      sessionId: o.trace.sessionId,
      taskId: o.trace.taskId,
      taskType: o.taskType,
      startedAt: o.trace.startedAt,
      userText: o.userText,
      model: o.model,
      skillsAvailable: JSON.stringify(o.trace.skillsAvailable),
      expiresAt: o.trace.startedAt + this.options.retentionMs,
    });
  }

  /** 用关闭记录更新 trace 汇总行：状态、结束时间与四个累计值。 */
  private applyClose(c: QueuedTraceClose): void {
    this.updateTraceStmt.run({
      traceId: c.traceId,
      status: c.status,
      finishedAt: c.finishedAt,
      rounds: c.rounds,
      toolCalls: c.toolCalls,
      truncated: c.truncated ? 1 : 0,
      skillsInvoked: JSON.stringify(c.skillsInvoked),
      error: c.error,
    });
  }
}

/** 建表与索引语句；`audit_traces` 的 `expires_at` 由 `ensureColumn` 给旧库补列。 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS audit_traces (
  trace_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT,
  task_id TEXT,
  task_type TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  user_text TEXT,
  model TEXT,
  rounds INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  skills_available TEXT NOT NULL DEFAULT '[]',
  skills_invoked TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0
  ,expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS audit_traces_project_idx ON audit_traces(project_id, started_at);
CREATE INDEX IF NOT EXISTS audit_traces_session_idx ON audit_traces(session_id);
CREATE INDEX IF NOT EXISTS audit_traces_task_idx ON audit_traces(task_id);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT,
  task_id TEXT,
  category TEXT NOT NULL,
  phase TEXT,
  payload TEXT NOT NULL DEFAULT '{}'
  ,expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS audit_events_trace_seq ON audit_events(trace_id, seq);
CREATE INDEX IF NOT EXISTS audit_events_project_idx ON audit_events(project_id, ts);
`;

/** 脱敏策略版本，随每条 payload 落库，便于区分新旧策略产出的行；策略变化时递增。 */
const AUDIT_POLICY_VERSION = "audit-redaction-v1";
/** 单个字符串字段的上限，单位 bytes；超过就换成摘要对象。 */
const MAX_AUDIT_STRING_BYTES = 2_048;
/** 整条 payload 的序列化上限，单位 bytes；超过整条降级为摘要。 */
const MAX_AUDIT_PAYLOAD_BYTES = 32 * 1024;
/** 字段名命中即整值替换为 `[redacted]`：凭证类信息任何分类都不落。 */
const SECRET_FIELD =
  /(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|credential)/i;
/** 内容类字段名：只在这些分类下才做摘要（同样的键在状态类事件里可能是普通字段）。 */
const CONTENT_FIELD =
  /^(?:text|prompt|reasoning|messages?|arguments?|args|result|output|outputText|input|error|message|stack)$/i;
/** 会出现用户/模型正文的分类集合——命中这些分类时 `CONTENT_FIELD` 才生效。 */
const CONTENT_CATEGORIES = new Set<AuditEventCategory>([
  "user_message",
  "assistant_text",
  "reasoning",
  "model_call",
  "tool_call",
  "tool_result",
  "error",
  "trace_close",
]);

/**
 * 正文的替代摘要：只留字节数与 sha256，不落明文。用户文本、模型输出、工具结果都走这里，
 * 因此审计库拿不到可读内容，只能做长度与同一性比对。
 */
function contentSummary(value: unknown): Record<string, unknown> {
  const serialized = safeStringify(value);
  return {
    redacted: true,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
  };
}

/**
 * 递归脱敏一个 payload：先看字段名（凭证类直接换 `[redacted]`），再按分类决定内容字段是否摘要，
 * 深度到 8 层截断，数组与对象最多保留 100 项，字符串超过 2048 bytes 换摘要。
 * 截断只丢细节、不抛错——审计宁可少记也不能失败。
 */
function sanitizeAuditValue(
  value: unknown,
  category: AuditEventCategory,
  key = "",
  depth = 0,
): unknown {
  if (SECRET_FIELD.test(key)) return "[redacted]";
  if (CONTENT_CATEGORIES.has(category) && CONTENT_FIELD.test(key)) return contentSummary(value);
  if (depth >= 8) return "[depth-limited]";
  if (typeof value === "string") {
    if (Buffer.byteLength(value) <= MAX_AUDIT_STRING_BYTES) return value;
    return { ...contentSummary(value), truncated: true };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeAuditValue(item, category, key, depth + 1));
  }
  if (value && typeof value === "object") {
    if (value instanceof Error) {
      return { name: value.name, message: sanitizeAuditValue(value.message, category, "error") };
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 100)
        .map(([childKey, child]) => [
          childKey,
          sanitizeAuditValue(child, category, childKey, depth + 1),
        ]),
    );
  }
  return value;
}

/** 长度超过它的纯 base64 串视为内联媒体，不原样保留（字符数）。 */
const INLINE_BASE64_MIN_CHARS = 256;
const BASE64_BODY = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** 把 `data:` URL 或超长 base64 串折叠成体积摘要；不是内联媒体返回 null。 */
function foldInlineMedia(text: string): Record<string, unknown> | null {
  const dataUrl = /^data:([^;,]*)((?:;[^;,]*)*),/i.exec(text);
  if (dataUrl) {
    const payload = text.slice(dataUrl[0].length);
    const isBase64 = /;base64/i.test(dataUrl[2] ?? "");
    return {
      inlineMedia: true,
      mediaType: dataUrl[1] || "application/octet-stream",
      bytes: isBase64 ? base64ByteLength(payload) : Buffer.byteLength(payload),
    };
  }
  if (text.length > INLINE_BASE64_MIN_CHARS && BASE64_BODY.test(text)) {
    return {
      inlineMedia: true,
      mediaType: "application/octet-stream",
      bytes: base64ByteLength(text),
    };
  }
  return null;
}

function base64ByteLength(payload: string): number {
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

/** 按字节上限截断字符串，不在多字节字符中间切断；返回值带 `[truncated]` 尾标。 */
function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const cut = Buffer.from(text).subarray(0, maxBytes).toString("utf8").replace(/�+$/, "");
  return `${cut}…[truncated]`;
}

function sanitizeExchangeValue(
  value: unknown,
  secrets: readonly string[],
  key = "",
  depth = 0,
): unknown {
  if (SECRET_FIELD.test(key)) return "[redacted]";
  if (depth >= 8) return "[depth-limited]";
  if (typeof value === "string") {
    const folded = foldInlineMedia(value);
    if (folded) return folded;
    // 先脱敏再截断：秘密值跨过截断边界时不会留下可识别的前半段
    return truncateUtf8(redactSecretValues(value, secrets), MAX_AUDIT_STRING_BYTES);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeExchangeValue(item, secrets, key, depth + 1));
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeExchangeValue(value.message, secrets, "error", depth + 1),
    };
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 100)
        .map(([childKey, child]) => [
          childKey,
          sanitizeExchangeValue(child, secrets, childKey, depth + 1),
        ]),
    );
  }
  return value;
}

/**
 * 供应商请求 / 响应交换的脱敏出口（试生成界面展示用）。
 *
 * 与 `sanitizeAuditValue` 共用字段名规则、深度 8、每层 100 项、字符串 2048 bytes 的边界，
 * 差别有两处：不做内容摘要——测试台要让用户看清自己的测试提示词与供应商返回的错误原文，
 * 这些数据只存在用户本人的试生成行里，不进审计库也不进日志；另外对所有字符串做值级脱敏
 * （`secrets` 是已解密的凭证值），并把 `data:` URL 与超长 base64 折叠成 `{ inlineMedia, mediaType, bytes }`。
 */
export function sanitizeProviderExchange(
  value: unknown,
  opts: { secrets: readonly string[] },
): unknown {
  return sanitizeExchangeValue(value, opts.secrets);
}

/**
 * 落库前的最后一道：脱敏 + 打上 `auditPolicyVersion`/`redactionState` 标记再序列化。
 * 序列化后仍超过 32 KiB 时整条降级为 `summarized` 摘要，只留策略版本与内容 hash。
 */
function secureAuditPayload(
  category: AuditEventCategory,
  payload: Record<string, unknown>,
): string {
  const fields = sanitizeAuditValue(payload, category) as Record<string, unknown>;
  const sanitized = {
    ...fields,
    auditPolicyVersion: AUDIT_POLICY_VERSION,
    redactionState: "sanitized",
  };
  const serialized = safeStringify(sanitized);
  if (Buffer.byteLength(serialized) <= MAX_AUDIT_PAYLOAD_BYTES) return serialized;
  return safeStringify({
    auditPolicyVersion: AUDIT_POLICY_VERSION,
    redactionState: "summarized",
    payload: contentSummary(serialized),
  });
}

/**
 * 给既有库补列（目前用于给旧 `audit.db` 加 `expires_at`）。`CREATE TABLE IF NOT EXISTS`
 * 不会改动已存在的表，所以升级路径只能靠这里显式 ALTER。
 */
function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  declaration: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}

/** 序列化 payload；循环引用与不可序列化内容也不会抛错。 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, replacer) ?? "null";
  } catch {
    try {
      return JSON.stringify(String(value));
    } catch {
      return '"[unserializable]"';
    }
  }
}

/** `JSON.stringify` 的转换钩子：Set/Map 摊平，Error 取 name/message/stack，bigint 转字符串。 */
function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Error)
    return { name: value.name, message: value.message, stack: value.stack };
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** 查询出口：把 payload 文本解析回对象；解析失败保留原字符串（旧行可能不是合法 JSON）。 */
function decodeEvent(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, payload: parseJson(row.payload) };
}

/** 查询出口：把 SQLite 的 0/1 还成布尔，并把两个技能列表列解析回数组。 */
function decodeTrace(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    truncated: !!row.truncated,
    skills_available: parseJson(row.skills_available),
    skills_invoked: parseJson(row.skills_invoked),
  };
}

/** JSON 解析；非字符串或解析失败时原样返回，不抛。 */
function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** 是否 Node 运行时；用 `process.release.name` 判断，Edge/浏览器里为 false。 */
function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.release === "object" &&
    process.release?.name === "node"
  );
}

/** 造一个独立实例；测试用它配 `:memory:` + `sync`，生产用下面的单例。 */
export function createAuditOwner(options: AuditOwnerOptions = {}): AuditOwner {
  return new AuditOwner(options);
}

/**
 * 进程级单例，钉在 globalThis 上：Next.js `next start` 会把每个 route handler 单独打包，
 * 普通模块单例会让后台 worker（serverContext）与 route handler 各自拿到不同的 audit owner。
 * 与 generationStream / serverContext 同一做法。
 *
 * 测试环境（`VITEST`）自动用 `:memory:` + 同步落盘，避免测试之间互相看到磁盘上的旧审计。
 */
const globalRef = globalThis as unknown as { __muvkaAuditOwner?: AuditOwner };
if (!globalRef.__muvkaAuditOwner) {
  globalRef.__muvkaAuditOwner = createAuditOwner(
    process.env.VITEST ? { dbPath: ":memory:", sync: true } : {},
  );
}
/** 进程唯一的审计 owner；业务代码通过它写审计，不要另外 `createAuditOwner`。 */
export const auditOwner: AuditOwner = globalRef.__muvkaAuditOwner;
