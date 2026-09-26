/**
 * 模型调用埋点的写入 owner：把一次调用的耗时、吞吐、token 明细与结束原因写进独立的 `telemetry.db`，
 * 用 traceId 与审计记录串联。
 *
 * 数据通道：`llm.ts` 的 recordModelTelemetry → 本模块 → `ai_telemetry_events` 表 → 遥测查询路由
 * （`GET /api/projects/[projectId]/telemetry`）与可选 sinks。
 * 隐私边界：只存调用元数据；payload 里提示词/输出/推理等正文字段被丢弃，凭证类字段一律丢弃，
 * 字符串截到 512 字符（见 `sanitizePayload`）。
 * 性能/时序：入队 O(1)，落盘在后台 unref 定时器里批量做；`recordModelCall` 永不抛错，
 * 库打不开就熔断（`dbBroken`），队列超限丢最旧事件并计数。
 * 单例：与 `auditOwner` 同理钉在 globalThis，避免 Next.js 分包后各路由拿到不同实例；
 * `VITEST` 环境自动用 `:memory:` + 同步落盘。
 */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import Database from "better-sqlite3";
import { type TelemetryMode, telemetryConfigFromEnv } from "./config";

/** 一次模型调用的终态；只有这三种，取消也算 `cancelled`。 */
export type TelemetryStatus = "completed" | "failed" | "cancelled";

/**
 * 记录一次模型调用所需的输入。时间类字段单位都是 ms，token 类字段是原始计数。
 * `source`/`purpose` 是稳定分类字符串（如 `agent_chat`、`agent_turn`），用于聚合而不是展示。
 */
export interface ModelTelemetryInput {
  /** 归属项目；系统级调用可为 null。 */
  projectId?: string | null;
  /** 对话会话 id；非会话调用为 null。 */
  sessionId?: string | null;
  /** 后台任务 id；非任务调用为 null。 */
  taskId?: string | null;
  /** 审计 trace id，与 audit 记录串联。 */
  traceId?: string | null;
  /** 调用来源分类（如 `agent_chat`）。 */
  source: string;
  providerId: string;
  model: string;
  /** 调用用途（策略行 key，如 `agent_turn`），决定超时与输出上限。 */
  purpose: string;
  status: TelemetryStatus;
  /** 调用总耗时，单位 ms。 */
  durationMs: number;
  /** 首个输出 token 的到达耗时，单位 ms；未产出为 null。 */
  timeToFirstOutputMs?: number | null;
  /** 输出吞吐，单位 token/s；耗时为 0 或无输出时为 null。 */
  outputTokensPerSecond?: number | null;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** 模型结束原因（如 `stop`、`length`）；未拿到响应为 null。 */
  finishReason?: string | null;
  /** 失败分类码，与 llm.ts 的错误码对齐。 */
  errorCode?: string | null;
  /** 本轮工具数量。 */
  toolCount?: number;
  /** 本轮实际允许的输出 token 上限。 */
  maxOutputTokens?: number;
  /** 策略超时时间，单位 ms。 */
  timeoutMs?: number;
  /** 附加元数据；只保留非敏感、非正文的键值（见 `sanitizePayload`）。 */
  payload?: Record<string, unknown>;
}

/** 落库并从库中读回的埋点事件；字段与输入一一对应，缺失值已归一。 */
export interface TelemetryEvent {
  id: string;
  /** 事件时间，epoch ms。 */
  ts: number;
  projectId: string | null;
  sessionId: string | null;
  taskId: string | null;
  traceId: string | null;
  source: string;
  providerId: string;
  model: string;
  purpose: string;
  status: TelemetryStatus;
  /** 调用总耗时，单位 ms。 */
  durationMs: number;
  /** 首输出耗时，单位 ms；null = 未产出。 */
  timeToFirstOutputMs: number | null;
  /** 输出吞吐，单位 token/s；null = 不可计算。 */
  outputTokensPerSecond: number | null;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  finishReason: string | null;
  errorCode: string | null;
  toolCount: number;
  maxOutputTokens: number;
  timeoutMs: number;
  payload: Record<string, unknown>;
}

/** 事件出口；`record` 抛错由 owner 吞掉并计入 `dropped`，不影响其他 sink。 */
export interface TelemetrySink {
  name: string;
  record(event: TelemetryEvent): void;
}

