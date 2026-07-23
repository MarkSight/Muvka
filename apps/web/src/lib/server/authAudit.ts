import { newId, now } from "@markartland/shared";
import { serverContext } from "./context";

/**
 * Lightweight auth audit trail. Records authentication lifecycle events
 * (login success/failure, logout, password change, rate-limit hits) into a
 * dedicated `auth_audit` table in the main database.
 *
 * Design constraints:
 *  - Never throws: audit failures are swallowed so they can't break auth flows.
 *  - Synchronous writes (better-sqlite3): auth events are low-frequency, so the
 *    O(1) insert cost is negligible on the request path.
 */

export type AuthAuditEvent =
  | "login_success"
  | "login_failure"
  | "login_rate_limited"
  | "logout"
  | "password_change"
  | "registration";

export interface AuthAuditEntry {
  event: AuthAuditEvent;
  username?: string | null;
  userId?: string | null;
  ip?: string | null;
  detail?: string | null;
}

export function emitAuthAudit(entry: AuthAuditEntry): void {
  try {
    const { db } = serverContext();
    db.$client
      .prepare(
        `INSERT INTO auth_audit (id, ts, event, username, user_id, ip, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId("aad"),
        now(),
        entry.event,
        entry.username ?? null,
        entry.userId ?? null,
        entry.ip ?? null,
        entry.detail ?? null,
      );
  } catch {
    // Observer isolation: never let auditing break the auth flow.
  }
}

/** Retrieve recent auth audit entries (newest first). */
export function listAuthAudit(limit = 100): Array<{
  id: string;
  ts: number;
  event: string;
  username: string | null;
  userId: string | null;
  ip: string | null;
  detail: string | null;
}> {
  try {
    const { db } = serverContext();
    return db.$client
      .prepare("SELECT * FROM auth_audit ORDER BY ts DESC LIMIT ?")
      .all(Math.min(limit, 500)) as Array<{
      id: string;
      ts: number;
      event: string;
      username: string | null;
      userId: string | null;
      ip: string | null;
      detail: string | null;
    }>;
  } catch {
    return [];
  }
}
