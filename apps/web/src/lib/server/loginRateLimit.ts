import type { MarkArtLandDb } from "@markartland/db";
import { serverContext } from "./context";
import { LOGIN_ATTEMPT_LIMIT, LOGIN_ATTEMPT_WINDOW_MS } from "./requestSecurity";

// ---------------------------------------------------------------------------
// Login rate limiting — persisted to SQLite so limits survive server restarts.
// Keyed by a composite of username + client IP for dual-dimension protection.
// ---------------------------------------------------------------------------

type AttemptRow = { key: string; count: number; window_started_at: number };

/**
 * Build a composite rate-limit key from username and client IP.
 * Both dimensions are limited independently: an attacker rotating usernames
 * from one IP still trips the IP-scoped limit, and vice versa.
 */
export function loginAttemptKey(username: string, ip: string): string {
  return `${username.toLocaleLowerCase("en-US")}|${ip}`;
}

export function consumeLoginAttempt(key: string, timestamp = Date.now()): boolean {
  const { db } = serverContext();
  const row = db.$client
    .prepare("SELECT key, count, window_started_at FROM login_attempts WHERE key = ?")
    .get(key) as AttemptRow | undefined;

  if (!row || timestamp - row.window_started_at >= LOGIN_ATTEMPT_WINDOW_MS) {
    db.$client
      .prepare(
        "INSERT OR REPLACE INTO login_attempts (key, count, window_started_at) VALUES (?, 1, ?)",
      )
      .run(key, timestamp);
    return true;
  }
  if (row.count >= LOGIN_ATTEMPT_LIMIT) return false;
  db.$client.prepare("UPDATE login_attempts SET count = count + 1 WHERE key = ?").run(key);
  return true;
}

export function resetLoginAttempts(key: string): void {
  const { db } = serverContext();
  db.$client.prepare("DELETE FROM login_attempts WHERE key = ?").run(key);
}

/** Purge expired attempt windows (call periodically or at startup). */
export function purgeExpiredLoginAttempts(timestamp = Date.now(), db?: MarkArtLandDb): void {
  const resolvedDb = db ?? serverContext().db;
  resolvedDb.$client
    .prepare("DELETE FROM login_attempts WHERE window_started_at < ?")
    .run(timestamp - LOGIN_ATTEMPT_WINDOW_MS);
}
