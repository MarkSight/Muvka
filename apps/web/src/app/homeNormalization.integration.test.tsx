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
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

// ---------------------------------------------------------------------------
// Hoisted mocks shared across the component rendering tests.
// These must be defined before any vi.mock() calls.
// ---------------------------------------------------------------------------

const mockUseCurrentUser = vi.hoisted(() => vi.fn());
// One shared fake query client: the D-006 logout assertions need `removeQueries`
// (identity cache) and `clear` (every user-scoped key) to be observable.
const mockQueryClient = vi.hoisted(() => ({ removeQueries: vi.fn(), clear: vi.fn() }));
const mockUseQueryClient = vi.hoisted(() => vi.fn(() => mockQueryClient));
const mockRouterPush = vi.hoisted(() => vi.fn());
const mockRouterReplace = vi.hoisted(() => vi.fn());
const mockToggleTheme = vi.hoisted(() => vi.fn());
const mockSetLocale = vi.hoisted(() => vi.fn());

/**
 * Server-side doubles for the route handlers exercised in this file.
 *
 * The acceptance owner must run without a real Data Root, without provider
 * credentials and without a listening server: every command owner the routes
 * call is replaced here, so a test can inject the exact failure (anonymous
 * session, foreign version, rejected scope) it wants to prove.
 */
const serverMocks = vi.hoisted(() => ({
  currentUserId: vi.fn(),
  serverContext: vi.fn(),
  resolveCreationScope: vi.fn(),
  ensureScopeMembership: vi.fn(),
  materializeMediaVersion: vi.fn(),
  requireProject: vi.fn(),
  discardStoredFile: vi.fn(),
  storeBytes: vi.fn(),
  readFormDataBody: vi.fn(),
  getGenerationRequestForUser: vi.fn(),
  listGenerationEvents: vi.fn(),
}));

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
    // `clearCurrentUserCache` stays REAL: the logout flow must purge the ["me"]
    // entry through the shared owner, not through a double.
  };
});

vi.mock("@/lib/server/auth", () => ({ currentUserId: serverMocks.currentUserId }));

vi.mock("@/lib/server/context", () => ({ serverContext: serverMocks.serverContext }));

vi.mock("@/lib/server/dataObjects/creationThreadCommands", () => ({
  resolveCreationScope: serverMocks.resolveCreationScope,
}));

vi.mock("@/lib/server/dataObjects/mediaVersionCommands", () => ({
  ensureScopeMembership: serverMocks.ensureScopeMembership,
  materializeMediaVersion: serverMocks.materializeMediaVersion,
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: serverMocks.requireProject }));

// The SSE route reads through the generation-request owner. The double lets a
// test inject the anonymous (401) and foreign-request (404) branches of the
// stream without a real Data Root or a listening server (F-018).
vi.mock("@/lib/server/dataObjects/generationRequestCommands", () => ({
  getGenerationRequestForUser: serverMocks.getGenerationRequestForUser,
  listGenerationEvents: serverMocks.listGenerationEvents,
}));

// jsdom cannot parse a binary multipart part (the undici parser produces a
// File from another realm and the assertion inside FormData.append rejects it),
// so the parsed form is injected here. Real multipart parsing stays owned by
// src/app/api/creation/assets/upload/route.test.ts, which runs in the node
// environment. `RequestBodyError` and every other export stay real.
vi.mock("@/lib/server/requestSecurity", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/requestSecurity")>();
  return { ...mod, readFormDataBody: serverMocks.readFormDataBody };
});

vi.mock("@/lib/server/storage", () => ({
  allowedMediaRoots: vi.fn(() => []),
  discardStoredFile: serverMocks.discardStoredFile,
  storeBytes: serverMocks.storeBytes,
}));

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
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    prefetch: vi.fn(),
  }),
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
import { CreationScopeShelf } from "@/components/home/CreationScopeShelf";
import { CreationTimeline } from "@/components/home/CreationTimeline";
import type { TimelineRequestWithOutputs } from "@/components/home/creationTimelineModel";
import { AccountDock } from "@/components/shell/AccountDock";
import { AppSidebar } from "@/components/shell/AppSidebar";
import {
  commitMediaArchive,
  createCreationThread,
  fetchCreationTimelineRequests,
  listCreationAssets,
  previewMediaArchive,
  submitGeneration,
  validateGenerationDraft,
} from "@/lib/client/creationHomeClient";
import { createDerivation } from "@/lib/client/generationDeriveClient";
import {
  type ProjectSummaryDto,
  invalidateProjectSummaries,
  projectSummariesKey,
  projectSummariesQueryOptions,
} from "@/lib/client/projects";
import { I18nProvider } from "@/lib/i18n/provider";

// Desktop viewport: the unified sidebar auto-collapses below 1280px (sidebarCollapse.ts).
window.innerWidth = 1440;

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
    // 20260925: 输入卡重设计 — composer 坐进 Hero 玻璃卡（旧 frame 类已移除）
    // + no quick actions.
    expect(html).toContain("creation-empty-composer-card");
    expect(html).toContain('class="generation-composer"');
    expect(html).not.toContain("creation-composer-action");
  });

  it("renders the hero title", () => {
    const html = renderShell();
    expect(html).toContain("Turn stories into moving pictures.");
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
    expect(html).toContain("Existing projects");
  });

  it("renders the shelf as an existing-project picker only", () => {
    const html = renderShell();
    // The private card and the secondary actions are gone: the empty fixture
    // therefore renders the empty hint and no card at all.
    expect(html).not.toContain('data-scope-card="private"');
    expect(html).not.toContain("Private creation");
    expect(html).toContain("creation-scope-empty");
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
    expect(html).toContain("shrink-0 border-t border-line");
  });

  it("the topbar keeps only the asset inspector toggle", () => {
    const html = renderShell("desktop");
    expect(html).toContain('aria-label="Open assets"');
    // No Settings, Projects link, or connection status either.
    expect(html).not.toContain("Settings");
    expect(html).not.toContain("Not configured");
  });
});

