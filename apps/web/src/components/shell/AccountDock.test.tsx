import { GeneralSection } from "@/components/settings/GeneralSection";
/**
 * AccountDock 的行为契约：加载、未登录、已登录三种状态；菜单的展开/收起与 Escape、
 * 点击外部关闭；退出登录要清当前用户缓存与 query cache 并跳转 `/login`；设置入口打开
 * `SettingsModal`；语言与主题仅在设置通用内调用共享 setter。
 *
 * 两点 fixture 说明：界面文案来自 `locale: "en"` 的 `t` mock，所以断言里出现的是那批英文值；
 * `mockUseCurrentUserReturn` 补齐 react-query 结果对象的全部字段，避免只 mock 用到的属性时
 * 组件读到 undefined。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { act, cleanup, fireEvent, render as renderView, screen } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { getOpenSettingsSubscriberCount, openSettings } from "@/lib/client/openSettings";
import { AccountDock, AccountSettingsHost } from "./AccountDock";

function render(dock: React.ReactElement) {
  return renderView(
    <>
      {dock}
      <AccountSettingsHost />
    </>,
  );
}

// ── 提升到 mock 工厂可用的 helper ──────────────────────────────────────────────────

const mockRouterReplace = vi.hoisted(() => vi.fn());
const mockClearCurrentUserCache = vi.hoisted(() => vi.fn());
const mockSetLocale = vi.hoisted(() => vi.fn());
const mockUseCurrentUser = vi.hoisted(() => vi.fn());
const mockQueryClientClear = vi.hoisted(() => vi.fn());
const mockUseQueryClient = vi.hoisted(() =>
  vi.fn(() => ({ removeQueries: vi.fn(), clear: mockQueryClientClear })),
);
const mockFetch = vi.hoisted(() => vi.fn());
const mockSetMode = vi.hoisted(() => vi.fn());
const mockPreferences = vi.hoisted(() => ({ locale: "en" as Locale }));

// ── 模块 mock ────────────────────────────────────────────────────────────────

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
    locale: mockPreferences.locale,
    t: DICTIONARIES[mockPreferences.locale],
    setLocale: mockSetLocale,
  }),
}));

vi.mock("@/lib/theme/provider", () => ({
  useTheme: () => ({ mode: "system", setMode: mockSetMode }),
}));

vi.mock("@/components/AdminPreview", () => ({
  AdminPreview: () => <div data-testid="admin-preview" />,
}));

vi.mock("@/components/settings/SettingsModal", () => ({
  SettingsModal: ({
    open,
    initialSection,
  }: {
    open: boolean;
    initialSection?: string;
  }) =>
    open ? (
      <div data-testid="settings-modal" data-initial-section={initialSection}>
        <GeneralSection />
      </div>
    ) : null,
}));

// ── 测试 helper ──────────────────────────────────────────────────────────────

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

// ── 用例 ─────────────────────────────────────────────────────────────────────

afterEach(() => {
  document.documentElement.className = "";
  cleanup();
});

describe("AccountDock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPreferences.locale = "en";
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
      expect(screen.getByText("Bo")).toBeInTheDocument(); // 首字母头像取名字的前 2 个字符
    });

    it("shows role badge for non-user roles", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ data: { user: mockUser({ role: "admin" }) } }),
      );
      render(<AccountDock />);

      // 触发按钮上显示角色徽标
      expect(screen.getByText("admin")).toBeInTheDocument();
    });

    it("does NOT show role badge for 'user' role", () => {
      mockUseCurrentUser.mockReturnValue(
        mockUseCurrentUserReturn({ data: { user: mockUser({ role: "user" }) } }),
      );
      render(<AccountDock />);

      // role 为 user 时不渲染角色徽标：组件只在 role !== "user" 时才渲染角色
      // 用户名 Alice 里不含 user 这个角色字符串，不会造成误命中
      expect(screen.queryByText("admin")).not.toBeInTheDocument();
      expect(screen.queryByText("moderator")).not.toBeInTheDocument();
      // 触发按钮仍应显示用户名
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

      // 预览徽标应显示在触发按钮上
      expect(screen.getByText(DICTIONARIES.en.previewMode)).toBeInTheDocument();
      // AdminPreview 组件渲染在菜单里；菜单默认收起，所以先展开再断言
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

      // 菜单现在应可见，并带有菜单项
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();
      expect(screen.getByText("Settings")).toBeInTheDocument();
    });

    it.each(
      (["en", "zh", "ja"] as const).flatMap((locale) =>
        (["user", "admin", "preview"] as const).flatMap((identity) =>
          (["dark", "light"] as const).map((theme) => ({ locale, identity, theme })),
        ),
      ),
    )(
      "PREF-001：$locale/$identity/$theme 账户面板不再显示语言与主题快捷控件",
      ({ locale, identity, theme }) => {
        mockPreferences.locale = locale;
        const t = DICTIONARIES[locale];
        document.documentElement.className = theme;
        mockUseCurrentUser.mockReturnValue(
          mockUseCurrentUserReturn({
            data: {
              user: mockUser({
                role: identity === "admin" ? "admin" : "user",
                canPreview: identity !== "user",
                preview: identity === "preview",
              }),
            },
          }),
        );
        render(<AccountDock />);
        fireEvent.click(screen.getByRole("button", { name: t.account }));

        expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
        expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
        expect(screen.queryByRole("radio")).not.toBeInTheDocument();
        expect(screen.queryByLabelText(t.theme)).not.toBeInTheDocument();
        expect(screen.queryByLabelText(t.language)).not.toBeInTheDocument();
        expect(screen.getAllByRole("menuitem")).toHaveLength(2);
        expect(screen.getByRole("menuitem", { name: t.settings })).toBeInTheDocument();
        expect(screen.getByRole("menuitem", { name: t.logout })).toBeInTheDocument();
      },
    );

    it.each(["en", "zh", "ja"] as const)("%s：设置通用仍可切换语言和三种主题", (locale) => {
      mockPreferences.locale = locale;
      const t = DICTIONARIES[locale];
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);
      fireEvent.click(screen.getByRole("button", { name: t.account }));
      fireEvent.click(screen.getByRole("menuitem", { name: t.settings }));

      expect(screen.queryByTestId("account-popover")).not.toBeInTheDocument();
      expect(screen.getByText(t.generalSection)).toBeInTheDocument();
      const language = screen.getByRole("combobox", { name: t.language });
      expect(language).toHaveValue(locale);
      expect(screen.getAllByRole("option")).toHaveLength(3);
      const nextLocale = locale === "zh" ? "ja" : "zh";
      fireEvent.change(language, { target: { value: nextLocale } });
      expect(mockSetLocale).toHaveBeenCalledWith(nextLocale);

      expect(screen.getByRole("radiogroup", { name: t.theme })).toBeInTheDocument();
      for (const [mode, label] of [
        ["system", t.themeSystem],
        ["dark", t.themeDark],
        ["light", t.themeLight],
      ]) {
        fireEvent.click(screen.getByRole("radio", { name: label }));
        expect(mockSetMode).toHaveBeenCalledWith(mode);
      }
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

      // 在 document.body 上触发 mousedown（菜单外）
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole("menu", { name: "Account menu" })).not.toBeInTheDocument();
    });

    it("does NOT close menu on mousedown inside the menu", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      const trigger = screen.getByRole("button", { name: /account/i });
      fireEvent.click(trigger);
      const menu = screen.getByRole("menu", { name: "Account menu" });

      // 在菜单自身上触发 mousedown
      fireEvent.mouseDown(menu);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeInTheDocument();
    });
  });

  describe("action: logout", () => {
    it("calls clearCurrentUserCache and router.replace('/login') on logout", async () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      globalThis.fetch = mockFetch.mockResolvedValue({ ok: true });
      render(<AccountDock />);

      // 打开菜单
      fireEvent.click(screen.getByRole("button", { name: /account/i }));

      // 点退出登录
      const logoutButton = screen.getByRole("menuitem", { name: DICTIONARIES.en.logout });
      fireEvent.click(logoutButton);

      // 等异步退出流程走完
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

  describe("channel: openSettings (D-1403)", () => {
    it("opens SettingsModal at specified section when openSettings is called", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      expect(screen.queryByTestId("settings-modal")).not.toBeInTheDocument();

      act(() => {
        openSettings("general");
      });

      const modal = screen.getByTestId("settings-modal");
      expect(modal).toBeInTheDocument();
      expect(modal).toHaveAttribute("data-initial-section", "general");
    });

    it("falls back to default undefined initialSection on unknown section", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      render(<AccountDock />);

      act(() => {
        openSettings("unknown_test_section" as any);
      });

      const modal = screen.getByTestId("settings-modal");
      expect(modal).toBeInTheDocument();
      expect(modal).not.toHaveAttribute("data-initial-section");
    });

    it("unsubscribes when unmounted and does not leak listeners", () => {
      mockUseCurrentUser.mockReturnValue(mockUseCurrentUserReturn());
      const initialCount = getOpenSettingsSubscriberCount();
      const view = render(<AccountDock />);
      expect(getOpenSettingsSubscriberCount()).toBe(initialCount + 1);

      view.unmount();
      expect(getOpenSettingsSubscriberCount()).toBe(initialCount);

      expect(() => {
        openSettings("general");
      }).not.toThrow();
    });
  });
});
