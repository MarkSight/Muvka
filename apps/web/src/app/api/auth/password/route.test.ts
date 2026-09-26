import { serverContext } from "@/lib/server/context";
import { loginAttemptKey } from "@/lib/server/loginRateLimit";
import { LOGIN_ATTEMPT_LIMIT, clientIp } from "@/lib/server/requestSecurity";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * 改密接口的旧口令限流回归（PATCH /api/auth/password）。
 *
 * 真实 SQLite（`VITEST` 下 `:memory:`）+ 真实 route；只打桩 `currentUser`（会话在 vitest 下没有
 * 请求作用域）与 `next/headers` 的 cookie 写入，口令校验、限流计数与审计全部走真实实现。
 * 覆盖：旧口令连续失败计入账号+IP 对键、达到登录同款阈值后 429 `too_many_attempts` 并写审计；
 * 校验成功不受已有失败计数影响（成功不改计数）；失败计数不落到登录的账号/IP 维度。
 */

const mocks = vi.hoisted(() => ({ currentUser: vi.fn() }));

vi.mock("@/lib/server/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/auth")>();
  return { ...actual, currentUser: mocks.currentUser };
});
vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn(), get: vi.fn() }) }));

const { PATCH } = await import("./route");
const { registerUser } = await import("@/lib/server/auth");

const OLD_PASSWORD = "old-password";
const IP = clientIp(new Request("http://localhost"));
/** 每个用例一个独立账号：进程级 `:memory:` 库跨用例存活，重名注册会抛 `user_exists`。 */
let name = "";
let nameSeq = 0;

function patch(currentPassword: string) {
  return PATCH(
    new Request("http://localhost/api/auth/password", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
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
  mocks.currentUser.mockResolvedValue(user);
});

it("returns 429 after repeated wrong current passwords, matching the login budget", async () => {
  // 前 `LOGIN_ATTEMPT_LIMIT` 次失败逐次计数并回 401；下一次失败命中限流回 429 且不写计数。
  for (let index = 0; index < LOGIN_ATTEMPT_LIMIT; index += 1) {
    expect((await patch("wrong-password")).status).toBe(401);
  }
  const limited = await patch("wrong-password");
  expect(limited.status).toBe(429);
  expect(((await limited.json()) as { error: string }).error).toBe("too_many_attempts");

  // 只写账号+IP 对一个维度，不牵动登录的账号/IP 维度计数。
  expect(attemptRows()).toEqual([{ key: loginAttemptKey(name, IP), count: LOGIN_ATTEMPT_LIMIT }]);
});

it("keeps a correct old password working and leaves the failure counter untouched", async () => {
  await patch("wrong-password");
  await patch("wrong-password");

  const ok = await patch(OLD_PASSWORD);
  expect(ok.status).toBe(200);
  // 成功不改计数：两次失败的计数原样留在窗口里。
  expect(attemptRows()).toEqual([{ key: loginAttemptKey(name, IP), count: 2 }]);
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
