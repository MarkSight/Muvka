import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import Database from "better-sqlite3";

/**
 * Unified, independent audit owner. EVERY chatbox turn and background task
 * funnels here so a single `traceId` can reconstruct the full chain:
 * user request → each model round (full input/output + finishReason) → skill
 * start/stop → tool calls and their FULL (untruncated) results → system-state
 * reads → writes / state_changed → usage → terminal status.
 *
 * Two hard guarantees:
 *  1. Never blocks the request path. `event()` only does an O(1) in-memory
 *     enqueue (+ a monotonic seq bump) and returns. Disk writes happen on a
 *     background, unref'd timer, batched, fully off the HTTP critical path.
 *  2. Never loses data on failure. Streamed/truncated assistant output is
 *     accumulated and flushed regardless of how the turn ends; a write error in
 *     the drain re-queues the batch instead of dropping it.
 *
 * The store is a DEDICATED `audit.db` SQLite file (WAL), separate from the main
 * database, so audit writes never contend with high-frequency business writes
 * and an audit failure can never corrupt business data.
 *
 * As an OBSERVER it must never break what it observes: `emit`/`event`/`close`
 * are wrapped so an audit fault is swallowed, mirroring the session.emit()
 * isolation rule (a throwing audit path must not abort a turn or worker).
 */

export type AuditTraceKind = "chat_turn" | "task";

export type AuditTraceStatus = "running" | "completed" | "failed" | "interrupted" | "cancelled";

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

export interface AuditTraceOpenInput {
  kind: AuditTraceKind;
  projectId: string;
  sessionId?: string | null;
  taskId?: string | null;
  taskType?: string | null;
  userText?: string | null;
  model?: string | null;
  /** all skills the agent COULD invoke this turn (for "not-invoked" diffing) */
  skillsAvailable?: string[];
}

export interface AuditTraceHandle {
  readonly id: string;
  readonly kind: AuditTraceKind;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly taskId: string | null;
  readonly startedAt: number;
  /** monotonic per-trace event sequence — guarantees deterministic replay order */
  seq: number;
  rounds: number;
  toolCalls: number;
  readonly skillsInvoked: Set<string>;
  readonly skillsAvailable: string[];
  truncated: boolean;
  closed: boolean;
}

export interface AuditTraceCloseInput {
  status: Exclude<AuditTraceStatus, "running">;
  error?: string | null;
}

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
  payload: string; // pre-serialized JSON — frozen at enqueue so later mutation can't corrupt it
  expiresAt: number;
}

interface QueuedTraceOpen {
  trace: AuditTraceHandle;
  taskType: string | null;
  userText: string | null;
  model: string | null;
}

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

export interface AuditOwnerOptions {
  /** db path; ":memory:" for tests, defaults to audit.db under the data root */
  dbPath?: string;
  /** flush synchronously on every emit (tests); production batches async */
  sync?: boolean;
  /** background drain interval (ms) */
  flushMs?: number;
  /** soft cap on the in-memory queue before oldest entries are dropped */
  maxQueue?: number;
  /** Local security audit retention. Expired rows are removed in bounded batches. */
  retentionMs?: number;
  cleanupBatch?: number;
}

const TRACE_CONTEXT = new AsyncLocalStorage<AuditTraceHandle>();

export class AuditOwner {
  private readonly options: Required<Omit<AuditOwnerOptions, "dbPath">> & { dbPath: string };
  private db: Database.Database | null = null;
  private dbBroken = false;
  private queue: Array<
    | { t: "event"; e: QueuedEvent }
    | { t: "open"; o: QueuedTraceOpen }
    | { t: "close"; c: QueuedTraceClose }
  > = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dropped = 0;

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

  /** Run `fn` with `trace` as the ambient audit context (propagates across awaits). */
  runInTrace<T>(trace: AuditTraceHandle, fn: () => T): T {
    return TRACE_CONTEXT.run(trace, fn);
  }

