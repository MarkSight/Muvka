/**
 * T-E05-F01-021 "身份、项目与创作链集中集成验收"
 *
 * Integration test tying together D-005 (currentUser owner), D-002/D-003/D-006
 * (AppSidebar + AccountDock), D-007 (projects owner), D-009 (HTTP client),
 * D-012 (current function checklist), and D-011 (upload/media/SSE).
 *
 * Design documents:
 *   D-003: 右侧顶部无全局控制
 *   D-005: currentUser.ts 单 owner
 *   D-006: AccountDock 双归属
 *   D-007: projects 单 cache key
 *   D-009: requestJson 错误归类
 *   D-011: upload/media/SSE
 *   D-012: 核心首页功能保全
 *
 * This test does NOT require a real browser (Vitest + jsdom).
 * This test does NOT require a real server (fetch is mocked where needed).
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

// ---------------------------------------------------------------------------
// Hoisted mocks shared across the component rendering tests.
// These must be defined before any vi.mock() calls.
// ---------------------------------------------------------------------------

const mockUseCurrentUser = vi.hoisted(() => vi.fn());
const mockUseQueryClient = vi.hoisted(() => vi.fn(() => ({ removeQueries: vi.fn() })));
const mockToggleTheme = vi.hoisted(() => vi.fn());
const mockSetLocale = vi.hoisted(() => vi.fn());

// ---------------------------------------------------------------------------
// Module-level mocks for component tests.
//
// WARNING: vi.mock factories are HOISTED to the top of the file before any
// imports. To avoid JSX transform issues inside the factory, we use
// React.createElement() explicitly.
// ---------------------------------------------------------------------------

vi.mock("@/lib/client/currentUser", async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...(mod as Record<string, unknown>),
    useCurrentUser: mockUseCurrentUser,
    clearCurrentUserCache: vi.fn(),
  };
});

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...(mod as Record<string, unknown>),
    useQueryClient: mockUseQueryClient,
  };
});

vi.mock("@/lib/theme/provider", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn(), toggleTheme: mockToggleTheme }),
}));

vi.mock("@/lib/i18n/provider", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/i18n/provider")>();
  return {
    ...mod,
    useI18n: () => ({
      ...mod.useI18n(),
      setLocale: mockSetLocale,
    }),
  };
});

vi.mock("@/components/ConnectionStatusLight", () => ({
  ConnectionStatusLight: () => <div data-testid="connection-status-light" />,
}));

vi.mock("@/components/AdminPreview", () => ({
  AdminPreview: () => <div data-testid="admin-preview" />,
}));

vi.mock("@/components/settings/SettingsModal", () => ({
  SettingsModal: ({ open }: { open: boolean }) =>
    open ? <div data-testid="settings-modal" /> : null,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next/link", async () => {
  const { createElement, forwardRef } = await import("react");
  return {
    default: forwardRef<HTMLAnchorElement, Record<string, unknown>>(
      ({ children, href, className, title, ...props }, ref) =>
        createElement("a", { ref, href, className, title, ...props }, children as React.ReactNode),
    ),
  };
});

// ---------------------------------------------------------------------------
// Static imports — these come after vi.mock so the mocked modules are used.
// ---------------------------------------------------------------------------

import { CreationHomeShell } from "@/components/home/CreationHomeShell";
import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import { I18nProvider } from "@/lib/i18n/provider";

// ===========================================================================
// SECTION 1 — D-005 / D-007: Owner module verification
//
// Use vi.importActual to bypass mocks and check real module exports.
// ===========================================================================

describe("D-005 — CurrentUser owner query key uniqueness", () => {
  it("currentUserQueryOptions returns the unique query key ['me']", async () => {
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const opts = real.currentUserQueryOptions();
    expect(opts.queryKey).toEqual(["me"]);
  });

  it("useCurrentUser is a named export from currentUser.ts", async () => {
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    expect(real.useCurrentUser).toBeTypeOf("function");
  });

  it("clearCurrentUserCache removes the ['me'] query from a queryClient", async () => {
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: { id: "u1", name: "T" } });
    expect(qc.getQueryData(["me"])).toBeDefined();
    real.clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });

  it("queryKey is a literal ['me'] array", async () => {
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const opts = real.currentUserQueryOptions();
    expect(opts.queryKey).toEqual(["me"]);
    expect(opts.queryKey[0]).toBe("me");
    expect(opts.queryKey).toHaveLength(1);
  });
});

describe("D-007 — Projects owner query key uniqueness", () => {
  it("projectSummariesKey is ['projects']", async () => {
    const mod = await import("@/lib/client/projects");
    expect(mod.projectSummariesKey).toEqual(["projects"]);
  });

  it("projectSummariesKey is a readonly const tuple", async () => {
    const mod = await import("@/lib/client/projects");
    const key: readonly ["projects"] = mod.projectSummariesKey;
    expect(key).toEqual(["projects"]);
  });

  it("projects page uses the same ['projects'] key as the home page", async () => {
    const mod = await import("@/lib/client/projects");
    expect(mod.projectSummariesKey).toEqual(["projects"]);
    expect(mod.projectSummariesQueryOptions().queryKey).toEqual(["projects"]);
  });
});

// ===========================================================================
// SECTION 2 — D-009: HTTP client / requestJson categorization
// ===========================================================================

describe("D-009 — requestJson categorizes HTTP errors properly", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("categorizeHttpStatus returns 'unauthorized' for 401", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(401)).toBe("unauthorized");
  });

  it("categorizeHttpStatus returns 'not_found' for 404", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(404)).toBe("not_found");
  });

  it("categorizeHttpStatus returns 'conflict' for 409", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(409)).toBe("conflict");
  });

  it("categorizeHttpStatus returns 'validation_error' for 422", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(422)).toBe("validation_error");
  });

  it("categorizeHttpStatus returns 'network_unreachable' for status 0", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(0)).toBe("network_unreachable");
  });

  it("categorizeHttpStatus returns 'server_error' for 5xx", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(500)).toBe("server_error");
    expect(categorizeHttpStatus(502)).toBe("server_error");
    expect(categorizeHttpStatus(503)).toBe("server_error");
  });

  it("requestJson returns unauthorized failure on 401", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "token expired" }), { status: 401 }),
        ),
    );
    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(401);
  });

  it("requestJson returns not_found failure on 404", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    const result = await requestJson("/api/not-exist");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(404);
  });

  it("requestJson returns conflict failure on 409", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "version_mismatch" }), { status: 409 }),
        ),
    );
    const result = await requestJson("/api/resource");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(409);
  });

  it("requestJson returns validation_error failure on 422", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "validation_failed" }), { status: 422 }),
        ),
    );
    const result = await requestJson("/api/resource");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(422);
  });

  it("requestJson does not throw and returns failure on AbortError", async () => {
    const { requestJson } = await import("@/lib/api");
    const abortError = new DOMException("The operation was aborted", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abortError));
    await expect(requestJson("/api/test")).resolves.not.toThrow();
    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(0);
      expect(result.failure.body).toBeNull();
    }
  });

  it("requestJson returns network failure when fetch throws", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.status).toBe(0);
  });
});

// ===========================================================================
// SECTION 3 — D-002 / D-006: AppSidebar + AccountDock integration
// ===========================================================================

describe("D-002 — AppSidebar left sidebar structure", () => {
  afterEach(cleanup);

  it("renders all 6 named slots in the correct DOM order", () => {
    render(
      <AppSidebar
        brand={<span>Brand</span>}
        primaryAction={<button type="button">New Session</button>}
        search={<input type="search" placeholder="Search..." />}
        navigation={
          <ul>
            <li>Item</li>
          </ul>
        }
        status={<span>Connected</span>}
        account={<span>User</span>}
      />,
    );
    const aside = screen.getByTestId("app-sidebar");
    const testIds = Array.from(aside.children).map((el) => el.getAttribute("data-testid"));
    expect(testIds).toEqual([
      "sidebar-brand",
      "sidebar-primary-action",
      "sidebar-search",
      "sidebar-navigation",
      "sidebar-status",
      "sidebar-account",
    ]);
  });

  it("brand section appears at the top of the sidebar", () => {
    render(
      <AppSidebar
        brand={<span>TestBrand</span>}
        primaryAction={null}
        search={null}
        navigation={null}
        status={null}
        account={null}
      />,
    );
    expect(screen.getByTestId("sidebar-brand")).toHaveTextContent("TestBrand");
  });

  it("renders responsive width classes (w-52, lg:w-60)", () => {
    render(
      <AppSidebar
        brand={<span>B</span>}
        primaryAction={null}
        search={null}
        navigation={null}
        status={null}
        account={null}
      />,
    );
    const aside = screen.getByTestId("app-sidebar");
    expect(aside.className).toContain("w-52");
    expect(aside.className).toContain("lg:w-60");
  });

  it("renders status and account slots with top border separators", () => {
    render(
      <AppSidebar
        brand={null}
        primaryAction={null}
        search={null}
        navigation={null}
        status={<span>Status</span>}
        account={<span>Account</span>}
      />,
    );
    expect(screen.getByTestId("sidebar-status").className).toContain("border-t");
    expect(screen.getByTestId("sidebar-account").className).toContain("border-t");
  });
});

describe("D-006 — AccountDock integration with sidebar", () => {
  afterEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  it("renders inside the sidebar and shows user info when authenticated", () => {
    mockUseCurrentUser.mockReturnValue({
      data: {
        user: {
          id: "u1",
          name: "Alice",
          role: "user",
          locale: "en",
          canPreview: false,
          preview: false,
        },
      },
      isLoading: false,
      isError: false,
      isSuccess: true,
    });
    render(
      <AppSidebar
        brand={<span>Brand</span>}
        primaryAction={null}
        search={null}
        navigation={null}
        status={null}
        account={<AccountDock />}
      />,
    );
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Al")).toBeInTheDocument(); // initials
    // AccountDock renders inside the sidebar account slot
    expect(screen.getByTestId("sidebar-account")).toContainHTML("Alice");
  });

  it("shows 'Not signed in' when user is null (anonymous)", () => {
    mockUseCurrentUser.mockReturnValue({
      data: { user: null },
      isLoading: false,
      isError: false,
      isSuccess: true,
    });
    render(
      <AppSidebar
        brand={<span>Brand</span>}
        primaryAction={null}
        search={null}
        navigation={null}
        status={null}
        account={<AccountDock />}
      />,
    );
    expect(screen.getByText("Not signed in")).toBeInTheDocument();
  });
});

// ===========================================================================
// SECTION 4 — D-012: Current function checklist — CreationHomeShell
// ===========================================================================

const renderShell = (() => {
  // Synchronous: module is already loaded via static import at the top.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return (tier: "desktop" | "laptop" | "tablet" | "mobile" = "desktop"): string =>
    renderToStaticMarkup(
      <I18nProvider>
        <QueryClientProvider client={queryClient}>
          <CreationHomeShell initialTier={tier} />
        </QueryClientProvider>
      </I18nProvider>,
    );
})();

describe("D-012 — Core home functions preserved (CreationHomeShell)", () => {
  it("renders the composer frame in the central workspace", () => {
    const html = renderShell();
    expect(html).toContain("creation-composer-frame");
    expect(html).toContain("creation-composer-actions");
  });

  it("renders the hero title", () => {
    const html = renderShell();
    expect(html).toContain("Imagine it. Create it.");
  });

  it("renders the app name in the top bar", () => {
    const html = renderShell();
    expect(html).toContain("MarkArtLand");
  });

  it("renders the session rail aside with aria label", () => {
    const html = renderShell();
    expect(html).toContain('aria-label="Creation sessions"');
  });

  it("renders the scope shelf with its heading", () => {
    const html = renderShell();
    expect(html).toContain("Where should this creation live?");
  });

  it("renders the private scope card", () => {
    const html = renderShell();
    expect(html).toContain('data-scope-card="private"');
    expect(html).toContain("Private creation");
  });

  it("renders the generation composer in the empty-state card", () => {
    const html = renderShell();
    expect(html).toContain("creation-empty-composer-card");
  });

  it("renders the top-bar element", () => {
    const html = renderShell();
    expect(html).toContain('class="creation-topbar"');
  });
});

// ===========================================================================
// SECTION 5 — D-003: Desktop right-top no longer contains global controls
// ===========================================================================

describe("D-003 — Desktop right-top global controls removed", () => {
  it("desktop topbar does NOT contain the Settings trigger", () => {
    const html = renderShell("desktop");
    expect(html).not.toContain('aria-label="Settings"');
  });

  it("desktop topbar does NOT contain connection status label", () => {
    const html = renderShell("desktop");
    expect(html).not.toContain("Not configured");
  });

  it("desktop topbar does NOT contain connection status title attribute", () => {
    const html = renderShell("desktop");
    expect(html).not.toContain('title="Text: Not configured"');
  });

  it("desktop topbar does NOT contain the Projects top-bar link", () => {
    const html = renderShell("desktop");
    expect(html).not.toContain("creation-topbar-link");
  });

  it("mobile top-bar does NOT contain the Settings trigger", () => {
    const html = renderShell("mobile");
    expect(html).not.toContain('aria-label="Settings"');
  });
});

// ===========================================================================
// SECTION 6 — D-011: Upload route, SSE stream client, AccountDock
// ===========================================================================

describe("D-011 — Upload route module exports", () => {
  it("the upload route module exports a POST handler", async () => {
    const route = await import("@/app/api/creation/assets/upload/route");
    expect(route.POST).toBeTypeOf("function");
  });
});

describe("D-011 — SSE generation stream client", () => {
  it("GenerationStreamProvider and useGenerationStream are exported", async () => {
    const mod = await import("@/lib/client/generationStream");
    expect(mod.GenerationStreamProvider).toBeTypeOf("function");
    expect(mod.useGenerationStream).toBeTypeOf("function");
    expect(mod.GenerationStreamStore).toBeTypeOf("function");
  });

  it("GenerationStreamStore correctly applies events and tracks state", async () => {
    const { GenerationStreamStore } = await import("@/lib/client/generationStream");
    const store = new GenerationStreamStore();

    expect(store.get("chapter:chp_1")).toBeNull();

    store.applyEvent({ type: "started", key: "chapter:chp_1" });
    expect(store.get("chapter:chp_1")).toEqual({ text: "", items: [], status: "generating" });

    store.applyEvent({ type: "delta", key: "chapter:chp_1", delta: "Hello" });
    expect(store.get("chapter:chp_1")?.text).toBe("Hello");

    store.applyEvent({ type: "done", key: "chapter:chp_1" });
    expect(store.get("chapter:chp_1")?.status).toBe("done");

    store.applyEvent({ type: "started", key: "chapter:chp_2" });
    store.applyEvent({ type: "error", key: "chapter:chp_2", error: "timeout" });
    expect(store.get("chapter:chp_2")?.status).toBe("error");
    expect(store.get("chapter:chp_2")?.error).toBe("timeout");

    const matches = store.getMatching("chapter:");
    expect(matches.length).toBe(2);
    expect(matches.map((m) => m.key).sort()).toEqual(["chapter:chp_1", "chapter:chp_2"]);
  });

  it("generationStreamKey provides canonical key builders", async () => {
    const { generationStreamKey } = await import("@/lib/generationStreamKey");
    expect(generationStreamKey.chapter("chp_1")).toBe("chapter:chp_1");
    expect(generationStreamKey.assets("proj_1")).toBe("assets:proj_1");
    expect(generationStreamKey.episodeScript("ep_4")).toBe("episode_script:ep_4");
  });
});

describe("D-011/006 — AccountDock hosts account actions", () => {
  afterEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  it("AccountDock renders the signed-in identity", () => {
    mockUseCurrentUser.mockReturnValue({
      data: {
        user: {
          id: "u1",
          name: "Alice",
          role: "user",
          locale: "en",
          canPreview: false,
          preview: false,
        },
      },
      isLoading: false,
      isError: false,
      isSuccess: true,
    });
    render(<AccountDock />);
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Al")).toBeInTheDocument();
  });

  it("Settings is accessible from AccountDock dropdown menu", () => {
    mockUseCurrentUser.mockReturnValue({
      data: {
        user: {
          id: "u1",
          name: "Alice",
          role: "user",
          locale: "en",
          canPreview: false,
          preview: false,
        },
      },
      isLoading: false,
      isError: false,
      isSuccess: true,
    });
    render(<AccountDock />);

    // Open the account menu via fireEvent (React 18 compatible)
    const trigger = screen.getByRole("button", { name: /account/i });
    fireEvent.click(trigger);

    // Settings should appear in the menu dropdown
    expect(screen.getByText("Settings")).toBeInTheDocument();
  });
});

// ===========================================================================
// SECTION 7 — D-003 regression check: rail structure and topbar minimality
// ===========================================================================

describe("D-003 improvement — rail AccountDock and topbar minimality", () => {
  it("the creation-rail contains an AccountDock section at the bottom", () => {
    const html = renderShell();
    // The aside element has the `creation-rail` class among others
    expect(html).toContain("creation-rail");
    // AccountDock sits inside a shrink-0 container with a top border
    expect(html).toContain("shrink-0 border-t border-edge");
  });

  it("the topbar right section contains only the inspector toggle", () => {
    const html = renderShell("desktop");
    const match = html.match(/class="ml-auto flex items-center gap-3"[^>]*>([\s\S]*?)<\/div>/);
    expect(match).not.toBeNull();
    if (match) {
      const section = match[1];
      // Contains inspector toggle
      expect(section).toContain('aria-label="Open assets"');
      // No Settings, Projects link, or connection status
      expect(section).not.toContain("Settings");
      expect(section).not.toContain("Projects");
      expect(section).not.toContain("Not configured");
    }
  });
});
