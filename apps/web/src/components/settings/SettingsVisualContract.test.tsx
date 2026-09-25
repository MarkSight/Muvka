import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * T-E04-F01-010 — the two numerically-specified rules this migration must
 * satisfy, asserted against REAL rendered DOM (not a snapshot of source):
 *
 *  1. §2.4 / D-006 — a connection's 测试连接 verdict and its row-level state
 *     chips are painted with the registered status tokens
 *     (`status-success-*` / `status-danger-*`), never a raw Tailwind palette
 *     color. The probe also shows a running affordance while in flight.
 *  2. §5.6 — the settings dialog is a "complex form/selector", so its width
 *     contract is exactly `min(640px, 100vw - 32px)`.
 *
 * Both are className contracts, which is precisely what this migration is
 * allowed to change (charter: "只改 className / CSS / token"), so pinning them
 * here does not weaken any behaviour assertion — the behaviour assertions live
 * in ClassifiedConnections.dom.test.tsx and ApiConnections.integration.test.tsx
 * and keep running unchanged.
 */

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  requestJson: vi.fn(),
  invalidateQueries: vi.fn(),
  queryState: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  mutationState: {
    isPending: false,
    isError: false,
    error: undefined as unknown,
    data: undefined as unknown,
  },
  userData: undefined as unknown,
}));

vi.mock("@/lib/api", () => ({ api: mocks.api, requestJson: mocks.requestJson }));

vi.mock("@tanstack/react-query", async () => {
  // Imported inside the factory: `vi.mock` calls are hoisted above the module
  // body, so top-level import bindings are not yet initialized here.
  const React = await import("react");
  return {
    useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
    useIsFetching: () => 0,
    useQuery: (options: { queryKey?: unknown[]; queryFn?: () => unknown }) => {
      if (options.queryKey?.[0] === "me") {
        return { data: mocks.userData, isLoading: false, isError: false };
      }
      return {
        data: mocks.queryState.data,
        isLoading: mocks.queryState.isLoading,
        isError: mocks.queryState.isError,
        refetch: mocks.queryState.refetch,
      };
    },
    useMutation: (options: {
      mutationFn?: (input: never) => unknown;
      onSuccess?: (result: unknown, input: unknown) => void;
      onError?: (error: unknown, input: unknown) => void;
    }) => {
      // A faithful-enough mutator: mutate() runs mutationFn then dispatches the
      // component's own onSuccess/onError, AND pushes the result into React
      // state so the returned `data` / `isPending` really drive a re-render.
      // Without the re-render the 测试连接 verdict paragraph — which renders
      // from `test.data` — could never appear, and the test would be asserting
      // against a permanently-untested card.
      const [state, setState] = React.useState<{
        isPending: boolean;
        isError: boolean;
        error: unknown;
        data: unknown;
      }>({ isPending: false, isError: false, error: undefined, data: undefined });

      return {
        isPending: state.isPending,
        isError: state.isError,
        error: state.error,
        data: state.data,
        mutate: (input: never) => {
          setState((prev) => ({ ...prev, isPending: true, isError: false, error: undefined }));
          void Promise.resolve()
            .then(() => options.mutationFn?.(input))
            .then(
              (result) => {
                setState({ isPending: false, isError: false, error: undefined, data: result });
                options.onSuccess?.(result, input);
              },
              (error) => {
                setState({ isPending: false, isError: true, error, data: undefined });
                options.onError?.(error, input);
              },
            )
            .catch(() => undefined);
        },
      };
    },
  };
});

vi.mock("@/lib/i18n/provider", async () => {
  // Imported inside the factory: `vi.mock` calls are hoisted above the module
  // body, so a top-level `import` binding is not yet initialized here.
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({
      locale: "zh",
      setLocale: vi.fn(),
      // The REAL zh dictionary for component copy (so nav/labels assert against
      // shipped text), with synthetic keys appended for the handful of strings
      // this migration renamed. A Proxy keeps the dictionary readable by key so
      // a missing entry surfaces as `t:<key>` rather than `undefined`.
      t: new Proxy(
        {
          ...DICTIONARIES.zh,
          settings: "设置",
          connectionsTest: "测试连接",
          connectionsTestRunning: "正在测试…",
          connectionsTestOk: "连接可用",
          connectionsNotConnected: "未连接",
          connectionsTestUnknown: "未知",
          connectionsManage: "管理",
          connectionsStatusConfigured: "已配置",
          connectionsStatusNotConfigured: "未配置",
          enabled: "已启用",
          notEnabledLabel: "未启用",
          connectionsUntested: "未测试",
          connectionsSave: "保存连接",
        } as Record<string, string>,
        {
          get: (target: Record<string, string>, key: string) => target[key] ?? `t:${key}`,
        },
      ),
    }),
  };
});

