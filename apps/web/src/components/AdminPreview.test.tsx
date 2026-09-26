/**
 * AdminPreview 身份 owner 契约（F-003/F-006，D-005/D-016）。
 *
 * 预览开关过去自己持有 `["me"]` 查询，成功后就 `queryClient.clear()` 加
 * `window.location.reload()` 重建整个页面。现在它从 `lib/client/currentUser` 读身份，
 * 并通过该 owner 的 `resetIdentityScopedCaches` 协议刷新，新的角色/预览投影原地重新
 * 取数，不再重建页面。
 * 最后一条用例读 `AdminPreview.tsx` 源码，确认「没有第二个身份 owner、没有整页刷新」
 * 这条旁路护栏还在 —— 这类形态用源码文本断言比渲染更稳。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

import { api } from "@/lib/api";
import { AdminPreview } from "./AdminPreview";

const apiMock = vi.mocked(api);

const adminUser = {
  id: "usr_admin",
  name: "Admin",
  locale: "en",
  role: "admin",
  canPreview: true,
  preview: false,
};

/** 预览模式生效后服务端返回的投影。 */
const previewingUser = { ...adminUser, role: "user", preview: true };

const memberUser = { ...adminUser, role: "user", canPreview: false };

let meFetches = 0;

/** 桩掉身份传输层；每次调用取队列里的下一个用户。 */
function stubIdentity(users: unknown[]): void {
  meFetches = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      if (String(input) !== "/api/auth/me") throw new Error(`unexpected fetch: ${String(input)}`);
      const user = users[Math.min(meFetches, users.length - 1)];
      meFetches += 1;
      return new Response(JSON.stringify({ user }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

function renderPreview() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AdminPreview />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockResolvedValue({} as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AdminPreview", () => {
  it("renders nothing for a user without the preview capability", async () => {
    stubIdentity([memberUser]);
    renderPreview();

    await waitFor(() => expect(meFetches).toBe(1));
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("posts the inverted preview flag through /api/auth/preview", async () => {
    stubIdentity([adminUser]);
    renderPreview();

    fireEvent.click(await screen.findByRole("button", { name: /Preview as user/ }));

    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith("/api/auth/preview", {
        method: "POST",
        json: { enabled: true },
      }),
    );
  });

  it("refetches the shared identity query in place instead of reloading the page", async () => {
    stubIdentity([adminUser, previewingUser]);
    renderPreview();

    fireEvent.click(await screen.findByRole("button", { name: /Preview as user/ }));

    // 开关走的是 owner 协议：身份缓存条目被重置并重新取数，所以这一行现在显示
    // 预览态投影。
    await screen.findByRole("button", { name: /Exit user preview/ });
    expect(meFetches).toBeGreaterThanOrEqual(2);
  });

  it("declares no second identity owner and no full-page reload", () => {
    const source = readFileSync(join(__dirname, "AdminPreview.tsx"), "utf8");
    expect(source).toContain("useCurrentUser");
    expect(source).toContain("resetIdentityScopedCaches");
    expect(source).not.toContain('queryKey: ["me"]');
    expect(source).not.toContain("client.clear()");
    expect(source).not.toContain("window.location.reload");
  });
});
