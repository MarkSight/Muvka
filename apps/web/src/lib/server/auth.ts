import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { authSessions, users } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, eq, gt, lt, or, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { serverContext } from "./context";

const COOKIE = "mal_uid";
export const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
const SESSION_COOKIE_MAX_AGE_MS = SESSION_COOKIE_MAX_AGE_SECONDS * 1000;

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    expires: new Date(Date.now() + SESSION_COOKIE_MAX_AGE_SECONDS * 1000),
  };
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 32).toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, "hex");
  // `Buffer.from(…, "hex")` silently truncates at the first invalid pair, so a
  // stored hash that isn't exactly 32 bytes yields a short buffer and
  // timingSafeEqual THROWS ("Input buffers must have the same byte length").
  // That turned a bad/legacy credential row into a 500 out of /auth/login and
  // /auth/password instead of a clean invalid_credentials.
  if (expected.length !== candidate.length) return false;
  return timingSafeEqual(candidate, expected);
}

export type UserRole = "admin" | "user";

/**
 * Local login: verifies an existing account. Only an empty installation may
 * initialize its first account; that account becomes the system administrator.
 */
export function loginOrRegister(name: string, password: string) {
  const { db } = serverContext();
  const existing = db.select().from(users).where(eq(users.name, name)).get();
  if (existing) {
    if (!verifyPassword(password, existing.passwordHash)) {
      throw new Error("invalid_credentials");
    }
    return existing;
  }

  const initializeFirstAdmin = db.$client.transaction(() => {
    const count = db.select({ count: sql<number>`count(*)` }).from(users).get()?.count ?? 0;
    if (count > 0) throw new Error("registration_closed");
    const user = {
      id: newId("usr"),
      name,
      passwordHash: hashPassword(password),
      role: "admin" as const,
      locale: "en",
      createdAt: now(),
    };
    db.insert(users).values(user).run();
    return user;
  });
  return initializeFirstAdmin();
}

export function createUserByAdmin(name: string, password: string, role: UserRole = "user") {
  const { db } = serverContext();
  const user = {
    id: newId("usr"),
    name,
    passwordHash: hashPassword(password),
    role,
    locale: "en",
    createdAt: now(),
  };
  db.insert(users).values(user).run();
  return user;
}

function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Drop sessions that can never authenticate again. Without this the table only
 * ever grows: every login adds a row, and every password change revokes all of
 * a user's rows and issues one more. Called on issue, which is the only moment
 * the table gains a row.
 */
function purgeDeadSessions(db: ReturnType<typeof serverContext>["db"], timestamp: number): void {
  db.delete(authSessions)
    .where(or(lt(authSessions.expiresAt, timestamp), gt(authSessions.revokedAt, 0)))
    .run();
}

export function createSessionToken(userId: string): string {
  const { db } = serverContext();
  const token = randomBytes(32).toString("base64url");
  const timestamp = now();
  purgeDeadSessions(db, timestamp);
  db.insert(authSessions)
    .values({
      id: newId("aus"),
      tokenHash: hashSessionToken(token),
      userId,
      createdAt: timestamp,
      expiresAt: timestamp + SESSION_COOKIE_MAX_AGE_MS,
      revokedAt: 0,
      lastSeenAt: timestamp,
    })
    .run();
  return token;
}

/**
 * How stale `lastSeenAt` may get before a resolve refreshes it. Every API call
 * resolves the session, so writing on each one would add a row update to every
 * request for a column nothing reads that precisely; an hourly granularity is
 * enough to tell a live session from an abandoned one and costs one write/hour.
 */
const LAST_SEEN_REFRESH_MS = 60 * 60 * 1000;

export function resolveSessionToken(token: string): typeof users.$inferSelect | null {
  if (!token || token.length > 256) return null;
  const { db } = serverContext();
  const timestamp = now();
  const tokenHash = hashSessionToken(token);
  const row = db
    .select({ user: users, sessionId: authSessions.id, lastSeenAt: authSessions.lastSeenAt })
    .from(authSessions)
    .innerJoin(users, eq(authSessions.userId, users.id))
    .where(
      and(
        eq(authSessions.tokenHash, tokenHash),
        eq(authSessions.revokedAt, 0),
        gt(authSessions.expiresAt, timestamp),
      ),
    )
    .get();
  if (!row) return null;
  if (timestamp - row.lastSeenAt >= LAST_SEEN_REFRESH_MS) {
    db.update(authSessions)
      .set({ lastSeenAt: timestamp })
      .where(eq(authSessions.id, row.sessionId))
      .run();
  }
  return row.user;
}

export function revokeSessionToken(token: string): void {
  if (!token || token.length > 256) return;
  const { db } = serverContext();
  db.update(authSessions)
    .set({ revokedAt: now() })
    .where(and(eq(authSessions.tokenHash, hashSessionToken(token)), eq(authSessions.revokedAt, 0)))
    .run();
}

/** Revoke every active session for a user (e.g. after password change). */
export function revokeAllUserSessions(userId: string): void {
  const { db } = serverContext();
  db.update(authSessions)
    .set({ revokedAt: now() })
    .where(and(eq(authSessions.userId, userId), eq(authSessions.revokedAt, 0)))
    .run();
}

/** Change password for the given user; revokes all existing sessions. */
export function changeUserPassword(userId: string, newPassword: string): void {
  const { db } = serverContext();
  db.update(users)
    .set({ passwordHash: hashPassword(newPassword) })
    .where(eq(users.id, userId))
    .run();
  revokeAllUserSessions(userId);
}

export async function setSession(userId: string): Promise<void> {
  (await cookies()).set(COOKIE, createSessionToken(userId), sessionCookieOptions());
}

export async function clearSession(): Promise<void> {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  if (token) revokeSessionToken(token);
  store.delete(COOKIE);
}

export async function currentUserId(): Promise<string | null> {
  return (await currentUser())?.id ?? null;
}

export async function currentUser(): Promise<typeof users.$inferSelect | null> {
  const token = (await cookies()).get(COOKIE)?.value;
  return token ? resolveSessionToken(token) : null;
}
