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
  vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "");
  vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "");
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

describe("管理员显式初始化", () => {
  // 复盘：docs/fixlog/2026-09-30-audit-auth-bootstrap.md
  it("regression: 干净 server 未配置凭据时不创建固定管理员（2026-09-30）", () => {
    initializeAccounts();
    expect(serverContext().db.select().from(users).all()).toEqual([]);
    expect(() => loginOrRegister("Mark", "Mark123")).toThrow("invalid_credentials");
    expect(serverContext().db.select().from(settings).all()).toEqual([]);
  });

  it("显式凭据只初始化一次且不会覆盖已建立的密码", () => {
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "Operator");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "bootstrap-password-9");
    initializeAccounts();
    const first = loginOrRegister("Operator", "bootstrap-password-9");
    expect(first.role).toBe("admin");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "different-password-9");
    initializeAccounts();
    expect(loginOrRegister("Operator", "bootstrap-password-9")).toMatchObject({
      id: first.id,
      passwordHash: first.passwordHash,
      role: "admin",
    });
    expect(serverContext().db.select().from(users).all()).toHaveLength(1);
  });

  it("allows an explicit administrator-owned helper to create a non-admin account", () => {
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
  it("regression: 同名普通账号保留角色而不会隐式提权（2026-09-30）", () => {
    const previous = createUserByAdmin("Mark", "existing-password");
    initializeAccounts();
    initializeAccounts();
    expect(loginOrRegister("Mark", "existing-password")).toMatchObject({
      id: previous.id,
      role: "user",
      passwordHash: previous.passwordHash,
    });
    expect(() => loginOrRegister("Mark", "Mark123")).toThrow("invalid_credentials");
    expect(serverContext().db.select().from(users).all()).toHaveLength(1);
  });

  it("配置的引导名称已属于普通账号时拒绝初始化且不改密码或角色", () => {
    const previous = createUserByAdmin("Operator", "existing-password");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "ＯＰＥＲＡＴＯＲ");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "bootstrap-password-9");
    expect(() => initializeAccounts()).toThrow("admin_bootstrap_account_exists");
    expect(serverContext().db.select().from(users).all()).toEqual([previous]);
    expect(serverContext().db.select().from(settings).all()).toEqual([]);
  });

  it("已有管理员或旧引导标记均不重建账号", () => {
    const previous = createUserByAdmin("existing-admin", "existing-password", "admin");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "Operator");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "bootstrap-password-9");
    initializeAccounts();
    expect(serverContext().db.select().from(users).all()).toEqual([previous]);
    serverContext().db.delete(users).run();
    initializeAccounts();
    expect(serverContext().db.select().from(users).all()).toEqual([]);
  });

  it("不完整或过短的引导凭据拒绝且没有部分写入", () => {
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "Operator");
    expect(() => initializeAccounts()).toThrow("invalid_admin_bootstrap");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "short");
    expect(() => initializeAccounts()).toThrow("invalid_admin_bootstrap");
    expect(serverContext().db.select().from(users).all()).toEqual([]);
    expect(serverContext().db.select().from(settings).all()).toEqual([]);
  });
  it("local edition does not create or accept a new administrator", () => {
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_NAME", "Operator");
    vi.stubEnv("MARKARTLAND_BOOTSTRAP_ADMIN_PASSWORD", "bootstrap-password-9");
    initializeAccounts();
    expect(serverContext().db.select().from(users).all()).toEqual([]);
    expect(registerUser({ name: "local", password: "strong-password" }).role).toBe("user");
    expect(() => createUserByAdmin("root", "strong-password", "admin")).toThrow("forbidden");
  });
});