// ===========================================================================
// Shared helpers for the acceptance sections below (8–13).
// ===========================================================================

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Replace the global fetch with a one-shot failure/success injector. */
function stubFetch(status: number, body: unknown) {
  // Typed as `fetch` so callers can assert the requested URL and init.
  const mock = vi.fn<typeof fetch>(async () => jsonResponse(body, status));
  vi.stubGlobal("fetch", mock);
  return mock;
}

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A POST to the scope-aware upload route.
 *
 * jsdom cannot parse a binary multipart body (see the `readFormDataBody` mock
 * note above), so the already-parsed form is injected into the route double.
 * Callers describe exactly the fields and files the route must observe.
 */
function uploadRequest(
  fields: Record<string, string> = {},
  files: { name: string; type: string; bytes: number[] }[] = [],
): Request {
  serverMocks.readFormDataBody.mockResolvedValue(uploadForm(fields, files));
  return new Request("http://localhost/api/creation/assets/upload", { method: "POST" });
}

/** Build the already-parsed upload form the route would receive. */
function uploadForm(
  fields: Record<string, string>,
  files: { name: string; type: string; bytes: number[] }[] = [],
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  for (const file of files) {
    form.append("files", new File([new Uint8Array(file.bytes)], file.name, { type: file.type }));
  }
  return form;
}

const pngFile = () => ({ name: "photo.png", type: "image/png", bytes: PNG_BYTES });

/** The D-005 identity payloads, in the contract's six-field shape. */
const userIdentity = {
  id: "u_user_1",
  name: "Alice",
  locale: "en",
  role: "user",
  canPreview: false,
  preview: false,
};
const adminIdentity = {
  id: "u_admin_1",
  name: "Alice",
  locale: "en",
  role: "admin",
  canPreview: true,
  preview: false,
};
/** An admin previewing as a member: role is projected, the capability stays. */
const previewIdentity = {
  id: "u_admin_1",
  name: "Alice",
  locale: "en",
  role: "user",
  canPreview: true,
  preview: true,
};

function identityQuery(user: unknown) {
  return {
    data: user === undefined ? undefined : { user },
    isLoading: false,
    isError: false,
    isSuccess: true,
  };
}

// ===========================================================================
// SECTION 8 — D-005/D-006: account state matrix
//
// anonymous / user / admin / preview / expired / loading / offline: every
// branch of the account contract (D-006) renders, so a missing branch is a
// red test rather than an unchecked claim.
// ===========================================================================

interface AccountState {
  label: string;
  query: ReturnType<typeof identityQuery> | Record<string, unknown>;
  expected: string[];
  /** aria-labels the state must expose (the loading state is skeleton-only). */
  expectedLabels?: string[];
  forbidden: string[];
}

const ACCOUNT_STATES: AccountState[] = [
  {
    label: "loading",
    query: { data: undefined, isLoading: true, isError: false, isSuccess: false },
    // The skeleton has no text: its state is carried by the readable label.
    expected: [],
    expectedLabels: ["Loading account"],
    forbidden: ["Alice", "Not signed in"],
  },
  {
    label: "anonymous (401 resolves to no user)",
    query: identityQuery(null),
    expected: ["Not signed in"],
    forbidden: ["Alice"],
  },
  {
    label: "expired session (server reports the session is gone)",
    query: { data: { user: null }, isLoading: false, isError: true, isSuccess: false },
    expected: ["Not signed in"],
    forbidden: ["Alice"],
  },
  {
    label: "offline / query error",
    query: { data: undefined, isLoading: false, isError: true, isSuccess: false },
    expected: ["Not signed in"],
    forbidden: ["Alice"],
  },
  {
    label: "signed-in user",
    query: identityQuery(userIdentity),
    expected: ["Alice", "Al"],
    forbidden: ["Preview", "admin"],
  },
  {
    label: "admin",
    query: identityQuery(adminIdentity),
    expected: ["Alice", "admin"],
    forbidden: ["Preview"],
  },
  {
    label: "preview (admin previewing as a member)",
    query: identityQuery(previewIdentity),
    expected: ["Alice", "Preview"],
    forbidden: ["admin"],
  },
];

