import { serverContext } from "@/lib/server/context";
import {
  LOGIN_ATTEMPT_LIMIT,
  LOGIN_ATTEMPT_WINDOW_MS,
  clientIp,
} from "@/lib/server/requestSecurity";
import { authSessions } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * 改密接口的旧口令限流回归（PATCH /api/auth/password）。
 *
 * 真实 SQLite（`VITEST` 下 `:memory:`）+ 真实 route；只打桩 `currentUser`（会话在 vitest 下没有
 * 请求作用域）与 `next/headers` 的 cookie 写入，口令校验、限流计数与审计全部走真实实现。
 * 覆盖：有效请求消耗独立的用户 ID/IP 预算，超限在 KDF 前拒绝，成功不清零；轮换 IP、改名、
 * 轮换用户与并发请求无法绕过预算；正常改密吊销旧会话并重新签发一个会话。
 */

const mocks = vi.hoisted(() => ({ currentUser: vi.fn(), verifyPassword: vi.fn() }));

vi.mock("@/lib/server/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/auth")>();
  mocks.verifyPassword.mockImplementation(actual.verifyPassword);
  return { ...actual, currentUser: mocks.currentUser, verifyPassword: mocks.verifyPassword };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn(), get: vi.fn() }) }));

const { PATCH } = await import("./route");
const { createSessionToken, registerUser, resolveSessionToken } = await import("@/lib/server/auth");

const OLD_PASSWORD = "old-password";
const IP = clientIp(new Request("http://localhost"));
/** 每个用例一个独立账号：进程级 `:memory:` 库跨用例存活，重名注册会抛 `user_exists`。 */
let name = "";
let nameSeq = 0;
let userId = "";

function patch(currentPassword: string, ip?: string) {
  return PATCH(
    new Request("http://localhost/api/auth/password", {
      method: "PATCH",
      headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}) },
      body: JSON.stringify({ currentPassword, newPassword: "new-password-9" }),
    }),
  );
}

function attemptRows(): { key: string; count: number }[] {
  return serverContext()
    .db.$client.prepare("SELECT key, count FROM login_attempts ORDER BY key")
    .all() as { key: string; count: number }[];
}

beforeEach(() => {
  vi.clearAllMocks();
  serverContext().db.$client.exec("DELETE FROM login_attempts");
  serverContext().db.$client.exec("DELETE FROM auth_audit");
  nameSeq += 1;
  name = `rate-me-${nameSeq}`;
  const user = registerUser({ name, password: OLD_PASSWORD });
  userId = user.id;
  mocks.currentUser.mockResolvedValue(user);
});

afterEach(() => vi.unstubAllEnvs());

it("returns 429 after repeated wrong current passwords, matching the login budget", async () => {
  // 前 `LOGIN_ATTEMPT_LIMIT` 次失败逐次计数并回 401；下一次失败命中限流回 429 且不写计数。
  for (let index = 0; index < LOGIN_ATTEMPT_LIMIT; index += 1) {
    expect((await patch("wrong-password")).status).toBe(401);
  }
  const limited = await patch("wrong-password");
  expect(limited.status).toBe(429);
  expect(((await limited.json()) as { error: string }).error).toBe("too_many_attempts");

  expect(attemptRows()).toEqual([
    { key: `password:ip:${IP}`, count: LOGIN_ATTEMPT_LIMIT },
    { key: `password:user:${userId}`, count: LOGIN_ATTEMPT_LIMIT },
  ]);
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(LOGIN_ATTEMPT_LIMIT);
});

it("正常改密也占用一次预算并撤销全部旧会话后签发新会话", async () => {
  const oldToken = createSessionToken(userId);
  await patch("wrong-password");
  await patch("wrong-password");

  const ok = await patch(OLD_PASSWORD);
  expect(ok.status).toBe(200);
  expect(attemptRows()).toEqual([
    { key: `password:ip:${IP}`, count: 3 },
    { key: `password:user:${userId}`, count: 3 },
  ]);
  expect(resolveSessionToken(oldToken)).toBeNull();
  const sessions = serverContext()
    .db.select()
    .from(authSessions)
    .where(eq(authSessions.userId, userId))
    .all();
  expect(sessions.filter((session) => session.revokedAt === 0)).toHaveLength(1);
});

// 复盘：docs/fixlog/2026-09-30-audit-auth-password.md
it("regression: 耗尽预算后的正确或错误口令都不再执行KDF（2026-09-30）", async () => {
  for (let index = 0; index < LOGIN_ATTEMPT_LIMIT; index++) await patch("wrong-password");
  mocks.verifyPassword.mockClear();
  expect((await patch(OLD_PASSWORD)).status).toBe(429);
  expect((await patch("another-wrong-password")).status).toBe(429);
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("regression: 并发请求只能在持久预算内执行KDF（2026-09-30）", async () => {
  const responses = await Promise.all(
    Array.from({ length: LOGIN_ATTEMPT_LIMIT + 3 }, () => patch("wrong-password")),
  );
  expect(responses.filter((response) => response.status === 401)).toHaveLength(LOGIN_ATTEMPT_LIMIT);
  expect(responses.filter((response) => response.status === 429)).toHaveLength(3);
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(LOGIN_ATTEMPT_LIMIT);
});

it("稳定用户预算挡住可信代理后的IP轮换和改名", async () => {
  vi.stubEnv("MARKARTLAND_TRUST_PROXY", "1");
  for (let index = 0; index < LOGIN_ATTEMPT_LIMIT; index++)
    await patch("wrong-password", `192.0.2.${index + 1}`);
  mocks.currentUser.mockResolvedValue({ ...(await mocks.currentUser()), name: "renamed-user" });
  mocks.verifyPassword.mockClear();
  expect((await patch("wrong-password", "192.0.2.99")).status).toBe(429);
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("同一IP轮换账号也不能超出预算，窗口到期后恢复一次尝试", async () => {
  for (let index = 0; index < LOGIN_ATTEMPT_LIMIT; index++) {
    const user = registerUser({ name: `other-${name}-${index}`, password: OLD_PASSWORD });
    mocks.currentUser.mockResolvedValue(user);
    await patch("wrong-password");
  }
  mocks.verifyPassword.mockClear();
  expect((await patch("wrong-password")).status).toBe(429);
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
  serverContext()
    .db.$client.prepare("UPDATE login_attempts SET window_started_at = ?")
    .run(Date.now() - LOGIN_ATTEMPT_WINDOW_MS - 1);
  expect((await patch("wrong-password")).status).toBe(401);
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(1);
});

it("未认证和恶意超长口令不占预算也不执行KDF", async () => {
  mocks.currentUser.mockResolvedValueOnce(null);
  expect((await patch("wrong-password")).status).toBe(401);
  expect((await patch("x".repeat(1025))).status).toBe(400);
  expect(attemptRows()).toEqual([]);
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("writes a rate-limit audit entry when the budget is exhausted", async () => {
  for (let index = 0; index <= LOGIN_ATTEMPT_LIMIT; index += 1) {
    await patch("wrong-password");
  }
  const events = serverContext()
    .db.$client.prepare("SELECT event FROM auth_audit WHERE event = 'login_rate_limited'")
    .all() as { event: string }[];
  expect(events.length).toBe(1);
});