vi.mock("@/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: vi.fn(async () => true), dialog: null }),
}));

vi.mock("./ConnectionModels", () => ({
  ConnectionModels: ({ providerId }: { providerId: string }) => (
    <div data-testid={`connection-models-${providerId}`} />
  ),
}));

import { ClassifiedConnections } from "./ClassifiedConnections";
import { SettingsModal } from "./SettingsModal";

/**
 * The raw colors the spec bans for status meaning (§2.7). `zinc`/`neutral`
 * neutrals are Tier-2 aliases and stay legal, so only the chromatic families
 * are scanned.
 */
const BANNED_STATUS_PALETTE =
  /\b(?:bg|text|border|ring|fill|stroke|from|via|to)-(?:emerald|green|red|rose|amber|yellow|orange|lime|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink)-(?:\d{2,3})\b/g;

function paletteHits(root: HTMLElement): string[] {
  const hits: string[] = [];
  for (const el of root.querySelectorAll<HTMLElement>("*")) {
    const cls = el.getAttribute("class") ?? "";
    for (const m of cls.matchAll(BANNED_STATUS_PALETTE)) hits.push(`${el.tagName}.${m[0]}`);
  }
  return hits;
}

function response(lastTestOk: boolean | null, overrides: Record<string, unknown> = {}) {
  return {
    // `inputs` must be non-empty: the 测试连接 button lives in the credentials
    // form's `trailing` slot, which only renders for a connection that declares
    // credential inputs (ClassifiedConnections.tsx, ConnectionCredentialsForm).
    providers: [
      {
        id: "personal_a",
        name: "我的文本服务",
        description: "",
        inputs: [{ key: "apiKey", type: "password", label: "API Key", required: true }],
      },
    ],
    definitions: [
      {
        id: "personal_a",
        name: "我的文本服务",
        description: "",
        transport: "generic_async_job",
        origin: "personal" as const,
        capabilities: ["text"],
        offeredKindList: ["text"],
        modelsByKind: { text: ["m1"] },
        revision: 1,
        requestId: "req-a",
      },
    ],
    configs: [
      {
        providerId: "personal_a",
        enabled: true,
        setKeys: ["apiKey"],
        inputValues: { baseUrl: "https://a.example.test/v1" },
        lastTestOk,
        enabledModels: [],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.api.mockReset();
  mocks.requestJson.mockReset();
  mocks.invalidateQueries.mockReset();
  mocks.api.mockResolvedValue(response(true));
  mocks.requestJson.mockResolvedValue({ ok: true, data: null });
  mocks.queryState.data = response(true);
  mocks.queryState.isLoading = false;
  mocks.queryState.isError = false;
  mocks.mutationState.isPending = false;
  mocks.mutationState.isError = false;
  mocks.mutationState.data = undefined;
  mocks.userData = { user: { id: "usr_1", name: "U", locale: "zh", role: "admin" } };
  // jsdom does not implement HTMLDialogElement.showModal/close; useModalDialog
  // calls showModal() on mount. Stubbing the two methods (rather than mocking
  // the hook) keeps the real dialog element in the DOM so the width contract
  // is asserted against the component's own markup.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.open = true;
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() {
      this.open = false;
    };
  }
});

afterEach(cleanup);

/** Opens the first card's manage panel so the verdict/probe affordances render. */
function openManagePanel(container: HTMLElement): HTMLElement {
  const manage = within(container).getByRole("button", { name: "管理" });
  fireEvent.click(manage);
  return container;
}

/**
 * The 测试连接 verdict paragraph, located by its own text rather than a test
 * id — this migration may not add attributes to the source, only classNames.
 */
function verdictElement(container: HTMLElement, text: string): HTMLElement {
  const el = Array.from(container.querySelectorAll("p")).find((p) =>
    (p.textContent ?? "").startsWith(text),
  );
  if (!el) throw new Error(`verdict paragraph starting with "${text}" not found`);
  return el;
}

describe("connection status uses registered status tokens (§2.4, D-006)", () => {
  it("paints the 已配置 / 已启用 row chips with success tokens, not a raw palette", () => {
    mocks.queryState.data = response(true);
    const { container } = render(<ClassifiedConnections />);

    // 已配置 + 已启用 are both "on" states.
    expect(container.querySelectorAll(".bg-status-success-soft").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".text-status-success-fg").length).toBeGreaterThan(0);
    expect(paletteHits(container)).toEqual([]);
  });

  it("paints a passing 测试连接 verdict with the success token", async () => {
    mocks.queryState.data = response(true);
    mocks.api.mockResolvedValue({
      status: { state: "connected", detail: "" },
    });
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接" }));
    const verdict = await waitFor(() => verdictElement(container, "连接可用"));
    expect(verdict.className).toContain("text-status-success-fg");
    expect(verdict.className).toContain("border-status-success-border");
    expect(verdict.className).toContain("bg-status-success-soft");
    expect(paletteHits(container)).toEqual([]);
  });

  it("paints a failing 测试连接 verdict with the danger token", async () => {
    mocks.queryState.data = response(false);
    mocks.api.mockResolvedValue({
      status: { state: "disconnected", detail: "" },
    });
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接" }));
    const verdict = await waitFor(() => verdictElement(container, "未连接"));
    expect(verdict.className).toContain("text-status-danger-fg");
    expect(verdict.className).toContain("border-status-danger-border");
    expect(verdict.className).toContain("bg-status-danger-soft");
    expect(paletteHits(container)).toEqual([]);
  });

  it("keeps the untested state neutral — queued semantics carry no color (§2.4)", () => {
    mocks.queryState.data = response(null);
    const { container } = render(<ClassifiedConnections />);

    expect(paletteHits(container)).toEqual([]);
    // The neutral fallback is a Tier-2 surface alias, still reported by the
    // guard as legal.
    const chips = container.querySelectorAll(".chip");
    expect(chips.length).toBeGreaterThan(0);
  });

  it("shows a running affordance on the probe button while 测试连接 is in flight", async () => {
    mocks.queryState.data = response(true);
    // Never resolves: the probe stays in flight for the duration of the test,
    // which is exactly the state whose affordance is under assertion.
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接" }));
    // In-flight state must be legible without colour alone: the icon animates
    // and the label switches to 正在测试….
    await waitFor(() => {
      expect(container.querySelector(".animate-pulse")).not.toBeNull();
    });
    expect(within(container).getByRole("button", { name: "正在测试…" })).toBeTruthy();
    expect(paletteHits(container)).toEqual([]);
  });
});