/** 构造参数；缺省值即生产口径，测试常用 `dbPath` + `sync` + `mode`。 */
export interface TelemetryOwnerOptions {
  dbPath?: string;
  /** 后台 drain 间隔，单位 ms。 */
  flushMs?: number;
  /** 内存队列软上限；超限丢最旧事件。 */
  maxQueue?: number;
  /** 覆盖环境变量解析出的模式。 */
  mode?: TelemetryMode;
  /** 每次入队立即同步落盘（测试用）。 */
  sync?: boolean;
  /** 附加事件出口；按注册顺序同步调用。 */
  sinks?: TelemetrySink[];
  /** 保留期，单位 ms；到期行按批清理。 */
  retentionMs?: number;
  /** 单次清理最多删除的行数。 */
  cleanupBatch?: number;
}

/** `listEvents` 的缺省返回条数。 */
const DEFAULT_LIMIT = 50;
/** `listEvents` 的条数上限，防止一次拉爆接口。 */
const MAX_LIMIT = 500;

/**
 * 埋点的写入与查询 owner。`mode === "off"` 时写入与查询都是空操作；
 * 其余模式写本地 `telemetry.db`，同时把事件分发给 sinks。
 */
export class TelemetryOwner {
  private readonly dbPath: string;
  private readonly flushMs: number;
  private readonly maxQueue: number;
  private readonly sync: boolean;
  private readonly sinks: TelemetrySink[];
  private readonly retentionMs: number;
  private readonly cleanupBatch: number;
  private mode: TelemetryMode;
  private db: Database.Database | null = null;
  /** 打开库失败后熔断，不再重试，避免每次落盘都抛。 */
  private dbBroken = false;
  private queue: TelemetryEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** 入队/落盘/sink 失败的累计计数，也是 `droppedCount()` 的返回值。 */
  private dropped = 0;

  /** 缺省值即生产口径；`mode` 先看 options，再看 `MARKARTLAND_TELEMETRY`。 */
  constructor(options: TelemetryOwnerOptions = {}) {
    const config = telemetryConfigFromEnv();
    this.mode = options.mode ?? config.mode;
    this.dbPath = options.dbPath ?? dataPath("telemetry.db");
    this.flushMs = options.flushMs ?? 500;
    this.maxQueue = options.maxQueue ?? 50_000;
    this.sync = options.sync ?? false;
    this.sinks = options.sinks ?? [];
    this.retentionMs = options.retentionMs ?? 30 * 24 * 60 * 60 * 1000;
    this.cleanupBatch = options.cleanupBatch ?? 1_000;
  }

  /**
   * 记录一次模型调用。`mode === "off"` 时直接返回；入库事件同时分发给每个 sink。
   * 本方法不抛错：归一化、入队或任一 sink 失败都只累加 `dropped`。幂等性由调用方负责——
   * 同一调用重复上报会产生多条事件。
   */
  recordModelCall(input: ModelTelemetryInput): void {
    if (this.mode === "off") return;
    try {
      const event = normalizeEvent(input);
      this.enqueue(event);
      for (const sink of this.sinks) {
        try {
          sink.record(event);
        } catch {
          this.dropped += 1;
        }
      }
    } catch {
      this.dropped += 1;
    }
  }

