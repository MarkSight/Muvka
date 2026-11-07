import { COMMERCE_STRINGS } from "@/lib/i18n/commerce";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  queryState: { data: undefined as unknown },
  commerceData: undefined as unknown,
  setMode: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("@/lib/theme/provider", () => ({
  useTheme: () => ({
    mode: "dark",
    resolved: "dark",
    themeId: "mal-dark",
    setMode: mocks.setMode,
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  // 按 query key 分发数据：只有 `me` 查询拿到用户行，其余查询都当没数据。
  useQuery: (options: Record<string, unknown> & { queryKey: unknown[] }) => ({
    data:
      options.queryKey[0] === "me"
        ? mocks.queryState.data
        : options.queryKey[0] === "me-commerce"
          ? mocks.commerceData
          : undefined,
    isLoading: false,
    isError: false,
    ...options,
  }),
  useMutation: (options: Record<string, unknown>) => ({
    mutate: vi.fn(),
    isPending: false,
    ...options,
  }),
}));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ t: DICTIONARIES.zh, locale: "zh", setLocale: vi.fn() }),
}));

import { AccountSection } from "./CommerceSection";
import { GeneralSection } from "./GeneralSection";
import { SettingsModal } from "./SettingsModal";

/** 以指定角色渲染设置弹窗的静态标记；渲染前必须先给 `me` 查询塞好用户行。 */
function renderSettings(role: "user" | "admin"): string {
  mocks.queryState.data = {
    user: { id: "usr_1", name: "U", locale: "zh", role, preview: false },
  };
  return renderToStaticMarkup(<SettingsModal open onClose={() => {}} />);
}

beforeEach(() => {
  mocks.queryState.data = undefined;
  mocks.commerceData = undefined;
  mocks.setMode.mockClear();
});

afterEach(cleanup);

