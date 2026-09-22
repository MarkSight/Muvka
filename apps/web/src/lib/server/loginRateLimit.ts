import type { MarkArtLandDb } from "@markartland/db";
import { normalizedAccountName } from "./accountName";
import { serverContext } from "./context";
import { LOGIN_ATTEMPT_LIMIT, LOGIN_ATTEMPT_WINDOW_MS } from "./requestSecurity";

// ---------------------------------------------------------------------------
// Login rate limiting — persisted to SQLite so limits survive server restarts.
// Each request consumes independent username, IP, and pair dimensions.
// ---------------------------------------------------------------------------

type AttemptRow = { key: string; count: number; window_started_at: number };

function normalizeDimension(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

/** Build the legacy-compatible username + IP key. */
export function loginAttemptKey(username: string, ip: string): string {
  return `${normalizedAccountName(username)}|${normalizeDimension(ip)}`;
}

export function loginUsernameAttemptKey(username: string): string {
  return `username:${normalizedAccountName(username)}`;
}

export function loginIpAttemptKey(ip: string): string {
  return `ip:${normalizeDimension(ip)}`;
}

export function loginAttemptKeys(username: string, ip: string): string[] {
  return [loginAttemptKey(username, ip), loginUsernameAttemptKey(username), loginIpAttemptKey(ip)];
}

/** Consume all dimensions for one login request atomically. */
export function consumeLoginAttempts(keys: string[], timestamp = Date.now()): boolean {
  const { db } = serverContext();
  const uniqueKeys = [...new Set(keys.filter((key) => key.length > 0))];
  if (uniqueKeys.length === 0) return false;
  return db.$client.transaction(() => {
    const select = db.$client.prepare(
      "SELECT key, count, window_started_at FROM login_attempts WHERE key = ?",
    );
    const rows = uniqueKeys.map((key) => select.get(key) as AttemptRow | undefined);
    if (
      rows.some(
        (row) =>
          row &&
          timestamp - row.window_started_at < LOGIN_ATTEMPT_WINDOW_MS &&
          row.count >= LOGIN_ATTEMPT_LIMIT,
      )
    ) {
      return false;
    }

    const replace = db.$client.prepare(
      "INSERT OR REPLACE INTO login_attempts (key, count, window_started_at) VALUES (?, 1, ?)",
    );
    const increment = db.$client.prepare(
      "UPDATE login_attempts SET count = count + 1 WHERE key = ?",
    );
    rows.forEach((row, index) => {
      const key = uniqueKeys[index];
      if (!row || timestamp - row.window_started_at >= LOGIN_ATTEMPT_WINDOW_MS)
        replace.run(key, timestamp);
      else increment.run(key);
    });
    return true;
  })();
}

export function consumeLoginAttempt(key: string, timestamp = Date.now()): boolean {
  return consumeLoginAttempts([key], timestamp);
}

/** Refund only this successful request, never the source's earlier failures. */
export function refundSuccessfulLoginIp(ip: string, attemptTime: number): void {
  serverContext()
    .db.$client.prepare(
      "UPDATE login_attempts SET count = MAX(count - 1, 0) WHERE key = ? AND window_started_at <= ? AND window_started_at > ?",
    )
    .run(loginIpAttemptKey(ip), attemptTime, attemptTime - LOGIN_ATTEMPT_WINDOW_MS);
}

export function resetLoginAttempts(keys: string | string[]): void {
  const { db } = serverContext();
  const values = [
    ...new Set((Array.isArray(keys) ? keys : [keys]).filter((key) => key.length > 0)),
  ];
  if (values.length === 0) return;
  db.$client.transaction(() => {
    const statement = db.$client.prepare("DELETE FROM login_attempts WHERE key = ?");
    for (const key of values) statement.run(key);
  })();
}

/** Purge expired attempt windows (call periodically or at startup). */
export function purgeExpiredLoginAttempts(timestamp = Date.now(), db?: MarkArtLandDb): void {
  const resolvedDb = db ?? serverContext().db;
  resolvedDb.$client
    .prepare("DELETE FROM login_attempts WHERE window_started_at < ?")
    .run(timestamp - LOGIN_ATTEMPT_WINDOW_MS);
}
