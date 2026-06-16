import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { users } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { serverContext } from "./context";

const COOKIE = "mal_uid";
export const SESSION_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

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
  return timingSafeEqual(candidate, Buffer.from(hash, "hex"));
}

/** Local login: verifies an existing user or registers a new local account. */
export function loginOrRegister(name: string, password: string) {
  const { db } = serverContext();
  const existing = db.select().from(users).where(eq(users.name, name)).get();
  if (existing) {
    if (!verifyPassword(password, existing.passwordHash)) {
      throw new Error("invalid_credentials");
    }
    return existing;
  }
  const user = {
    id: newId("usr"),
    name,
    passwordHash: hashPassword(password),
    locale: "en",
    createdAt: now(),
  };
  db.insert(users).values(user).run();
  return user;
}

export async function setSession(userId: string): Promise<void> {
  (await cookies()).set(COOKIE, userId, sessionCookieOptions());
}

export async function clearSession(): Promise<void> {
  (await cookies()).delete(COOKIE);
}

export async function currentUserId(): Promise<string | null> {
  return (await cookies()).get(COOKIE)?.value ?? null;
}
