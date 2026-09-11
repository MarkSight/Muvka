import { authSessions, settings, users } from "@markartland/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_COOKIE_MAX_AGE_SECONDS,
  createSessionToken,
  createUserByAdmin,
  initializeAccounts,
  loginOrRegister,
  registerUser,
  resolveSessionToken,
  revokeSessionToken,
  sessionCookieOptions,
} from "./auth";
import { serverContext } from "./context";

beforeEach(() => {
  serverContext().db.delete(authSessions).run();
  serverContext().db.delete(users).run();
  serverContext().db.delete(settings).run();
});
afterEach(() => vi.unstubAllEnvs());

describe("server-side sessions", () => {
  it("regression: a known user id is not accepted as a session token", () => {
    const user = registerUser({ name: "owner", password: "strong-password" });
    const token = createSessionToken(user.id);

    expect(resolveSessionToken(user.id)).toBeNull();
    expect(resolveSessionToken(token)?.id).toBe(user.id);
    expect(token).not.toContain(user.id);
  });

  it("rejects revoked and expired tokens without deleting their audit row", () => {
    const user = registerUser({ name: "owner", password: "strong-password" });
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
  it("regression: only the designated Mark account is initialized implicitly as admin", () => {
    const first = loginOrRegister("Mark", "Mark123");
    expect(first.role).toBe("admin");

    expect(() => loginOrRegister("visitor", "strong-password")).toThrow("invalid_credentials");
    expect(serverContext().db.select().from(users).all()).toHaveLength(1);
  });

  it("allows an explicit administrator-owned helper to create a non-admin account", () => {
    loginOrRegister("Mark", "Mark123");
    const user = createUserByAdmin("member", "strong-password");

    expect(user.role).toBe("user");
    expect(loginOrRegister("member", "strong-password").id).toBe(user.id);
  });
  it("normalizes names, rejects duplicate registrations and cannot register an admin", () => {
    const first = registerUser({ name: " Alice ", password: "strong-password" });
    expect(first.role).toBe("user");
    expect(() => registerUser({ name: "ＡＬＩＣＥ", password: "strong-password" })).toThrow(
      "user_exists",
    );
    expect(() =>
      registerUser({ name: "attacker", password: "strong-password", role: "admin" }),
    ).toThrow();
    expect(() => registerUser({ name: "short", password: "123" })).toThrow();
    expect(loginOrRegister("alice", "strong-password").id).toBe(first.id);
  });
  it("promotes existing Mark once while preserving its password and ID", () => {
    const previous = createUserByAdmin("Mark", "existing-password");
    initializeAccounts();
    initializeAccounts();
    expect(loginOrRegister("Mark", "existing-password")).toMatchObject({
      id: previous.id,
      role: "admin",
      passwordHash: previous.passwordHash,
    });
    expect(() => loginOrRegister("Mark", "Mark123")).toThrow("invalid_credentials");
    expect(serverContext().db.select().from(users).all()).toHaveLength(1);
  });
  it("local edition does not create or accept a new administrator", () => {
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    initializeAccounts();
    expect(serverContext().db.select().from(users).all()).toEqual([]);
    expect(registerUser({ name: "local", password: "strong-password" }).role).toBe("user");
    expect(() => createUserByAdmin("root", "strong-password", "admin")).toThrow("forbidden");
  });
});
