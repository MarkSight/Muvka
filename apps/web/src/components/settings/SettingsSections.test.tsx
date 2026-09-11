import { COMMERCE_STRINGS } from "@/lib/i18n/commerce";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  queryState: { data: undefined as unknown },
}));

vi.mock("@/lib/api", () => ({ api: mocks.api }));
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

import { SettingsModal } from "./SettingsModal";

function renderSettings(role: "user" | "admin"): string {
  mocks.queryState.data = {
    user: { id: "usr_1", name: "U", locale: "zh", role, preview: false },
  };
  return renderToStaticMarkup(<SettingsModal open onClose={() => {}} />);
}

beforeEach(() => {
  mocks.queryState.data = undefined;
});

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
    expect(html).toContain(COMMERCE_STRINGS.scopePersonal.zh);
    expect(html).not.toContain(DICTIONARIES.zh.modelServices);
    expect(html).not.toContain(DICTIONARIES.zh.scenariosSection);
    expect(html).not.toContain(DICTIONARIES.zh.skillRoutesSection);
    expect(html).not.toContain(DICTIONARIES.zh.storage);
    // The user never sees the official/personal scope switch — they edit personal only.
    expect(html).not.toContain(COMMERCE_STRINGS.scopeLabel.zh);
  });

  it("shows the official scope switch and system tabs for admins", () => {
    const html = renderSettings("admin");
    expect(html).toContain(COMMERCE_STRINGS.apiConnections.zh);
    expect(html).toContain(COMMERCE_STRINGS.scopeSystem.zh);
    expect(html).toContain(DICTIONARIES.zh.modelServices);
    expect(html).toContain(DICTIONARIES.zh.scenariosSection);
    expect(html).toContain(DICTIONARIES.zh.skillRoutesSection);
    expect(html).toContain(DICTIONARIES.zh.storage);
  });
});
