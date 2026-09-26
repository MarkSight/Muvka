import { COMMERCE_STRINGS } from "@/lib/i18n/commerce";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  queryState: { data: undefined as unknown },
  setMode: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ api: mocks.api }));
vi.mock("@/lib/theme/provider", () => ({
  useTheme: () => ({
    mode: "dark",
    resolved: "dark",
    themeId: "mal-dark",
    setMode: mocks.setMode,
    theme: "dark",
    setTheme: vi.fn(),
    toggleTheme: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  // Data is handed out per query key: only the "me" query gets the user row.
  useQuery: (options: Record<string, unknown> & { queryKey: unknown[] }) => ({
    data: options.queryKey[0] === "me" ? mocks.queryState.data : undefined,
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

import { GeneralSection } from "./GeneralSection";
import { SettingsModal } from "./SettingsModal";

function renderSettings(role: "user" | "admin"): string {
  mocks.queryState.data = {
    user: { id: "usr_1", name: "U", locale: "zh", role, preview: false },
  };
  return renderToStaticMarkup(<SettingsModal open onClose={() => {}} />);
}

beforeEach(() => {
  mocks.queryState.data = undefined;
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
    // There is no scope switch anywhere: the label would imply a choice that
    // no longer exists.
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
    // The language selector lists every supported locale.
    expect(html).toContain("English");
    expect(html).toContain("中文");
    expect(html).toContain("日本語");
  });

  // T-E01-F03-003 moved here from the account dock (2026-09-26): the three-way
  // system/dark/light control lives in Settings → 通用 as the single home.
  it("offers a three-way system/dark/light theme control with the active mode checked", () => {
    render(<GeneralSection />);

    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);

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