describe("settings section gating and commerce i18n (D-003)", () => {
  it("keeps every commerce string consistent across en/zh/ja", () => {
    for (const [key, labels] of Object.entries(COMMERCE_STRINGS)) {
      for (const locale of ["en", "zh", "ja"] as const) {
        expect(typeof labels[locale], `${key}.${locale}`).toBe("string");
        expect(labels[locale].length, `${key}.${locale}`).toBeGreaterThan(0);
      }
    }
  });

  it("shows exactly one API-connections entry and hides admin tabs from users", () => {
    const html = renderSettings("user");
    expect(html).toContain(COMMERCE_STRINGS.apiConnections.zh);
    expect(html).not.toContain(DICTIONARIES.zh.modelServices);
    expect(html).not.toContain(DICTIONARIES.zh.scenariosSection);
    expect(html).not.toContain(DICTIONARIES.zh.skillRoutesSection);
    expect(html).not.toContain(DICTIONARIES.zh.storage);
    // 任何地方都不该出现范围切换：「管理范围」这个标签会暗示还存在一个已经取消的选择。
    expect(html).not.toContain("管理范围");
  });

  it("shows the system tabs for admins (still no scope switch)", () => {
    const html = renderSettings("admin");
    expect(html).toContain(COMMERCE_STRINGS.apiConnections.zh);
    expect(html).toContain(DICTIONARIES.zh.modelServices);
    expect(html).toContain(DICTIONARIES.zh.scenariosSection);
    expect(html).toContain(DICTIONARIES.zh.skillRoutesSection);
    expect(html).toContain(DICTIONARIES.zh.storage);
    expect(html).not.toContain("管理范围");
  });

  it("offers the General tab (theme + language) to users and admins alike", () => {
    for (const role of ["user", "admin"] as const) {
      const html = renderSettings(role);
      expect(html).toContain(DICTIONARIES.zh.generalSection);
    }
  });

  it("renders theme choices and every locale inside the General section", () => {
    const html = renderToStaticMarkup(<GeneralSection />);
    expect(html).toContain(DICTIONARIES.zh.theme);
    expect(html).toContain(DICTIONARIES.zh.themeSystem);
    expect(html).toContain(DICTIONARIES.zh.themeLight);
    expect(html).toContain(DICTIONARIES.zh.themeDark);
    expect(html).toContain(DICTIONARIES.zh.language);
    // 语言选择器列出所有受支持的 locale。
    expect(html).toContain("English");
    expect(html).toContain("中文");
    expect(html).toContain("日本語");
  });

  // T-E01-F03-003 moved here from the account dock (2026-09-26): the three-way
  // system/dark/light control lives in Settings → 通用 as the single home.
  it("GeneralSection shows the network block only when serverNetwork is true", () => {
    expect(renderToStaticMarkup(<GeneralSection />)).not.toContain("data-network-proxy");
    expect(renderToStaticMarkup(<GeneralSection serverNetwork={false} />)).not.toContain(
      "data-network-proxy",
    );
    const html = renderToStaticMarkup(<GeneralSection serverNetwork />);
    expect(html).toContain("data-network-proxy");
    expect(html).toContain(DICTIONARIES.zh.networkProxySection);
    // 主题与语言两行仍在。
    expect(html).toContain(DICTIONARIES.zh.theme);
    expect(html).toContain(DICTIONARIES.zh.language);
  });

  describe("network block entry rule (U-901)", () => {
    function openGeneral(user: Record<string, unknown> | null): boolean {
      mocks.queryState.data = { user };
      render(<SettingsModal open onClose={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: DICTIONARIES.zh.generalSection }));
      return document.querySelector("[data-network-proxy]") !== null;
    }
    const person = (extra: Record<string, unknown>) => ({
      id: "usr_1",
      name: "U",
      locale: "zh",
      preview: false,
      ...extra,
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("server deployment: only a system admin sees it", () => {
      expect(openGeneral(person({ role: "user" }))).toBe(false);
      cleanup();
      expect(openGeneral(person({ role: "admin" }))).toBe(true);
    });

    it("local edition: any signed-in user sees it, an anonymous visitor does not", () => {
      vi.stubEnv("NEXT_PUBLIC_MUVKA_DEPLOYMENT", "local");
      expect(openGeneral(person({ role: "user" }))).toBe(true);
      cleanup();
      expect(openGeneral(null)).toBe(false);
    });

    it("trial edition counts as local", () => {
      vi.stubEnv("NEXT_PUBLIC_MUVKA_EDITION", "trial");
      expect(openGeneral(person({ role: "user" }))).toBe(true);
    });

    it("preview mode never shows it", () => {
      vi.stubEnv("NEXT_PUBLIC_MUVKA_DEPLOYMENT", "local");
      expect(openGeneral(person({ role: "user", preview: true }))).toBe(false);
    });
  });

  it("offers a three-way system/dark/light theme control with the active mode checked", () => {
    render(<GeneralSection />);

    const themeGroup = screen.getByRole("radiogroup", { name: DICTIONARIES.zh.theme });
    expect(within(themeGroup).getAllByRole("radio")).toHaveLength(3);

    const system = screen.getByRole("radio", { name: DICTIONARIES.zh.themeSystem });
    const dark = screen.getByRole("radio", { name: DICTIONARIES.zh.themeDark });
    const light = screen.getByRole("radio", { name: DICTIONARIES.zh.themeLight });
    expect(system).toHaveAttribute("aria-checked", "false");
    expect(dark).toHaveAttribute("aria-checked", "true");
    expect(light).toHaveAttribute("aria-checked", "false");

    fireEvent.click(light);
    expect(mocks.setMode).toHaveBeenCalledWith("light");

    fireEvent.click(system);
    expect(mocks.setMode).toHaveBeenCalledWith("system");
  });
});

describe("Account & Plan placeholders (E2E F-037)", () => {
  const plan = (priceCents: number, credits: number) => ({ priceCents, credits });
  function seed(ledger: unknown[], plus = plan(0, 0)) {
    mocks.commerceData = {
      account: { balance: 0, tier: "free", expiresAt: null },
      config: {
        version: 1,
        plans: { free: plan(0, 0), plus, pro: plan(2000, 5000), ultra: plan(0, 0) },
        tariffs: [],
      },
      ledger,
    };
  }

  it("shows 未开放 on zero-price zero-credit plan cards and keeps real plans intact", () => {
    seed([]);
    render(<AccountSection />);
    // plus 与 ultra 都是 0/0 占位。
    expect(screen.getAllByText(COMMERCE_STRINGS.planUnavailable.zh)).toHaveLength(2);
    // 有价格的套餐照常显示价格与额度。
    expect(screen.getByText(/\$20 \/ 5000/)).toBeInTheDocument();
    expect(screen.queryByText(/\$0 \/ 0/)).toBeNull();
  });

  it("账户数据未到时显示骨架，不闪出 $0 / 0 占位卡与 0 余额", () => {
    mocks.commerceData = undefined;
    render(<AccountSection />);
    expect(screen.queryByText(/\$0 \/ 0/)).toBeNull();
    expect(screen.queryByText(COMMERCE_STRINGS.planUnavailable.zh)).toBeNull();
    expect(screen.getAllByTestId("plan-skeleton")).toHaveLength(3);
  });

  it("does not mark a plan unavailable when it has a price or credits", () => {
    seed([], plan(0, 100));
    render(<AccountSection />);
    expect(screen.getAllByText(COMMERCE_STRINGS.planUnavailable.zh)).toHaveLength(1);
  });

  it("shows an empty state when the ledger has no rows, but not before data arrives", () => {
    seed([]);
    const { unmount } = render(<AccountSection />);
    expect(screen.getByText(COMMERCE_STRINGS.ledgerEmpty.zh)).toBeInTheDocument();
    unmount();
    mocks.commerceData = undefined;
    render(<AccountSection />);
    expect(screen.queryByText(COMMERCE_STRINGS.ledgerEmpty.zh)).toBeNull();
  });

  it("renders the admin-only grant note in a neutral tone, not a warning", () => {
    seed([]);
    render(<AccountSection />);
    const note = screen.getByText(COMMERCE_STRINGS.paymentReservedNote.zh);
    expect(note.className).not.toContain("status-warning");
    expect(note.className).toContain("text-fg-subtle");
  });

  describe("notification preference row (D-1013)", () => {
    function stubNotification(permission: NotificationPermission | null) {
      if (permission === null) {
        vi.stubGlobal("Notification", undefined);
        return;
      }
      const requestPermission = vi.fn().mockResolvedValue("granted");
      vi.stubGlobal("Notification", { permission, requestPermission });
      return requestPermission;
    }

    beforeEach(() => {
      window.localStorage.removeItem("muvka.notifications.enabled");
    });
    afterEach(() => vi.unstubAllGlobals());

    it("renders an on/off radiogroup, on by default, and persists the choice", () => {
      stubNotification("granted");
      render(<GeneralSection />);
      const group = screen.getByRole("radiogroup", { name: DICTIONARIES.zh.notificationsLabel });
      const on = within(group).getByRole("radio", { name: DICTIONARIES.zh.notificationsOn });
      const off = within(group).getByRole("radio", { name: DICTIONARIES.zh.notificationsOff });
      expect(on).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText(DICTIONARIES.zh.notificationsHint)).toBeInTheDocument();
      expect(screen.getByText(DICTIONARIES.zh.notificationsAllowed)).toBeInTheDocument();

      fireEvent.click(off);
      expect(window.localStorage.getItem("muvka.notifications.enabled")).toBe("0");
      expect(off).toHaveAttribute("aria-checked", "true");
    });

    it("offers an allow button while permission is default and requests on click", () => {
      const request = stubNotification("default");
      render(<GeneralSection />);
      fireEvent.click(screen.getByRole("button", { name: DICTIONARIES.zh.notificationsAllow }));
      expect(request).toHaveBeenCalledTimes(1);
    });

    it("explains a blocked permission", () => {
      stubNotification("denied");
      render(<GeneralSection />);
      expect(screen.getByText(DICTIONARIES.zh.notificationsBlocked)).toBeInTheDocument();
    });

    it("disables the control with an explanation when notifications are unavailable", () => {
      stubNotification(null);
      render(<GeneralSection />);
      expect(screen.getByText(DICTIONARIES.zh.notificationsUnavailable)).toBeInTheDocument();
      const group = screen.getByRole("radiogroup", { name: DICTIONARIES.zh.notificationsLabel });
      expect(group).toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("initialSection and safe fallback (D-1404)", () => {
    it("renders into specified initialSection when provided", () => {
      mocks.queryState.data = {
        user: { id: "usr_1", name: "U", locale: "zh", role: "admin", preview: false },
      };
      render(<SettingsModal open onClose={() => {}} initialSection="general" />);
      expect(
        screen.getByRole("heading", { name: DICTIONARIES.zh.generalSection }),
      ).toBeInTheDocument();
    });

    it("falls back to default connections tab if requested section is not permitted for user", () => {
      mocks.queryState.data = {
        user: { id: "usr_1", name: "U", locale: "zh", role: "user", preview: false },
      };
      render(<SettingsModal open onClose={() => {}} initialSection="services" />);
      expect(
        screen.queryByRole("heading", { name: DICTIONARIES.zh.modelServices }),
      ).not.toBeInTheDocument();
    });
  });
});