describe("settings dialog width contract (§5.6)", () => {
  it("sizes the settings dialog for a complex form: min(640px, 100vw - 32px)", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    const dialog = container.querySelector("dialog");
    expect(dialog).not.toBeNull();
    const cls = dialog?.className ?? "";
    expect(cls).toContain("min(640px,100vw-32px)");
    // The pre-migration fixed 860px frame must be gone.
    expect(cls).not.toContain("860px");
  });

  it("keeps the settings shell scrollable so a 12-section panel is not clipped", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    // §5.6: "主体可滚动" — the section column is the scroll container.
    expect(container.querySelector(".overflow-y-auto")).not.toBeNull();
    // All admin sections are still reachable at the narrower width — the
    // width change must not silently drop navigation entries. Without a
    // projectId the admin nav is: general, connections, account, commerce,
    // services, scenarios, skillRoutes, storage = 8.
    const nav = container.querySelector("nav");
    expect(nav).not.toBeNull();
    const labels = Array.from(nav?.querySelectorAll("button") ?? []).map(
      (b) => b.textContent ?? "",
    );
    expect(labels).toHaveLength(8);
    // The section list still names every admin surface (the 设置 title itself
    // is a sibling <span>, not a nav button).
    for (const label of ["通用", "API 连接", "模型服务", "场景", "技能路由", "存储"]) {
      expect(labels.some((l) => l.includes(label))).toBe(true);
    }
  });
});
