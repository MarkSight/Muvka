/**
 * 登录限流回归守卫：成功登录只退还本次消耗的 IP 计数，同一来源先前的失败累计必须留下。
 *
 * 原始失败见 docs/fixlog/2026-09-21-eight-fixes.md（F4）：限流键不做账号归一，且成功登录会清空整个
 * 来源 IP 桶，攻击者夹一次成功登录就能重置爆破预算。
 * 用真实 SQLite（`VITEST` 下是 `:memory:`）与真实 route，只打桩 `next/headers` 的 cookie 写入；
 * `beforeEach` 清空 `login_attempts`，让每个用例从零预算起算。断言里的状态码是唯一观测点，
 * 不需要 fake timer——五次阈值在一次调用内就能走满。
 */
import { registerUser } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn() }) }));

beforeEach(() => {
  serverContext().db.$client.exec("DELETE FROM login_attempts");
});

it("regression: successful login does not reset shared IP attempts (2026-09-21)", async () => {
  // 原始失败与修复记录见 docs/fixlog/2026-09-21-eight-fixes.md（F4）。
  const name = "budget-owner";
  registerUser({ name, password: "strong-password" });
  const login = (username: string, password: string) =>
    POST(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: username, password }),
      }),
    );
  for (let index = 0; index < 4; index++) {
    expect((await login("Mark", "wrong-password")).status).toBe(401);
  }
  expect((await login(name, "strong-password")).status).toBe(200);
  // 成功那次只退还自己消耗的 IP 计数，先前四次失败仍占着 5 次预算里的 4 次。
  // 两个全角写法配对断言：`Ｍark` NFKC 后是另一个账号 `mark`，账号+IP 对是新键，返回 401；
  // `Mａrk` NFKC 后回到 `Mark`，但拼出这一对时 IP 桶已被前一次请求推满 5 次，整体拒绝返回 429。
  expect((await login("Ｍark", "wrong-password")).status).toBe(401);
  expect((await login("Mａrk", "wrong-password")).status).toBe(429);
});

it("preserves repeated valid logins without accumulating failed-attempt budget", async () => {
  registerUser({ name: "valid-login-owner", password: "strong-password" });
  // 6 次是刻意超过 5 次阈值：退还逻辑一旦失效，第 6 次登录就会撞上 IP 限流返回 429。
  for (let index = 0; index < 6; index++) {
    const response = await POST(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "valid-login-owner", password: "strong-password" }),
      }),
    );
    expect(response.status).toBe(200);
  }
});
