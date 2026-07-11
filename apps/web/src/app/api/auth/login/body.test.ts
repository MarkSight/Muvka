import { describe, expect, it } from "vitest";
import { loginBody } from "./body";

// 锁定登录请求体的边界：旧账户的原密码可能短到 4 字符（2d10ec1 之前的原始约束）。
// 改长（如 min(8)）会把历史账户挡在 zod 前面，前端看到的错误从 invalid_credentials
// 变成 invalid_input，让人误以为是 schema/数据对接问题。
describe("login body schema", () => {
  it("accepts a 4-character password (legacy account minimum)", () => {
    const result = loginBody.safeParse({ name: "Mark", password: "1234" });
    expect(result.success).toBe(true);
  });

  it("accepts a 7-character password (legacy account regression point)", () => {
    const result = loginBody.safeParse({ name: "Mark", password: "seven77" });
    expect(result.success).toBe(true);
  });

  it("rejects a 3-character password", () => {
    const result = loginBody.safeParse({ name: "Mark", password: "123" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty name after trim", () => {
    const result = loginBody.safeParse({ name: "   ", password: "1234" });
    expect(result.success).toBe(false);
  });

  it("trims the name before lookup so leading/trailing spaces don't fail login", () => {
    const result = loginBody.safeParse({ name: "  Mark  ", password: "1234" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.name).toBe("Mark");
    }
  });

  it("rejects a password longer than 1024 characters", () => {
    const result = loginBody.safeParse({ name: "Mark", password: "x".repeat(1025) });
    expect(result.success).toBe(false);
  });
});
