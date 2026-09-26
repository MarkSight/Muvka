import { describe, expect, it, vi } from "vitest";
import { redirectToLogin } from "./unauthorizedRedirect";

/**
 * 401 登录跳转 owner 的纯逻辑契约：目标锁定 `/login`、用整页 replace、
 * 已在登录页时不重跳（防跳转循环）。
 */

describe("redirectToLogin", () => {
  it("replaces the current page with the login page", () => {
    const location = { pathname: "/p/prj_1/production", replace: vi.fn() };

    redirectToLogin(location);

    expect(location.replace).toHaveBeenCalledWith("/login");
  });

  it("is a no-op when already on the login page", () => {
    const location = { pathname: "/login", replace: vi.fn() };

    redirectToLogin(location);

    expect(location.replace).not.toHaveBeenCalled();
  });
});
