/**
 * T-E01-F02-002：`currentUser` owner 的测试（D-005 / D-006 / D-016）。
 *
 * 覆盖：查询选项工厂（queryKey、带 mock fetch 的 queryFn）；`useCurrentUser` 的普通用户、
 * admin、预览态三种身份；null 与匿名（401）；退出登录、预览切换、改密码、ID token 刷新
 * 四种场景的缓存清理。
 *
 * 最后一个用例用源码断言而不是运行时断言：它守的是跨文件接线——`AdminPreview` 必须调用
 * `resetIdentityScopedCaches`，不得用 `client.clear()` 或 `window.location.reload`，
 * 也不得在 owner 模块之外再声明 `queryKey: ["me"]`；这些「不存在」的事实运行时观察不到。
 * 契约来源：F-006 的身份缓存重置协议。
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CurrentUserDto,
  type CurrentUserResponse,
  clearCurrentUserCache,
  currentUserQueryOptions,
  resetIdentityScopedCaches,
  useCurrentUser,
} from "./currentUser";

// ── 测试 helper ──────────────────────────────────────────────────────────────

/** 字段齐全的 admin 用户 fixture。 */
const adminUser: CurrentUserDto = {
  id: "u_admin_1",
  name: "Admin",
  locale: "en",
  role: "admin",
  canPreview: true,
  preview: false,
};

/** 普通用户（没有预览能力）。 */
const regularUser: CurrentUserDto = {
  id: "u_user_1",
  name: "User",
  locale: "zh",
  role: "user",
  canPreview: false,
  preview: false,
};

/** 已打开预览模式的 admin。 */
const previewUser: CurrentUserDto = {
  id: "u_admin_1",
  name: "Admin (previewing)",
  locale: "en",
  role: "user",
  canPreview: true,
  preview: true,
};

function mockFetch(response: {
  status: number;
  body: CurrentUserResponse | null;
}): void {
  globalThis.fetch = vi.fn().mockResolvedValue(
    new Response(response.body !== null ? JSON.stringify(response.body) : null, {
      status: response.status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

function renderCurrentUserHook() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return {
    ...renderHook(() => useCurrentUser(), { wrapper }),
    queryClient,
  };
}

// ── currentUserQueryOptions 用例 ─────────────────────────────────────────────

describe("currentUserQueryOptions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the unique query key ['me']", () => {
    const opts = currentUserQueryOptions();
    expect(opts.queryKey).toEqual(["me"]);
  });

  it("fetches user data from /api/auth/me on success", async () => {
    mockFetch({ status: 200, body: { user: adminUser } });
    const opts = currentUserQueryOptions();
    const result = await opts.queryFn();
    expect(result).toEqual({ user: adminUser });
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/auth/me");
  });

  it("returns null user on 401 (anonymous / expired session)", async () => {
    mockFetch({ status: 401, body: null });
    const opts = currentUserQueryOptions();
    const result = await opts.queryFn();
    expect(result).toEqual({ user: null });
  });

  it("throws on unexpected HTTP errors", async () => {
    mockFetch({ status: 500, body: null });
    const opts = currentUserQueryOptions();
    await expect(opts.queryFn()).rejects.toThrow("me_failed_500");
  });

  it("throws on 403 forbidden", async () => {
    mockFetch({ status: 403, body: null });
    const opts = currentUserQueryOptions();
    await expect(opts.queryFn()).rejects.toThrow("me_failed_403");
  });
});

// ── useCurrentUser hook 用例 ─────────────────────────────────────────────────

describe("useCurrentUser hook", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returns user data when authenticated as regular user", async () => {
    mockFetch({ status: 200, body: { user: regularUser } });
    const { result } = renderCurrentUserHook();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.user).toEqual(regularUser);
    expect(result.current.data?.user?.role).toBe("user");
    expect(result.current.data?.user?.canPreview).toBe(false);
  });

  it("returns user data for admin with preview capability", async () => {
    mockFetch({ status: 200, body: { user: adminUser } });
    const { result } = renderCurrentUserHook();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.user?.role).toBe("admin");
    expect(result.current.data?.user?.canPreview).toBe(true);
    expect(result.current.data?.user?.preview).toBe(false);
  });

  it("returns user data when admin is in preview mode", async () => {
    mockFetch({ status: 200, body: { user: previewUser } });
    const { result } = renderCurrentUserHook();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.user?.role).toBe("user");
    expect(result.current.data?.user?.canPreview).toBe(true);
    expect(result.current.data?.user?.preview).toBe(true);
  });

  it("returns null user for unauthenticated visitors (401)", async () => {
    mockFetch({ status: 401, body: null });
    const { result } = renderCurrentUserHook();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.user).toBeNull();
  });

  it("sets error state on server failure", async () => {
    mockFetch({ status: 500, body: null });
    const { result } = renderCurrentUserHook();

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeDefined();
  });
});