describe("D-005/D-006 — account state matrix", () => {
  afterEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  for (const state of ACCOUNT_STATES) {
    it(`renders the ${state.label} state`, () => {
      mockUseCurrentUser.mockReturnValue(state.query);
      render(<AccountDock />);
      const text = document.body.textContent ?? "";
      for (const expected of state.expected) expect(text).toContain(expected);
      for (const label of state.expectedLabels ?? []) {
        expect(document.body.querySelector(`[aria-label="${label}"]`)).not.toBeNull();
      }
      for (const forbidden of state.forbidden) expect(text).not.toContain(forbidden);
    });
  }

  it("keeps a readable account trigger in every signed-in state", () => {
    for (const identity of [userIdentity, adminIdentity, previewIdentity]) {
      mockUseCurrentUser.mockReturnValue(identityQuery(identity));
      render(<AccountDock />);
      expect(screen.getByRole("button", { name: "Account" })).toBeInTheDocument();
      cleanup();
    }
  });

  it("logout posts to the session owner, purges every user-scoped cache and replaces to /login", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    mockUseCurrentUser.mockReturnValue(identityQuery(adminIdentity));

    render(<AccountDock />);
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /sign out/i }));

    await waitFor(() => expect(mockRouterReplace).toHaveBeenCalledWith("/login"));
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
    // D-006: the previous identity must not survive the logout in the cache.
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({ queryKey: ["me"] });
    // D-006: project/thread/asset keys are shared between pages, so one account
    // must never flash another account's cached rows within the same renderer.
    expect(mockQueryClient.clear).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("D-005 — the identity DTO and its 401 / 403 session branches", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries exactly id/name/locale/role/canPreview/preview from /api/auth/me", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ user: previewIdentity })),
    );
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const res = await real.currentUserQueryOptions().queryFn();
    const user = res.user;
    expect(user).not.toBeNull();
    if (user) {
      expect(Object.keys(user).sort()).toEqual([
        "canPreview",
        "id",
        "locale",
        "name",
        "preview",
        "role",
      ]);
      // The preview projection downgrades the role but keeps the capability.
      expect(user.role).toBe("user");
      expect(user.canPreview).toBe(true);
      expect(user.preview).toBe(true);
    }
  });

  it("an expired session (401) resolves to no user instead of throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "token expired" }, 401)),
    );
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    await expect(real.currentUserQueryOptions().queryFn()).resolves.toEqual({ user: null });
  });

  it("a rejected session (403) throws so the UI falls back to the anonymous state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "forbidden" }, 403)),
    );
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    await expect(real.currentUserQueryOptions().queryFn()).rejects.toThrow("me_failed_403");
  });

  it("clearing the identity cache drops the previous user's snapshot", async () => {
    const real = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const qc = new QueryClient();
    qc.setQueryData(["me"], { user: adminIdentity });
    real.clearCurrentUserCache(qc);
    expect(qc.getQueryData(["me"])).toBeUndefined();
  });
});

// ===========================================================================
// SECTION 9 — D-007: one project cache shared by the home shelf and /projects
// ===========================================================================

function projectRow(
  id: string,
  name: string,
  overrides: Partial<ProjectSummaryDto> = {},
): ProjectSummaryDto {
  return {
    id,
    name,
    intro: "",
    projectType: "comic_drama",
    genre: "",
    artStyle: "",
    episodeCount: 1,
    episodeDurationSec: 60,
    videoRatio: "16:9",
    imageQuality: "standard",
    deletedAt: 0,
    updatedAt: Date.UTC(2026, 0, 1),
    ...overrides,
  };
}

/** staleTime is pinned so these assertions are about cache identity and
 *  invalidation, not about the app's refetch timing policy. */
function sharedCacheClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Number.POSITIVE_INFINITY,
        staleTime: Number.POSITIVE_INFINITY,
      },
    },
  });
}

describe("D-007 — home shelf and /projects read one project cache", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("two consumers of the shared owner make exactly one /api/projects call", async () => {
    const fetchMock = stubFetch(200, {
      projects: [projectRow("prj_1", "First")],
      trashedProjects: [],
    });
    const queryClient = sharedCacheClient();

    // Consumer A: the /projects page listing.
    const projectsPage = await queryClient.fetchQuery(projectSummariesQueryOptions());
    // Consumer B: the home scope shelf, which spreads the same options object.
    const homeShelf = await queryClient.fetchQuery(projectSummariesQueryOptions());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/projects");
    expect(homeShelf).toBe(projectsPage);
    expect(queryClient.getQueryData(projectSummariesKey)).toBe(projectsPage);
    expect(projectsPage.projects.map((row) => row.id)).toEqual(["prj_1"]);
  });

  it("create / trash / restore invalidate the single key and both consumers see the new list", async () => {
    const fetchMock = vi.fn();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ projects: [projectRow("prj_1", "First")], trashedProjects: [] }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          projects: [],
          trashedProjects: [projectRow("prj_1", "First", { deletedAt: Date.UTC(2026, 0, 2) })],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = sharedCacheClient();

    const before = await queryClient.fetchQuery(projectSummariesQueryOptions());
    expect(before.projects.map((row) => row.id)).toEqual(["prj_1"]);

    // One mutation (create, trash or restore) invalidates the shared owner.
    await invalidateProjectSummaries(queryClient);
    const afterMutation = await queryClient.fetchQuery(projectSummariesQueryOptions());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(afterMutation.projects).toEqual([]);
    expect(afterMutation.trashedProjects.map((row) => row.id)).toEqual(["prj_1"]);
    // The home shelf consumer still resolves the same, updated list from the
    // shared entry (a refetch may structurally share and re-wrap the payload,
    // so this is content identity, not reference identity).
    expect(queryClient.getQueryData(projectSummariesKey)).toEqual(afterMutation);
  });

  it("a consumer reading the shared key is served from cache with no extra call", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ projects: [], trashedProjects: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = sharedCacheClient();

    const seeded = { projects: [projectRow("prj_seeded", "Seeded")], trashedProjects: [] };
    queryClient.setQueryData(projectSummariesKey, seeded);
    const read = await queryClient.fetchQuery(projectSummariesQueryOptions());

    expect(read).toBe(seeded);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an account switch drops the shared rows so the next user never reads them (D-006 + D-007)", async () => {
    // Both consumers share one renderer, so the cached project list is also
    // the cross-account leak surface: the logout owner must drop it.
    const realUser = await vi.importActual<typeof import("@/lib/client/currentUser")>(
      "@/lib/client/currentUser",
    );
    const queryClient = sharedCacheClient();
    queryClient.setQueryData(["me"], { user: userIdentity });
    queryClient.setQueryData(projectSummariesKey, {
      projects: [projectRow("prj_user_1", "User 1 project")],
      trashedProjects: [],
    });

    realUser.clearCurrentUserCache(queryClient);
    queryClient.clear();

    expect(queryClient.getQueryData(["me"])).toBeUndefined();
    expect(queryClient.getQueryData(projectSummariesKey)).toBeUndefined();

    // The next account reads its own list from the server — never user 1's rows.
    const fetchMock = stubFetch(200, {
      projects: [projectRow("prj_user_2", "User 2 project")],
      trashedProjects: [],
    });
    const rows = await queryClient.fetchQuery(projectSummariesQueryOptions());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rows.projects.map((row) => row.id)).toEqual(["prj_user_2"]);
  });
});

