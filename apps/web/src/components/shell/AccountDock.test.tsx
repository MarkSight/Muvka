import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { AccountDock } from "./AccountDock";

// ── Hoisted mock helpers (available inside vi.mock factories) ─────────────

const mockRouterReplace = vi.hoisted(() => vi.fn());
const mockClearCurrentUserCache = vi.hoisted(() => vi.fn());
const mockSetLocale = vi.hoisted(() => vi.fn());
const mockUseCurrentUser = vi.hoisted(() => vi.fn());
const mockQueryClientClear = vi.hoisted(() => vi.fn());
const mockUseQueryClient = vi.hoisted(() =>
  vi.fn(() => ({ removeQueries: vi.fn(), clear: mockQueryClientClear })),
);
const mockFetch = vi.hoisted(() => vi.fn());

// ── Module mocks ──────────────────────────────────────────────────────────

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
}));

vi.mock("@/lib/client/currentUser", () => ({
  useCurrentUser: mockUseCurrentUser,
  clearCurrentUserCache: mockClearCurrentUserCache,
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: mockUseQueryClient,
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    locale: "en",
    t: {
      settings: "Settings",
      logout: "Log out",
      notSignedIn: "Not signed in",
      account: "Account",
      accountMenu: "Account menu",
      accountLoading: "Loading account",
      admin: "Admin",
      member: "Member",
      previewMode: "preview",
      theme: "Theme",
      themeLight: "Light",
      themeDark: "Dark",
      themeSystem: "System",
      language: "Language",
    },
    setLocale: mockSetLocale,
  }),
}));

