import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import Database from "better-sqlite3";
import { type TelemetryMode, telemetryConfigFromEnv } from "./config";

export type TelemetryStatus = "completed" | "failed" | "cancelled";

export interface ModelTelemetryInput {
  projectId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  traceId?: string | null;
  source: string;
  providerId: string;
  model: string;
  purpose: string;
  status: TelemetryStatus;
  durationMs: number;
  timeToFirstOutputMs?: number | null;
  outputTokensPerSecond?: number | null;
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  finishReason?: string | null;
  errorCode?: string | null;
  toolCount?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  payload?: Record<string, unknown>;
}

export interface TelemetryEvent {
  id: string;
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
  durationMs: number;
  timeToFirstOutputMs: number | null;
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

export interface TelemetrySink {
  name: string;
  record(event: TelemetryEvent): void;
}

export interface TelemetryOwnerOptions {
  dbPath?: string;
  flushMs?: number;
  maxQueue?: number;
  mode?: TelemetryMode;
  sync?: boolean;
  sinks?: TelemetrySink[];
  retentionMs?: number;
  cleanupBatch?: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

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
  private dbBroken = false;
  private queue: TelemetryEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dropped = 0;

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

  droppedCount(): number {
    return this.dropped;
  }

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

  currentMode(): TelemetryMode {
    return this.mode;
  }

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

  close(): void {
    this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.db?.close();
    this.db = null;
  }

  private insertEvent!: Database.Statement;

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

function encodeEvent(event: TelemetryEvent, retentionMs: number): Record<string, unknown> {
  return {
    ...event,
    payload: JSON.stringify(event.payload),
    expiresAt: event.ts + retentionMs,
  };
}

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

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 512) : null;
}

function nonNegativeInteger(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function nonNegativeNumber(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function clampInteger(value: unknown, min: number, max: number): number {
  const parsed = nonNegativeInteger(value);
  return Math.min(Math.max(parsed || min, min), max);
}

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

export function createTelemetryOwner(options: TelemetryOwnerOptions = {}): TelemetryOwner {
  return new TelemetryOwner(options);
}

const globalRef = globalThis as unknown as { __markartlandTelemetryOwner?: TelemetryOwner };
if (!globalRef.__markartlandTelemetryOwner) {
  globalRef.__markartlandTelemetryOwner = createTelemetryOwner(
    process.env.VITEST ? { dbPath: ":memory:", sync: true } : {},
  );
}
export const telemetryOwner: TelemetryOwner = globalRef.__markartlandTelemetryOwner;