// ===========================================================================
// SECTION 10 — D-011/D-015: two users never cross the boundary
//
// Client half: no command ever carries a user id, so the server always
// resolves identity from the session. Server half: the denial branches
// (401 anonymous, 404 foreign) are injected and asserted.
// ===========================================================================

interface IdentityFreeCall {
  label: string;
  expectedUrl: string;
  response: unknown;
  run: () => Promise<unknown>;
}

const IDENTITY_FREE_CALLS: IdentityFreeCall[] = [
  {
    label: "createCreationThread(private scope)",
    expectedUrl: "/api/creation/threads",
    response: { thread: { id: "thr_1" } },
    run: () => createCreationThread({ kind: "private" }),
  },
  {
    label: "submitGeneration",
    expectedUrl: "/api/generations",
    response: {
      requestId: "req_1",
      attemptId: "att_1",
      taskId: "tsk_1",
      threadId: "thr_1",
      reused: false,
      normalizedRecipe: {},
    },
    run: () =>
      submitGeneration({
        threadId: "thr_1",
        recipe: { modality: "video" } as never,
        requestId: "rid_1",
      }),
  },
  {
    label: "createDerivation",
    expectedUrl: "/api/generations/derive",
    response: {
      requestId: "req_2",
      attemptId: "att_2",
      threadId: "thr_1",
      operation: "variant",
      taskId: "tsk_2",
      reused: false,
    },
    run: () => createDerivation({ sourceCandidateId: "mdv_1", operation: "variant" }),
  },
  {
    label: "listCreationAssets(private tab)",
    expectedUrl: "/api/creation/assets?tab=private&limit=40",
    response: { items: [], nextCursor: null },
    run: () => listCreationAssets({ tab: "private" }),
  },
  {
    label: "fetchCreationTimelineRequests",
    expectedUrl: "/api/creation/threads/thr_1?requests=1&limit=40",
    response: { thread: {}, requests: { items: [], nextCursor: null } },
    run: () => fetchCreationTimelineRequests("thr_1"),
  },
  {
    label: "previewMediaArchive",
    expectedUrl: "/api/media-versions/mdv_1/copy-to-project",
    response: {
      preview: {
        mediaVersionId: "mdv_1",
        targetProjectId: "prj_1",
        targetScopeId: "scs_1",
        newMembership: true,
        noByteCopy: true,
        lineageVersionIds: [],
      },
    },
    run: () => previewMediaArchive("mdv_1", "prj_1"),
  },
  {
    label: "commitMediaArchive",
    expectedUrl: "/api/media-versions/mdv_1/copy-to-project",
    response: {
      commit: {
        mediaVersionId: "mdv_1",
        targetScopeId: "scs_1",
        membershipId: "mam_1",
        reused: false,
        lineageCommitted: 0,
      },
    },
    run: () => commitMediaArchive("mdv_1", "prj_1"),
  },
];

describe("D-011/D-015 — no UI command submits a user identity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  for (const entry of IDENTITY_FREE_CALLS) {
    it(`${entry.label} carries the declared intent only`, async () => {
      const fetchMock = stubFetch(200, entry.response);
      await entry.run();

      const call = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
      const url = String(call[0]);
      const body = call[1]?.body === undefined ? "" : String(call[1].body);

      expect(url).toBe(entry.expectedUrl);
      expect(`${url} ${body}`).not.toMatch(/userId|user_id|ownerId|owner_id/i);
    });
  }

  it("a private asset read asks by tab only — never by project or user", async () => {
    const fetchMock = stubFetch(200, { items: [], nextCursor: null });
    await listCreationAssets({ tab: "private" });
    const url = String((fetchMock.mock.calls[0] as [string])[0]);
    expect(url).not.toContain("projectId");
    expect(url).not.toContain("userId");
  });

  it("no call in the creation chain reaches an external or provider host", async () => {
    const fetchMock = stubFetch(200, {
      thread: { id: "thr_1" },
      requests: { items: [], nextCursor: null },
    });
    await createCreationThread({ kind: "private" });
    await fetchCreationTimelineRequests("thr_1");
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0]).startsWith("/")).toBe(true);
    }
  });
});

