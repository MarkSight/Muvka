/**
 * T-E01-F02-002: currentUser owner tests (D-005/D-006/D-016).
 *
 * Covers:
 * - Query options factory (queryKey, queryFn with mocked fetch)
 * - Loading states via useCurrentUser hook (user, admin, preview)
 * - Null / anonymous (401) case
 * - Logout cache cleanup
 * - Preview toggle cache cleanup
 * - Password change cache cleanup
 * - ID token refresh cache cleanup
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

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** A fully populated admin user. */
const adminUser: CurrentUserDto = {
  id: "u_admin_1",
  name: "Admin",
  locale: "en",
  role: "admin",
  canPreview: true,
  preview: false,
};

/** A regular user (no preview capability). */
const regularUser: CurrentUserDto = {
  id: "u_user_1",
  name: "User",
  locale: "zh",
  role: "user",
  canPreview: false,
  preview: false,
};

/** An admin who has activated preview mode. */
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

/* ------------------------------------------------------------------ */
/*  currentUserQueryOptions                                            */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/*  useCurrentUser hook                                                */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/*  clearCurrentUserCache                                              */
/* ------------------------------------------------------------------ */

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
    // Only removeQueries is called — not invalidate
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
    // Populate the cache
    qc.setQueryData(["me"], { user: adminUser });
    expect(qc.getQueryData(["me"])).toEqual({ user: adminUser });

    // Clear it
    clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  /* --- Usage scenarios from D-006 --- */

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

/* ------------------------------------------------------------------ */
/*  resetIdentityScopedCaches — preview-toggle protocol (F-006)        */
/* ------------------------------------------------------------------ */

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

    // The admin/preview projection cannot be read from a stale entry…
    expect(qc.getQueryData(["me"])).toBeUndefined();
    // …and the user-scoped project summaries were invalidated too.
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
    // No second identity owner may be declared outside the owner module.
    expect(source).not.toContain('queryKey: ["me"]');
  });
});