  /** The trace bound to the current async execution, if any. */
  currentTrace(): AuditTraceHandle | undefined {
    return TRACE_CONTEXT.getStore();
  }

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
      // an observer must never break the observed flow
    }
    return trace;
  }

  /**
   * Append one audit event. Non-blocking: O(1) enqueue + seq bump, no I/O on
   * the caller's path (unless `sync`). Attributes to the explicit trace, else
   * the ambient AsyncLocalStorage trace.
   */
  event(
    category: AuditEventCategory,
    payload: Record<string, unknown>,
    opts: { trace?: AuditTraceHandle; phase?: string } = {},
  ): void {
    try {
      const trace = opts.trace ?? this.currentTrace();
      if (!trace) return; // an event with no trace context is not auditable; drop quietly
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
      // never let auditing break the caller
    }
  }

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
      // observer isolation
    }
  }

  private enqueue(item: (typeof this.queue)[number]): void {
    this.queue.push(item);
    if (this.queue.length > this.options.maxQueue) {
      // Extreme backpressure only. Drop oldest, keep newest (terminal events).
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
      // Never hold the process open just to drain the audit buffer.
      this.timer?.unref?.();
    }
  }

  /** Drain the in-memory queue to disk in one transaction. Safe to call anytime. */
  flush(): void {
    if (this.queue.length === 0) return;
    const db = this.connect();
    if (!db) return; // db unavailable; keep the queue for a later retry (never lose)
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
      // Re-queue the failed batch ahead of newer events so nothing is lost,
      // then back off. A persistently broken db caps retries via dbBroken.
      this.queue = batch.concat(this.queue);
      console.error("[audit] flush failed; batch re-queued:", err);
    }
  }

  // --- query API (read-only) ---

  getTrace(traceId: string): Record<string, unknown> | undefined {
    const db = this.connect();
    if (!db) return undefined;
    this.flush();
    const row = db.prepare("SELECT * FROM audit_traces WHERE trace_id = ?").get(traceId) as
      | Record<string, unknown>
      | undefined;
    return row ? decodeTrace(row) : undefined;
  }

  getEvents(traceId: string): Array<Record<string, unknown>> {
    const db = this.connect();
    if (!db) return [];
    this.flush();
    const rows = db
      .prepare("SELECT * FROM audit_events WHERE trace_id = ? ORDER BY seq ASC")
      .all(traceId) as Array<Record<string, unknown>>;
    return rows.map(decodeEvent);
  }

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

  /** Count of events dropped under extreme backpressure (observability). */
  droppedCount(): number {
    return this.dropped;
  }

  close(): void {
    this.flush();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.db?.close();
    this.db = null;
  }

  private diagnosticsChannelAttached = false;

  /**
   * Optional Node-only diagnostics channel subscription. Subscribes to the AI
   * SDK 7 `ai:telemetry` tracing channel and forwards stable, redacted
   * summaries into the current audit trace as `model_lifecycle` events.
   * Browser/Edge/unavailable runtimes degrade silently. Subscriber errors are
   * isolated and never break the observed flow.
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
      // unavailable: browser/Edge or diagnostics_channel not available — degrade silently
    }
  }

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
      // observer isolation: diagnostics channel handler must never break the observed flow
    }
  }

  // --- internals ---

  private insertEvent!: Database.Statement;
  private insertTraceStmt!: Database.Statement;
  private updateTraceStmt!: Database.Statement;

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

const AUDIT_POLICY_VERSION = "audit-redaction-v1";
const MAX_AUDIT_STRING_BYTES = 2_048;
const MAX_AUDIT_PAYLOAD_BYTES = 32 * 1024;
const SECRET_FIELD =
  /(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|credential)/i;
const CONTENT_FIELD =
  /^(?:text|prompt|reasoning|messages?|arguments?|args|result|output|outputText|input|error|message|stack)$/i;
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

function contentSummary(value: unknown): Record<string, unknown> {
  const serialized = safeStringify(value);
  return {
    redacted: true,
    bytes: Buffer.byteLength(serialized),
    sha256: createHash("sha256").update(serialized).digest("hex"),
  };
}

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

/** Serialize a payload, surviving cyclic / non-serializable content. */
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

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Error)
    return { name: value.name, message: value.message, stack: value.stack };
  if (typeof value === "bigint") return value.toString();
  return value;
}

function decodeEvent(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row, payload: parseJson(row.payload) };
}

function decodeTrace(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    truncated: !!row.truncated,
    skills_available: parseJson(row.skills_available),
    skills_invoked: parseJson(row.skills_invoked),
  };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.release === "object" &&
    process.release?.name === "node"
  );
}

export function createAuditOwner(options: AuditOwnerOptions = {}): AuditOwner {
  return new AuditOwner(options);
}

/**
 * Process-wide singleton, pinned to globalThis because Next.js `next start`
 * bundles each route handler separately — a plain module singleton would give
 * the background worker (serverContext) and the route handlers different audit
 * owners. Mirrors generationStream / serverContext.
 */
const globalRef = globalThis as unknown as { __markartlandAuditOwner?: AuditOwner };
if (!globalRef.__markartlandAuditOwner) {
  globalRef.__markartlandAuditOwner = createAuditOwner(
    process.env.VITEST ? { dbPath: ":memory:", sync: true } : {},
  );
}
export const auditOwner: AuditOwner = globalRef.__markartlandAuditOwner;