describe("D-011/D-015 — server denial branches (two-user isolation)", () => {
  function mediaDb(versionRow: unknown, memberships: unknown[], projectRowValue?: unknown) {
    return {
      select: () => ({
        from: () => ({
          where: () => ({ get: () => versionRow, all: () => memberships }),
          innerJoin: () => ({ where: () => ({ all: () => memberships }) }),
        }),
      }),
      $client: {
        prepare: () => ({ get: () => projectRowValue }),
      },
    };
  }

  function mediaRequest(id: string): [Request, { params: Promise<{ id: string }> }] {
    return [
      new Request(`http://localhost/api/media-versions/${id}`, { method: "GET" }),
      { params: Promise.resolve({ id }) },
    ];
  }

  function streamRequest(requestId: string): [Request, { params: Promise<{ requestId: string }> }] {
    return [
      new Request(`http://localhost/api/generations/${requestId}/stream`, { method: "GET" }),
      { params: Promise.resolve({ requestId }) },
    ];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    serverMocks.serverContext.mockReturnValue({ db: { marker: "db" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("upload refuses an anonymous write before any storage work", async () => {
    serverMocks.currentUserId.mockResolvedValue(null);
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    const response = await POST(uploadRequest({ scopeKind: "private" }, [pngFile()]));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(serverMocks.storeBytes).not.toHaveBeenCalled();
    expect(serverMocks.resolveCreationScope).not.toHaveBeenCalled();
  });

  it("upload attributes ownership to the session user, never to a client-supplied userId", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    serverMocks.resolveCreationScope.mockReturnValue({
      ok: true,
      value: { id: "scs_private", kind: "private", projectId: null },
      changes: [],
    });
    serverMocks.storeBytes.mockReturnValue("data:storage/images/obj.png");
    serverMocks.materializeMediaVersion.mockReturnValue({ id: "mdv_1", reused: false });
    serverMocks.ensureScopeMembership.mockReturnValue({
      ok: true,
      membershipId: "mam_1",
      reused: false,
    });
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    // The attacker controls the form and claims to be usr_2.
    const response = await POST(
      uploadRequest({ scopeKind: "private", userId: "usr_2" }, [pngFile()]),
    );

    expect(response.status).toBe(200);
    expect(serverMocks.resolveCreationScope).toHaveBeenCalledWith(expect.anything(), "usr_1", {
      kind: "private",
    });
    expect(serverMocks.materializeMediaVersion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ownerUserId: "usr_1" }),
    );
    expect(JSON.stringify(serverMocks.materializeMediaVersion.mock.calls)).not.toContain("usr_2");
  });

  it("media preview refuses an anonymous reader", async () => {
    serverMocks.currentUserId.mockResolvedValue(null);
    const { GET } = await import("@/app/api/media-versions/[id]/route");

    const response = await GET(...mediaRequest("mdv_1"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("media preview answers 404 (never 403) for a version with no membership", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_2");
    serverMocks.serverContext.mockReturnValue({
      db: mediaDb(
        {
          dataRef: "data:storage/images/a.png",
          ownerUserId: "usr_1",
          mediaKind: "image",
          byteLength: 10,
        },
        [],
      ),
    });
    const { GET } = await import("@/app/api/media-versions/[id]/route");

    const response = await GET(...mediaRequest("mdv_foreign"));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("media preview denies a project membership held in another user's project", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_2");
    serverMocks.serverContext.mockReturnValue({
      db: mediaDb(
        {
          dataRef: "data:storage/images/a.png",
          ownerUserId: "usr_1",
          mediaKind: "image",
          byteLength: 10,
        },
        [{ kind: "project", projectId: "prj_owned_by_usr_1", ownerUserId: "usr_1" }],
        { user_id: "usr_1", deleted_at: 0 },
      ),
    });
    const { GET } = await import("@/app/api/media-versions/[id]/route");

    const response = await GET(...mediaRequest("mdv_foreign"));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("the same project upload is accepted for the owner and refused for the second user", async () => {
    serverMocks.resolveCreationScope.mockReturnValue({
      ok: true,
      value: { id: "scs_prj_1", kind: "project", projectId: "prj_1" },
      changes: [],
    });
    serverMocks.storeBytes.mockReturnValue("data:storage/images/obj.png");
    serverMocks.materializeMediaVersion.mockReturnValue({ id: "mdv_1", reused: false });
    serverMocks.ensureScopeMembership.mockReturnValue({
      ok: true,
      membershipId: "mam_1",
      reused: false,
    });
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    // Owner: the shared project guard resolves prj_1 for usr_1.
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    serverMocks.requireProject.mockResolvedValue({ id: "prj_1", userId: "usr_1" });
    const owner = await POST(
      uploadRequest({ scopeKind: "project", projectId: "prj_1" }, [pngFile()]),
    );

    expect(owner.status).toBe(200);
    expect(serverMocks.ensureScopeMembership).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scopeId: "scs_prj_1" }),
    );

    // A second session replays the byte-identical request against usr_1's project.
    serverMocks.storeBytes.mockClear();
    serverMocks.materializeMediaVersion.mockClear();
    serverMocks.ensureScopeMembership.mockClear();
    serverMocks.resolveCreationScope.mockClear();
    serverMocks.currentUserId.mockResolvedValue("usr_2");
    serverMocks.requireProject.mockResolvedValue(null);
    const intruder = await POST(
      uploadRequest({ scopeKind: "project", projectId: "prj_1" }, [pngFile()]),
    );

    expect(intruder.status).toBe(404);
    expect(await intruder.json()).toEqual({ error: "not_found" });
    // The guard runs before any scope resolution, byte staging or membership write.
    expect(serverMocks.resolveCreationScope).not.toHaveBeenCalled();
    expect(serverMocks.storeBytes).not.toHaveBeenCalled();
    expect(serverMocks.materializeMediaVersion).not.toHaveBeenCalled();
    expect(serverMocks.ensureScopeMembership).not.toHaveBeenCalled();
  });

  it("upload answers 404 when the scope owner rejects the target after the guard passed", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_2");
    serverMocks.requireProject.mockResolvedValue({ id: "prj_1", userId: "usr_1" });
    serverMocks.resolveCreationScope.mockReturnValue({ ok: false, code: "not_found" });
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    const response = await POST(
      uploadRequest({ scopeKind: "project", projectId: "prj_1" }, [pngFile()]),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    expect(serverMocks.storeBytes).not.toHaveBeenCalled();
  });

  it("media preview answers 403 for an owned version whose path escapes every allowed root", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    serverMocks.serverContext.mockReturnValue({
      db: mediaDb(
        {
          dataRef: "data:storage/images/a.png",
          ownerUserId: "usr_1",
          mediaKind: "image",
          byteLength: 10,
        },
        [],
      ),
    });
    const { GET } = await import("@/app/api/media-versions/[id]/route");

    const response = await GET(...mediaRequest("mdv_own"));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
    // A refused path is never streamed as media.
    expect(response.headers.get("content-type") ?? "").not.toContain("image/png");
  });

  it("the event stream refuses an anonymous reader before touching the Data Root", async () => {
    serverMocks.currentUserId.mockResolvedValue(null);
    const { GET } = await import("@/app/api/generations/[requestId]/stream/route");

    const response = await GET(...streamRequest("req_of_usr_1"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(serverMocks.serverContext).not.toHaveBeenCalled();
    expect(serverMocks.getGenerationRequestForUser).not.toHaveBeenCalled();
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  });

  it("a second user cannot open the first user's event stream (404, no SSE body)", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_2");
    serverMocks.getGenerationRequestForUser.mockReturnValue({ ok: false, code: "not_found" });
    const { GET } = await import("@/app/api/generations/[requestId]/stream/route");

    const response = await GET(...streamRequest("req_of_usr_1"));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
    // Ownership is resolved from the session, never from the client's request id.
    expect(serverMocks.getGenerationRequestForUser).toHaveBeenCalledWith(
      expect.anything(),
      "usr_2",
      "req_of_usr_1",
    );
    expect(serverMocks.listGenerationEvents).not.toHaveBeenCalled();
    expect(response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  });
});

// ===========================================================================
// SECTION 11 — failure injection, branch by branch
//
// Every failure branch of the shared HTTP owner and of the creation client
// owners is injected and asserted, so "失败注入分支逐项命中" is a counted
// list rather than a claim.
// ===========================================================================

describe("D-009 — requestJson failure-injection matrix", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("categorizes every defined status class, including the unknown fallback", async () => {
    const { categorizeHttpStatus } = await import("@/lib/api");
    expect(categorizeHttpStatus(0)).toBe("network_unreachable");
    expect(categorizeHttpStatus(401)).toBe("unauthorized");
    expect(categorizeHttpStatus(404)).toBe("not_found");
    expect(categorizeHttpStatus(409)).toBe("conflict");
    expect(categorizeHttpStatus(422)).toBe("validation_error");
    expect(categorizeHttpStatus(503)).toBe("server_error");
    expect(categorizeHttpStatus(418)).toBe("unknown");
  });

  it("treats a 2xx response with an unparseable body as a protocol failure", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>not json</html>", { status: 200 })),
    );
    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure).toEqual({ status: 0, body: null });
  });

  it("keeps the HTTP status when a non-2xx body is unparseable", async () => {
    const { requestJson } = await import("@/lib/api");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>oops</html>", { status: 503 })),
    );
    const result = await requestJson("/api/test");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure).toEqual({ status: 503, body: null });
  });

  it("preserves the structured body of a categorized failure", async () => {
    const { requestJson } = await import("@/lib/api");
    const conflicts = [{ field: "durationSec", reason: "out_of_range" }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "capability_conflict", conflicts }, 422)),
    );
    const result = await requestJson<unknown, { error: string; conflicts: unknown[] }>(
      "/api/generations",
      { method: "POST", json: {} },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.status).toBe(422);
      expect(result.failure.body?.conflicts).toEqual(conflicts);
    }
  });
});