const mockSetMode = vi.hoisted(() => vi.fn());
vi.mock("@/lib/theme/provider", () => ({
  useTheme: () => ({
    mode: "dark",
    resolved: "dark",
    themeId: "mal-dark",
    setMode: mockSetMode,
    theme: "dark",
    setTheme: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));

vi.mock("@/components/AdminPreview", () => ({
  AdminPreview: () => <div data-testid="admin-preview" />,
}));

vi.mock("@/components/settings/SettingsModal", () => ({
  SettingsModal: ({ open }: { open: boolean }) =>
    open ? <div data-testid="settings-modal" /> : null,
}));

// ── Helpers ───────────────────────────────────────────────────────────────

function mockUser(
  overrides: Partial<{
    id: string;
    name: string;
    role: string;
    locale: string;
    canPreview: boolean;
    preview: boolean;
  }> = {},
) {
  return {
    id: "usr_1",
    name: "Alice",
    role: "user",
    locale: "en",
    canPreview: false,
    preview: false,
    ...overrides,
  };
}

function mockUseCurrentUserReturn(
  overrides: {
    isLoading?: boolean;
    isError?: boolean;
    data?: { user: ReturnType<typeof mockUser> | null } | undefined;
  } = {},
) {
  const defaults = {
    isLoading: false,
    isError: false,
    data: { user: mockUser() },
    error: null,
    dataUpdatedAt: 0,
    errorUpdatedAt: 0,
    failureCount: 0,
    failureReason: null,
    isFetched: true,
    isFetchedAfterMount: true,
    isFetching: false,
    isInitialLoading: false,
    isPaused: false,
    isPending: false,
    isRefetchError: false,
    isRefetching: false,
    isStale: false,
    isSuccess: true,
    refetch: vi.fn(),
    status: "success" as const,
    promise: Promise.resolve(),
  };
  return { ...defaults, ...overrides };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("AccountDock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  describe("state: loading", () => {
    it("shows the account skeleton without owning connection status", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ isLoading: true, data: undefined }),
      );
      render(<AccountDock />);

      expect(screen.getByLabelText("Loading account")).toBeInTheDocument();
      expect(
        screen.getByLabelText("Loading account").querySelectorAll(".animate-pulse"),
      ).toHaveLength(2);
    });
  });

  describe("state: error / unauthenticated", () => {
    it('shows "Not signed in" on error', () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ isError: true, data: undefined }),
      );
      render(<AccountDock />);

      expect(screen.getByText("Not signed in")).toBeInTheDocument();
    });

    it('shows "Not signed in" when user is null (session expired)', () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn({ data: { user: null } }));
      render(<AccountDock />);

      expect(screen.getByText("Not signed in")).toBeInTheDocument();
    });
  });

  describe("state: authenticated", () => {
    it("shows user name and initials avatar", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ data: { user: mockUser({ name: "Bob" }) } }),
      );
      render(<AccountDock />);

      expect(screen.getByText("Bob")).toBeInTheDocument();
      expect(screen.getByText("Bo")).toBeInTheDocument(); // initials: first 2 chars
    });

    it("shows role badge for non-user roles", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ data: { user: mockUser({ role: "admin" }) } }),
      );
      render(<AccountDock />);

      // Role badge visible on trigger button
      expect(screen.getByText("admin")).toBeInTheDocument();
    });

    it("does NOT show role badge for 'user' role", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ data: { user: mockUser({ role: "user" }) } }),
      );
      render(<AccountDock />);

      // No role badge should render since role === "user"
      // The component only renders role when role !== "user"
      // The name "Alice" does NOT contain the string "user"
      expect(screen.queryByText("admin")).not.toBeInTheDocument();
      expect(screen.queryByText("moderator")).not.toBeInTheDocument();
      // The trigger button should still show the user name
      expect(screen.getByText("Alice")).toBeInTheDocument();
    });
  });

  describe("state: admin preview", () => {
    it('shows "preview" badge and AdminPreview component', () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({
          data: { user: mockUser({ role: "admin", preview: true }) },
        }),
      );
      render(<AccountDock />);

      // Preview badge should be visible on the trigger button
      expect(screen.getByText("preview")).toBeInTheDocument();
      // AdminPreview component should be rendered inside the menu
      // (but menu is closed by default, so it's not visible yet)
      // Open the menu first
      fireEvent.click(screen.getByRole("button", { name: /account/i }));
      expect(screen.getByTestId("admin-preview")).toBeInTheDocument();
    });
  });

  describe("menu: open/close behavior", () => {
    it("opens menu on trigger click", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);

      // Menu should now be visible with menu items
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();
      expect(screen.getByText("Settings")).toBeInTheDocument();
    });

    it("offers theme and language controls as their own row, same level as Settings (2026-09-25)", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      fireEvent.click(screen.getByRole("button", { name: /account/i }));

      expect(screen.getByRole("combobox", { name: /language/i })).toBeInTheDocument();
      expect(screen.getByRole("radiogroup", { name: /theme/i })).toBeInTheDocument();
    });

    it("offers a three-way system/dark/light theme control with the active mode checked (T-E01-F03-003)", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      fireEvent.click(screen.getByRole("button", { name: /account/i }));

      const radios = screen.getAllByRole("radio");
      expect(radios).toHaveLength(3);

      const system = screen.getByRole("radio", { name: "System" });
      const dark = screen.getByRole("radio", { name: "Dark" });
      const light = screen.getByRole("radio", { name: "Light" });
      expect(system).toHaveAttribute("aria-checked", "false");
      expect(dark).toHaveAttribute("aria-checked", "true");
      expect(light).toHaveAttribute("aria-checked", "false");

      fireEvent.click(light);
      expect(mockSetMode).toHaveBeenCalledWith("light");

      fireEvent.click(system);
      expect(mockSetMode).toHaveBeenCalledWith("system");
    });

    it("closes menu on second trigger click", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();

      fireEvent.click(trigger);
      expect(screen.queryByRole("menu", { name: "Account menu" })).not.toBeInTheDocument();
    });
  });

  describe("menu: keyboard navigation", () => {
    it("closes menu on Escape and returns focus to trigger", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("menu", { name: "Account menu" })).not.toBeInTheDocument();
      expect(document.activeElement).toBe(trigger);
    });
  });

  describe("menu: click outside", () => {
    it("closes menu on mousedown outside", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();

      // Fire mousedown on the document body (outside the menu)
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole("menu", { name: "Account menu" })).not.toBeInTheDocument();
    });

    it("does NOT close menu on mousedown inside the menu", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);
      const menu = screen.getByRole("menu", { name: "Account menu" });

      // Fire mousedown on the menu itself
      fireEvent.mouseDown(menu);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();
    });
  });

  describe("action: logout", () => {
    it("calls clearCurrentUserCache and router.replace('/login') on logout", async () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      globalThis.fetch = mockFetch.mockResolvedValue({ ok: true });
      render(<AccountDock />);

      // Open menu
      fireEvent.click(screen.getByRole("button", { name: /account/i }));

      // Click logout
      const logoutButton = screen.getByRole("menuitem", { name: /log out/i });
      fireEvent.click(logoutButton);

      // Wait for async logout to settle
      await vi.waitFor(() => {
        expect(mockFetch).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
        expect(mockClearCurrentUserCache).toHaveBeenCalled();
        expect(mockQueryClientClear).toHaveBeenCalled();
        expect(mockRouterReplace).toHaveBeenCalledWith("/login");
      });
    });
  });

  describe("action: settings", () => {
    it("opens SettingsModal when clicking Settings", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      fireEvent.click(screen.getByRole("button", { name: /account/i }));
      expect(screen.queryByTestId("settings-modal")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("menuitem", { name: /settings/i }));
      expect(screen.getByTestId("settings-modal")).toBeInTheDocument();
    });
  });
});
