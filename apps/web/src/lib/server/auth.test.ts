import { authSessions, users } from "@markartland/db";
import { beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_COOKIE_MAX_AGE_SECONDS,
  createSessionToken,
  createUserByAdmin,
  loginOrRegister,
  resolveSessionToken,
  revokeSessionToken,
  sessionCookieOptions,
} from "./auth";
import { serverContext } from "./context";

beforeEach(() => {
  serverContext().db.delete(authSessions).run();
  serverContext().db.delete(users).run();
});

describe("server-side sessions", () => {
  it("regression: a known user id is not accepted as a session token", () => {
    const user = loginOrRegister("owner", "strong-password");
    const token = createSessionToken(user.id);

    expect(resolveSessionToken(user.id)).toBeNull();
    expect(resolveSessionToken(token)?.id).toBe(user.id);
    expect(token).not.toContain(user.id);
  });

  it("rejects revoked and expired tokens without deleting their audit row", () => {
    const user = loginOrRegister("owner", "strong-password");
    const token = createSessionToken(user.id);
    revokeSessionToken(token);
    expect(resolveSessionToken(token)).toBeNull();
    expect(serverContext().db.select().from(authSessions).all()).toHaveLength(1);

    const active = createSessionToken(user.id);
    serverContext()
      .db.update(authSessions)
      .set({ expiresAt: Date.now() - 1 })
      .run();
    expect(resolveSessionToken(active)).toBeNull();
  });
});

describe("session cookies", () => {
  it("persists local login sessions across app restarts", () => {
    const options = sessionCookieOptions();

    expect(options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_COOKIE_MAX_AGE_SECONDS,
    });
    expect(options.expires).toBeInstanceOf(Date);
    expect(options.expires.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("local account initialization", () => {
  it("regression: only the first local account is initialized implicitly as admin", () => {
    const first = loginOrRegister("owner", "strong-password");
    expect(first.role).toBe("admin");

    expect(() => loginOrRegister("visitor", "strong-password")).toThrow("registration_closed");
    expect(serverContext().db.select().from(users).all()).toHaveLength(1);
  });

  it("allows an explicit administrator-owned helper to create a non-admin account", () => {
    loginOrRegister("owner", "strong-password");
    const user = createUserByAdmin("member", "strong-password");

    expect(user.role).toBe("user");
    expect(loginOrRegister("member", "strong-password").id).toBe(user.id);
  });
});