describe("D-009/D-011 — creation client failure-injection matrix", () => {
  const RECIPE = { modality: "video" } as never;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("validateGenerationDraft surfaces the status of a rejected precheck", async () => {
    stubFetch(500, { error: "boom" });
    await expect(
      validateGenerationDraft({ scope: { kind: "private" }, recipe: RECIPE }),
    ).rejects.toThrow("validate_failed_500");
  });

  it("createCreationThread surfaces the status of a rejected thread creation", async () => {
    stubFetch(404, { error: "not_found" });
    await expect(createCreationThread({ kind: "project", projectId: "prj_1" })).rejects.toThrow(
      "create_thread_failed_404",
    );
  });

  it("listCreationAssets surfaces the status of a rejected asset read", async () => {
    stubFetch(503, { error: "unavailable" });
    await expect(listCreationAssets({ tab: "private" })).rejects.toThrow("assets_failed_503");
  });

  it("fetchCreationTimelineRequests surfaces the status of a rejected timeline read", async () => {
    stubFetch(404, { error: "not_found" });
    await expect(fetchCreationTimelineRequests("thr_gone")).rejects.toThrow("timeline_failed_404");
  });

  it("createDerivation surfaces the status of a rejected derive", async () => {
    stubFetch(409, { error: "idempotency_conflict" });
    await expect(
      createDerivation({ sourceCandidateId: "mdv_1", operation: "extend" }),
    ).rejects.toThrow("derive_failed_409");
  });

  it("archive preview distinguishes a foreign target (404) from a bodyless 200", async () => {
    stubFetch(404, { error: "not_found" });
    await expect(previewMediaArchive("mdv_1", "prj_foreign")).rejects.toThrow(
      "archive_preview_failed_404",
    );
    vi.unstubAllGlobals();
    stubFetch(200, {});
    await expect(previewMediaArchive("mdv_1", "prj_1")).rejects.toThrow(
      "archive_preview_failed_200",
    );
  });

  it("archive commit distinguishes a version conflict (409) from a bodyless 200", async () => {
    stubFetch(409, { error: "version_mismatch" });
    await expect(commitMediaArchive("mdv_1", "prj_1")).rejects.toThrow("archive_commit_failed_409");
    vi.unstubAllGlobals();
    stubFetch(200, {});
    await expect(commitMediaArchive("mdv_1", "prj_1")).rejects.toThrow("archive_commit_failed_200");
  });

  it("submitGeneration maps each field-level failure to its own kind", async () => {
    const cases: {
      label: string;
      status: number;
      body: unknown;
      expected: Record<string, unknown>;
    }[] = [
      {
        label: "capability_conflict (422)",
        status: 422,
        body: { error: "capability_conflict", conflicts: [{ field: "durationSec" }] },
        expected: { kind: "capability_conflict", conflicts: [{ field: "durationSec" }] },
      },
      {
        label: "invalid_recipe (422)",
        status: 422,
        body: { error: "invalid_recipe" },
        expected: { kind: "invalid_recipe" },
      },
      {
        label: "input_version_missing (422)",
        status: 422,
        body: { error: "input_version_missing", mediaVersionId: "mdv_9" },
        expected: { kind: "input_version", mediaVersionId: "mdv_9" },
      },
      {
        label: "input_version_forbidden (403)",
        status: 403,
        body: { error: "input_version_forbidden" },
        expected: { kind: "input_version" },
      },
      {
        label: "idempotency_conflict (409)",
        status: 409,
        body: { error: "idempotency_conflict" },
        expected: { kind: "idempotency_conflict" },
      },
      {
        label: "unrecognized error",
        status: 500,
        body: { error: "boom" },
        expected: { kind: "request_failed", status: 500 },
      },
      {
        label: "unparseable success body",
        status: 200,
        body: { requestId: 42 },
        expected: { kind: "request_failed", status: 200 },
      },
    ];

    for (const testCase of cases) {
      vi.unstubAllGlobals();
      stubFetch(testCase.status, testCase.body);
      const outcome = await submitGeneration({
        threadId: "thr_1",
        recipe: RECIPE,
        requestId: "rid_1",
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure).toEqual(testCase.expected);
    }
  });

  it("upload returns per-file failures instead of failing the whole batch", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    serverMocks.serverContext.mockReturnValue({ db: { marker: "db" } });
    serverMocks.resolveCreationScope.mockReturnValue({
      ok: true,
      value: { id: "scs_private", kind: "private", projectId: null },
      changes: [],
    });
    serverMocks.storeBytes.mockReturnValue("data:storage/images/obj.png");
    serverMocks.materializeMediaVersion.mockReturnValue({ id: "mdv_1", reused: false });
    serverMocks.ensureScopeMembership.mockReturnValue({
      ok: true,
      membershipId: "mam_1",
      reused: false,
    });
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    const response = await POST(
      uploadRequest({ scopeKind: "private" }, [
        { name: "note.txt", type: "text/plain", bytes: [0x00, 0x01] },
        // A truncated PNG signature must be rejected as a spoofed declaration.
        { name: "fake.png", type: "image/png", bytes: PNG_BYTES.slice(0, 4) },
      ]),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      versions: { error?: string; name: string }[];
    };
    expect(body.versions.map((item) => item.error)).toEqual(["unsupported_mime", "spoofed_mime"]);
    // A rejected file never reaches storage.
    expect(serverMocks.storeBytes).not.toHaveBeenCalled();
  });

  it("upload rejects a project scope without a project id", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    const response = await POST(uploadRequest({ scopeKind: "project" }, [pngFile()]));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_scope" });
    expect(serverMocks.requireProject).not.toHaveBeenCalled();
  });

  it("upload answers 404 when the shared project guard rejects the target project", async () => {
    serverMocks.currentUserId.mockResolvedValue("usr_1");
    serverMocks.requireProject.mockResolvedValue(null);
    const { POST } = await import("@/app/api/creation/assets/upload/route");

    const response = await POST(
      uploadRequest({ scopeKind: "project", projectId: "prj_foreign" }, [pngFile()]),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});

// ===========================================================================
// SECTION 11b — D-009/D-011: the required failure classes, counted
//
// "失败注入分支逐项命中" is asserted as a set: each of 401 / 403 / 404 / 409 /
// network failure must be produced by a real creation-chain command, and the
// observed set must equal the required set.
// ===========================================================================

describe("D-009/D-011 — 401 / 403 / 404 / 409 / network failure all reach the chain", () => {
  const RECIPE = { modality: "video" } as never;

  /** The status classes the acceptance owner must hit; 0 is a network failure. */
  const REQUIRED_STATUSES = [0, 401, 403, 404, 409];

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("surfaces every required class through a real creation-chain command", async () => {
    const hit: number[] = [];

    // 401 — the session is gone; the throwing owner carries the status code.
    stubFetch(401, { error: "unauthorized" });
    await expect(listCreationAssets({ tab: "private" })).rejects.toThrow("assets_failed_401");
    hit.push(401);

    // 403 — a referenced version is not visible to the caller; mapped to its own kind.
    vi.unstubAllGlobals();
    stubFetch(403, { error: "input_version_forbidden" });
    const forbidden = await submitGeneration({
      threadId: "thr_1",
      recipe: RECIPE,
      requestId: "rid_1",
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) expect(forbidden.failure.kind).toBe("input_version");
    hit.push(403);

    // 404 — a foreign or vanished thread.
    vi.unstubAllGlobals();
    stubFetch(404, { error: "not_found" });
    await expect(fetchCreationTimelineRequests("thr_gone")).rejects.toThrow("timeline_failed_404");
    hit.push(404);

    // 409 — an idempotency / version conflict on the archive commit.
    vi.unstubAllGlobals();
    stubFetch(409, { error: "version_mismatch" });
    await expect(commitMediaArchive("mdv_1", "prj_1")).rejects.toThrow("archive_commit_failed_409");
    hit.push(409);

    // Network failure — fetch rejects without a Response: status 0, no throw
    // from the structured owner, and a 0-status suffix on the throwing owners.
    vi.unstubAllGlobals();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(createCreationThread({ kind: "private" })).rejects.toThrow(
      "create_thread_failed_0",
    );
    const offline = await submitGeneration({
      threadId: "thr_1",
      recipe: RECIPE,
      requestId: "rid_1",
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.failure).toEqual({ kind: "request_failed", status: 0 });
    hit.push(0);

    // Every required class was injected; none was skipped.
    expect([...hit].sort((a, b) => a - b)).toEqual(REQUIRED_STATUSES);
  });
});

// ===========================================================================
// SECTION 12 — D-011/D-012: media surface, SSE continuity and entry intents
// ===========================================================================

function requestWithOutputs(
  outputOverrides: Partial<TimelineRequestWithOutputs["outputs"][number]> = {},
): TimelineRequestWithOutputs {
  return {
    id: "req_1",
    state: "succeeded",
    createdAt: Date.UTC(2026, 0, 1),
    modality: "video",
    promptText: "a lighthouse in the storm",
    outputs: [
      {
        id: "out_1",
        requestId: "req_1",
        ordinal: 0,
        state: "ready",
        mediaVersionId: "mdv_1",
        mediaKind: "image",
        ...outputOverrides,
      },
    ],
  };
}

function renderTimeline(props: Parameters<typeof CreationTimeline>[0]): string {
  return renderToStaticMarkup(
    <I18nProvider>
      <CreationTimeline {...props} />
    </I18nProvider>,
  );
}

describe("D-011/D-012 — candidate media renders through the authorized route", () => {
  it("renders a ready image from /api/media-versions, never from a raw storage path", () => {
    const html = renderTimeline({ requests: [requestWithOutputs({ mediaKind: "image" })] });
    expect(html).toContain('src="/api/media-versions/mdv_1"');
    expect(html).not.toMatch(/src="(?:data:|https?:|file:|\/storage)/);
  });

  it("renders video candidates paused, muted and metadata-only", () => {
    const html = renderTimeline({ requests: [requestWithOutputs({ mediaKind: "video" })] });
    expect(html).toContain("<video");
    expect(html).toContain('preload="metadata"');
    expect(html).toContain("muted");
    expect(html).toContain("playsInline");
    expect(html).not.toContain("autoplay");
  });

  it("offers the wired derive actions and explains a gated download", () => {
    const html = renderTimeline({
      requests: [requestWithOutputs({ state: "placeholder", mediaVersionId: null })],
      onDownload: vi.fn(),
      onVariant: vi.fn(),
      onExtend: vi.fn(),
      onRegenerate: vi.fn(),
    });
    expect(html).toContain('data-candidate-action="download"');
    // 2026-09-24: only download/use_reference/archive are buttons on this
    // surface now — variant/extend/regenerate stay real server actions
    // (creationTimelineModel still computes them) but no longer render here.
    expect(html).not.toContain('data-candidate-action="variant"');
    expect(html).not.toContain('data-candidate-action="extend"');
    expect(html).not.toContain('data-candidate-action="regenerate"');
    // D-013: a gated action explains itself instead of disappearing silently.
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Download needs a stored media version.");
    // F-017: the home surface wires no archive callback yet, so archive renders
    // disabled and explains itself instead of vanishing from the action row.
    expect(html).toContain('data-candidate-action="archive" data-candidate-action-wired="false"');
    expect(html).toContain("This action is not available on this surface.");
  });
});

describe("D-011 — SSE store keeps streams isolated and survives a reconnect", () => {
  it("never lets one stream's error disturb a settled sibling", async () => {
    const { GenerationStreamStore } = await import("@/lib/client/generationStream");
    const store = new GenerationStreamStore();

    store.applyEvent({ type: "started", key: "chapter:chp_1" });
    store.applyEvent({ type: "delta", key: "chapter:chp_1", delta: "ok" });
    store.applyEvent({ type: "done", key: "chapter:chp_1" });
    store.applyEvent({ type: "started", key: "chapter:chp_2" });
    store.applyEvent({ type: "error", key: "chapter:chp_2", error: "provider_timeout" });

    expect(store.get("chapter:chp_1")).toEqual({ text: "ok", items: [], status: "done" });
    expect(store.get("chapter:chp_2")?.status).toBe("error");
  });

  it("reopens a settled stream when a delta arrives from a reconnect race", async () => {
    const { GenerationStreamStore } = await import("@/lib/client/generationStream");
    const store = new GenerationStreamStore();

    store.applyEvent({ type: "started", key: "chapter:chp_1" });
    store.applyEvent({ type: "delta", key: "chapter:chp_1", delta: "a" });
    store.applyEvent({ type: "done", key: "chapter:chp_1" });
    store.applyEvent({ type: "delta", key: "chapter:chp_1", delta: "b" });

    expect(store.get("chapter:chp_1")).toEqual({ text: "ab", items: [], status: "generating" });
  });

  it("adopts the server snapshot as the recovery truth and drops vanished streams", async () => {
    const { GenerationStreamStore } = await import("@/lib/client/generationStream");
    const store = new GenerationStreamStore();

    store.applyEvent({ type: "started", key: "chapter:stale" });
    store.applySnapshot([
      { key: "chapter:chp_9", text: "server truth", items: [], status: "done" },
    ]);

    expect(store.get("chapter:stale")).toBeNull();
    expect(store.get("chapter:chp_9")).toEqual({ text: "server truth", items: [], status: "done" });
  });
});

describe("D-008 — the home project entries carry the shared intent", () => {
  const shelfHtml = (): string =>
    renderToStaticMarkup(
      <I18nProvider>
        <CreationScopeShelf
          committed={false}
          selectedScope={{ kind: "private" }}
          projects={[
            {
              id: "prj_1",
              name: "First",
              projectType: "comic_drama",
              sceneLabel: "Comic drama",
              latestActivityAt: Date.UTC(2026, 0, 1),
              accessible: true,
            },
          ]}
        />
      </I18nProvider>,
    );

  it("lists existing projects as the shelf's only affordance", () => {
    const html = shelfHtml();
    expect(html).toContain("First");
    expect(html).toContain('data-scope-card="project"');
  });

  it("keeps every project entry a real link with no second create form on /", () => {
    const html = shelfHtml();
    // Entry stage comes from the scenario registry: comic_drama -> novel.
    expect(html).toContain('href="/p/prj_1/novel"');
    // The search / all-projects / new-project secondary actions were removed;
    // no create form may be reintroduced here either.
    expect(html).not.toContain('href="/projects');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
  });
});