// ── clearCurrentUserCache 用例 ───────────────────────────────────────────────

describe("clearCurrentUserCache", () => {
  it("removes the ['me'] query when called (logout)", () => {
    const removeQueries = vi.fn();
    const invalidateQueries = vi.fn();
    const queryClient = {
      removeQueries,
      invalidateQueries,
    } as unknown as QueryClient;

    clearCurrentUserCache(queryClient);

    expect(removeQueries).toHaveBeenCalledWith({ queryKey: ["me"] });
    // 只调用 removeQueries，不调用 invalidate。
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("can be called repeatedly without crashing", () => {
    const removeQueries = vi.fn();
    const queryClient = {
      removeQueries,
      invalidateQueries: vi.fn(),
    } as unknown as QueryClient;

    clearCurrentUserCache(queryClient);
    clearCurrentUserCache(queryClient);
    clearCurrentUserCache(queryClient);

    expect(removeQueries).toHaveBeenCalledTimes(3);
  });

  it("handles a real QueryClient instance (integration smoke test)", () => {
    const qc = new QueryClient();
    // 先放进缓存
    qc.setQueryData(["me"], { user: adminUser });
    expect(qc.getQueryData(["me"])).toEqual({ user: adminUser });

    // 再清掉
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  // ── D-006 里的使用场景 ───────────────────────────────────────────────────────────

  it("clears cache after logout", () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: regularUser });
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  it("clears cache after preview toggle", () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: previewUser });
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  it("clears cache after password change", () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: regularUser });
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  it("clears cache after ID token refresh", () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: regularUser });
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });
});

// ── resetIdentityScopedCaches：预览切换协议（F-006） ────────────────────────────────

describe("resetIdentityScopedCaches", () => {
  it("resets the identity entry and invalidates dependent queries", async () => {
    const resetQueries = vi.fn(() => Promise.resolve());
    const invalidateQueries = vi.fn(() => Promise.resolve());
    const queryClient = { resetQueries, invalidateQueries } as unknown as QueryClient;

    await resetIdentityScopedCaches(queryClient);

    expect(resetQueries).toHaveBeenCalledWith({ queryKey: ["me"] });
    expect(invalidateQueries).toHaveBeenCalledTimes(1);
    expect(invalidateQueries).toHaveBeenCalledWith();
  });

  it("drops the stale projection on a real QueryClient (preview toggle)", async () => {
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: adminUser });
    qc.setQueryData(["projects"], { projects: [], trashedProjects: [] });

    await resetIdentityScopedCaches(qc);

    // admin/预览态的投影不能从过期条目里读出来……
    expect(qc.getQueryData(["me"])).toBeUndefined();
    // ……用户范围的项目摘要也一起失效了。
    expect(qc.getQueryCache().find({ queryKey: ["projects"] })?.state.isInvalidated).toBe(true);
  });

  it("is the protocol AdminPreview uses instead of clear() + reload", () => {
    const source = readFileSync(
      join(resolve(__dirname, "../.."), "components/AdminPreview.tsx"),
      "utf8",
    );
    expect(source).toContain("resetIdentityScopedCaches");
    expect(source).toContain('from "@/lib/client/currentUser"');
    expect(source).not.toContain("client.clear()");
    expect(source).not.toContain("window.location.reload");
    // owner 模块之外不得再声明第二份身份缓存 key。
    expect(source).not.toContain('queryKey: ["me"]');
  });
});
