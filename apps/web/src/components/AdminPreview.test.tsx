/**
 * AdminPreview identity owner contract (F-003/F-006, D-005/D-016).
 *
 * The preview switch used to own the `["me"]` query itself and, on success,
 * call `queryClient.clear()` + `window.location.reload()`. It now reads identity
 * from `lib/client/currentUser` and refreshes through that owner's
 * `resetIdentityScopedCaches` protocol, so the new role/preview projection is
 * refetched in place instead of rebuilding the page.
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

/** The projection the server returns once preview mode is active. */
const previewingUser = { ...adminUser, role: "user", preview: true };

const memberUser = { ...adminUser, role: "user", canPreview: false };

let meFetches = 0;

/** Stub the identity transport; each call takes the next queued user. */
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

    // The toggle went through the owner protocol: the identity cache entry was
    // reset and refetched, so the row now shows the previewing projection.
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