  /**
   * 按项目/会话/任务/trace 过滤事件，按时间倒序返回；`limit` 收敛到 1–500，缺省 50。
   * 库不可用或模式为 off 时返回空数组。读之前先冲刷队列，保证刚记录的事件可见。
   */
  listEvents(filter: {
    projectId?: string;
    sessionId?: string;
    taskId?: string;
    traceId?: string;
    limit?: number;
  }): TelemetryEvent[] {
    if (this.mode === "off") return [];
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
    if (filter.traceId) {
      where.push("trace_id = ?");
      args.push(filter.traceId);
    }
    const limit = clampInteger(filter.limit ?? DEFAULT_LIMIT, 1, MAX_LIMIT);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM ai_telemetry_events ${clause} ORDER BY ts DESC LIMIT ?`)
      .all(...args, limit) as Record<string, unknown>[];
    return rows.map(decodeEvent);
  }

  /** 采集/落盘失败被丢弃的事件数，遥测路由把它和事件一起返回，便于判断数据缺口。 */
  droppedCount(): number {
    return this.dropped;
  }

  /**
   * 清理到期事件，单批最多 `cleanupBatch` 行；返回本次删除条数。
   * 分批是刻意的（一次删太多会长时间占住 SQLite 写锁），重复调用幂等。
   */
  cleanupExpired(at = now()): number {
    const db = this.connect();
    if (!db) return 0;
    this.flush();
    return db
      .prepare(
        "DELETE FROM ai_telemetry_events WHERE id IN (SELECT id FROM ai_telemetry_events WHERE expires_at <= ? LIMIT ?)",
      )
      .run(at, this.cleanupBatch).changes;
  }

  /** 当前生效模式（`off` / `local` / `otlp`），供遥测路由展示。 */
  currentMode(): TelemetryMode {
    return this.mode;
  }

  /**
   * 在一个事务里把内存队列刷到磁盘。库不可用或模式为 off 时直接返回（队列留着下次重试）。
   * 落盘失败时批次插回队首重试，同时把条数计进 `dropped`——这批事件已至少失败一次，
   * `dropped` 是「未成功持久化」的计数，不代表最终一定丢。
   */
  flush(): void {
    if (this.mode === "off" || this.queue.length === 0) return;
    const db = this.connect();
    if (!db) return;
    const batch = this.queue;
    this.queue = [];
    try {
      const tx = db.transaction((items: TelemetryEvent[]) => {
        for (const event of items) this.insertEvent.run(encodeEvent(event, this.retentionMs));
      });
      tx(batch);
    } catch (error) {
      this.queue = batch.concat(this.queue);
      this.dropped += batch.length;
      console.error("[telemetry] flush failed; batch re-queued:", error);
    }
  }

  /** 收尾：先冲刷队列，再清定时器、关库。再产生事件时 `connect()` 会重新打开库文件，生产代码只在进程退出时调用。 */
  close(): void {
    this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.db?.close();
    this.db = null;
  }

  /** 落盘用的预编译语句；`connect()` 成功后才可用（`!` 断言）。 */
  private insertEvent!: Database.Statement;

  /**
   * 入队一条事件。队列超上限丢最旧条目并计数；`sync` 模式立即冲刷；
   * 否则首次入队时挂 unref 定时器，不为了让缓冲排空而拖住进程退出。
   */
  private enqueue(event: TelemetryEvent): void {
    this.queue.push(event);
    if (this.queue.length > this.maxQueue) {
      const overflow = this.queue.length - this.maxQueue;
      this.queue.splice(0, overflow);
      this.dropped += overflow;
    }
    if (this.sync) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushMs);
      this.timer?.unref?.();
    }
  }

  /**
   * 懒打开库并建好语句；失败一次就置 `dbBroken` 并把这批队列计进 `dropped`，之后直接返回 `null`。
   * 非 `:memory:` 时创建目录（0700），非 Windows 平台把库文件权限压到 0600。
   * 建表后显式补 `expires_at` 列——旧库的 `CREATE TABLE IF NOT EXISTS` 不会加列。
   */
  private connect(): Database.Database | null {
    if (this.db) return this.db;
    if (this.dbBroken) return null;
    try {
      if (this.dbPath !== ":memory:") {
        mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
      }
      const db = new Database(this.dbPath);
      if (this.dbPath !== ":memory:" && process.platform !== "win32") {
        chmodSync(this.dbPath, 0o600);
      }
      db.pragma("journal_mode = WAL");
      db.pragma("busy_timeout = 3000");
      db.exec(SCHEMA_SQL);
      const columns = db.prepare("PRAGMA table_info(ai_telemetry_events)").all() as Array<{
        name: string;
      }>;
      if (!columns.some((entry) => entry.name === "expires_at")) {
        db.exec("ALTER TABLE ai_telemetry_events ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
      }
      this.insertEvent = db.prepare(
        `INSERT INTO ai_telemetry_events (
          id, ts, project_id, session_id, task_id, trace_id, source, provider_id, model, purpose,
          status, duration_ms, time_to_first_output_ms, output_tokens_per_second,
          prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens,
          finish_reason, error_code, tool_count, max_output_tokens, timeout_ms, payload, expires_at
        ) VALUES (
          @id, @ts, @projectId, @sessionId, @taskId, @traceId, @source, @providerId, @model, @purpose,
          @status, @durationMs, @timeToFirstOutputMs, @outputTokensPerSecond,
          @promptTokens, @completionTokens, @cacheReadTokens, @cacheWriteTokens,
          @finishReason, @errorCode, @toolCount, @maxOutputTokens, @timeoutMs, @payload, @expiresAt
        )`,
      );
      this.db = db;
      return db;
    } catch (error) {
      this.dbBroken = true;
      this.dropped += this.queue.length;
      console.error("[telemetry] could not open telemetry db; telemetry disabled:", error);
      return null;
    }
  }
}

/** 建表与索引语句；`expires_at` 由 `connect()` 给旧库补列。 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ai_telemetry_events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  project_id TEXT,
  session_id TEXT,
  task_id TEXT,
  trace_id TEXT,
  source TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  purpose TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  time_to_first_output_ms INTEGER,
  output_tokens_per_second REAL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  finish_reason TEXT,
  error_code TEXT,
  tool_count INTEGER NOT NULL DEFAULT 0,
  max_output_tokens INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_telemetry_project_idx ON ai_telemetry_events(project_id, ts);
CREATE INDEX IF NOT EXISTS ai_telemetry_trace_idx ON ai_telemetry_events(trace_id);
CREATE INDEX IF NOT EXISTS ai_telemetry_session_idx ON ai_telemetry_events(session_id);
CREATE INDEX IF NOT EXISTS ai_telemetry_task_idx ON ai_telemetry_events(task_id);
`;

/**
 * 把调用方输入归一成落库事件：id 与时间戳在此生成；空/超长字符串归一为 null（上限 512 字符）；
 * 负数与非有限数按 0 处理；payload 走 `sanitizePayload` 剥离正文与凭证。
 * `timeToFirstOutputMs` / `outputTokensPerSecond` 保持三态：null 表示「不可计算」，0 表示实测为 0。
 */
function normalizeEvent(input: ModelTelemetryInput): TelemetryEvent {
  return {
    id: newId("tel"),
    ts: now(),
    projectId: cleanString(input.projectId),
    sessionId: cleanString(input.sessionId),
    taskId: cleanString(input.taskId),
    traceId: cleanString(input.traceId),
    source: cleanString(input.source) ?? "unknown",
    providerId: cleanString(input.providerId) ?? "unknown",
    model: cleanString(input.model) ?? "unknown",
    purpose: cleanString(input.purpose) ?? "unknown",
    status: input.status,
    durationMs: nonNegativeInteger(input.durationMs),
    timeToFirstOutputMs:
      input.timeToFirstOutputMs === null || input.timeToFirstOutputMs === undefined
        ? null
        : nonNegativeInteger(input.timeToFirstOutputMs),
    outputTokensPerSecond:
      input.outputTokensPerSecond === null || input.outputTokensPerSecond === undefined
        ? null
        : nonNegativeNumber(input.outputTokensPerSecond),
    promptTokens: nonNegativeInteger(input.promptTokens ?? 0),
    completionTokens: nonNegativeInteger(input.completionTokens ?? 0),
    cacheReadTokens: nonNegativeInteger(input.cacheReadTokens ?? 0),
    cacheWriteTokens: nonNegativeInteger(input.cacheWriteTokens ?? 0),
    finishReason: cleanString(input.finishReason),
    errorCode: cleanString(input.errorCode),
    toolCount: nonNegativeInteger(input.toolCount ?? 0),
    maxOutputTokens: nonNegativeInteger(input.maxOutputTokens ?? 0),
    timeoutMs: nonNegativeInteger(input.timeoutMs ?? 0),
    payload: sanitizePayload(input.payload),
  };
}

/** 落库编码：payload 转 JSON 文本，并按保留期算出 `expiresAt`（事件时间 + retentionMs）。 */
function encodeEvent(event: TelemetryEvent, retentionMs: number): Record<string, unknown> {
  return {
    ...event,
    payload: JSON.stringify(event.payload),
    expiresAt: event.ts + retentionMs,
  };
}

/**
 * 查询出口：把 DB 行还原成 {@link TelemetryEvent}，列名转驼峰、数值归一、payload 解析回对象。
 * 状态列缺失时按 `failed`；列值不做枚举校验，原样透传（写入侧保证了取值）。
 */
function decodeEvent(row: Record<string, unknown>): TelemetryEvent {
  return {
    id: String(row.id),
    ts: nonNegativeInteger(row.ts),
    projectId: cleanString(row.project_id),
    sessionId: cleanString(row.session_id),
    taskId: cleanString(row.task_id),
    traceId: cleanString(row.trace_id),
    source: String(row.source ?? ""),
    providerId: String(row.provider_id ?? ""),
    model: String(row.model ?? ""),
    purpose: String(row.purpose ?? ""),
    status: String(row.status ?? "failed") as TelemetryStatus,
    durationMs: nonNegativeInteger(row.duration_ms),
    timeToFirstOutputMs:
      row.time_to_first_output_ms === null ? null : nonNegativeInteger(row.time_to_first_output_ms),
    outputTokensPerSecond:
      row.output_tokens_per_second === null
        ? null
        : nonNegativeNumber(row.output_tokens_per_second),
    promptTokens: nonNegativeInteger(row.prompt_tokens),
    completionTokens: nonNegativeInteger(row.completion_tokens),
    cacheReadTokens: nonNegativeInteger(row.cache_read_tokens),
    cacheWriteTokens: nonNegativeInteger(row.cache_write_tokens),
    finishReason: cleanString(row.finish_reason),
    errorCode: cleanString(row.error_code),
    toolCount: nonNegativeInteger(row.tool_count),
    maxOutputTokens: nonNegativeInteger(row.max_output_tokens),
    timeoutMs: nonNegativeInteger(row.timeout_ms),
    payload: parsePayload(row.payload),
  };
}

/** 字符串归一：非字符串或 trim 后为空返回 `null`，否则截到 512 字符。 */
function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : null;
}

/** 非负整数归一：非有限数或 ≤ 0 归 0，正数四舍五入。 */
function nonNegativeInteger(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

/** 非负浮点归一：非有限数或 ≤ 0 归 0；吞吐类指标用它（不做取整）。 */
function nonNegativeNumber(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** 把 limit 之类的整数收敛到 `[min, max]`；0/NaN/负数一律取 `min`。 */
function clampInteger(value: unknown, min: number, max: number): number {
  const parsed = nonNegativeInteger(value);
  return Math.min(Math.max(parsed || min, min), max);
}

/**
 * payload 白名单脱敏：凭证类字段名与正文类字段名（input/prompt/output/text/reasoning/messages/
 * arguments/result 等）整键丢弃；字符串截到 512 字符；只保留字符串/数字/布尔/null，其余类型丢弃。
 * 递归只做一层——嵌套对象不会被展开，直接丢掉。
 */
function sanitizePayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (
      /(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|credential)/i.test(key) ||
      [
        "input",
        "inputs",
        "prompt",
        "prompts",
        "output",
        "outputs",
        "text",
        "reasoning",
        "messages",
        "arguments",
        "result",
      ].includes(key)
    ) {
      continue;
    }
    if (typeof value === "string") out[key] = value.slice(0, 512);
    else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    }
  }
  return out;
}

/** 解析 payload 列；非字符串、非法 JSON 或不是对象时返回空对象（查询不因此失败）。 */
function parsePayload(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 造一个独立实例；测试用它配 `:memory:` + `sync`。 */
export function createTelemetryOwner(options: TelemetryOwnerOptions = {}): TelemetryOwner {
  return new TelemetryOwner(options);
}

/**
 * 进程级单例，钉在 globalThis 上：Next.js `next start` 会把每个 route handler 单独打包，
 * 普通模块单例会让 worker 与 route handler 各自持有不同的 owner（与 auditOwner 同一做法）。
 * 测试环境（`VITEST`）自动用 `:memory:` + 同步落盘。
 */
const globalRef = globalThis as unknown as { __markartlandTelemetryOwner?: TelemetryOwner };
if (!globalRef.__markartlandTelemetryOwner) {
  globalRef.__markartlandTelemetryOwner = createTelemetryOwner(
    process.env.VITEST ? { dbPath: ":memory:", sync: true } : {},
  );
}
/** 进程唯一的埋点 owner；业务代码只应通过它记录。 */
export const telemetryOwner: TelemetryOwner = globalRef.__markartlandTelemetryOwner;
