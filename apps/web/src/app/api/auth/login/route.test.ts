import { registerUser } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn() }) }));

beforeEach(() => {
  serverContext().db.$client.exec("DELETE FROM login_attempts");
});

it("regression: successful login does not reset shared IP attempts (2026-09-21)", async () => {
  // docs/fixlog/2026-09-21-eight-fixes.md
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
  // The successful request is refunded, but all four previous failures remain.
  expect((await login("Ｍark", "wrong-password")).status).toBe(401);
  expect((await login("Mａrk", "wrong-password")).status).toBe(429);
});

it("preserves repeated valid logins without accumulating failed-attempt budget", async () => {
  registerUser({ name: "valid-login-owner", password: "strong-password" });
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
