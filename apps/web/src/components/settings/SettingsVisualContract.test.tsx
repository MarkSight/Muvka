import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 设置弹窗与连接列表的 className 契约（T-E04-F01-010，`docs/design-rules/DESIGN.md`
 * §2.4 / §2.7 / §5.6）。
 *
 * 只钉两条带具体数值的迁移规则，断言对象是真实渲染出的 DOM，不是源码快照：
 *   1. §2.4 / D-006：测试连接的结论段与行级状态 chip 用登记语义色（`status-success-*` /
 *      `status-danger-*`），不得出现 Tailwind 原色；探测进行中要有可辨认的进行中反馈。
 *   2. §5.6：设置工作台使用 1040px 宽度上限，为导航、凭证与模型列表保留空间。
 *
 * 这两条都是 className 契约，而 className 正是本次迁移允许改的部分（只改 className / CSS /
 * token），钉住它们不会削弱行为断言——行为断言在 `ClassifiedConnections.dom.test.tsx` 与
 * `ApiConnections.integration.test.tsx`，照旧运行。
 * token 单一来源：`apps/web/src/app/tokens.css`。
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
  // 在工厂内部 import：`vi.mock` 调用会提升到模块体之上，此处顶层 import 绑定还没初始化。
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
      // 够真实的 mutator：`mutate()` 先跑 `mutationFn`，再派发组件自己的 `onSuccess`/`onError`，
      // 并把结果写进 React state，让返回的 `data` / `isPending` 真的触发重渲染。
      // 没有这次重渲染，靠 `test.data` 渲染的「测试连接」结论段永远不会出现，断言就会打在一张
      // 从未被真正测到的卡片上。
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
  // 在工厂内部 import：`vi.mock` 调用会提升到模块体之上，此处顶层 `import` 绑定还没初始化。
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({
      locale: "zh",
      setLocale: vi.fn(),
      // 组件文案取真正的 zh 字典（导航与标签断言的就是线上文案），只给本次迁移改名的几个串
      // 补上合成 key。Proxy 让字典按 key 读取，缺条目时暴露为 `t:<key>` 而不是 `undefined`。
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
 * 规范 §2.7 禁用于状态语义的 Tailwind 原色类。`zinc`/`neutral` 是 Tier-2 别名、仍然合法，
 * 所以只扫彩色色系。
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
    // `inputs` 必须非空：「测试连接」按钮在凭据表单的 `trailing` 槽里，只有声明了凭据输入的
    // 连接才渲染它（见 `ClassifiedConnections.tsx` 的 `ConnectionCredentialsForm`）。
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
  // jsdom 没有实现 `HTMLDialogElement.showModal`/`close`，而 `useModalDialog` 挂载时会调
  // `showModal()`。这里补两个方法（而不是 mock 掉 hook），真正的 dialog 元素才留在 DOM 里，
  // 宽度契约才能断言在组件自己的标记上。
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

/** 展开第一张卡的管理面板，让结论段与探测按钮渲染出来。 */
function openManagePanel(container: HTMLElement): HTMLElement {
  const manage = within(container).getByRole("button", { name: "管理" });
  fireEvent.click(manage);
  return container;
}

/**
 * 按文案找「测试连接」的结论段，而不是按 test id——本次迁移只允许改 className，
 * 不给源码加属性。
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
    // 中性兜底是 Tier-2 表面别名，守卫也判它合法。
    const chips = container.querySelectorAll(".chip");
    expect(chips.length).toBeGreaterThan(0);
  });

  it("shows a running affordance on the probe button while 测试连接 is in flight", async () => {
    mocks.queryState.data = response(true);
    // 永不 resolve：整个用例期间探测都停在飞行中，正是要断言的那个状态。
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接" }));
    // 进行中不能只靠颜色表达：图标在动，标签也切成「正在测试…」。
    await waitFor(() => {
      expect(container.querySelector(".animate-pulse")).not.toBeNull();
    });
    expect(within(container).getByRole("button", { name: "正在测试…" })).toBeTruthy();
    expect(paletteHits(container)).toEqual([]);
  });
});

describe("settings dialog width contract (§5.6)", () => {
  it("设置工作台使用 min(1040px, 100vw - 32px) 并保留移动端纵向布局", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    const dialog = container.querySelector("dialog");
    expect(dialog).not.toBeNull();
    const cls = dialog?.className ?? "";
    expect(cls).toContain("min(1040px,100vw-32px)");
    expect(cls).toContain("max-md:flex-col");
    // 迁移前固定 860px 的外框必须已经消失。
    expect(cls).not.toContain("860px");
  });

  it("高度随内容收缩（max-h 上限）且内容列预留滚动条槽位避免切页签时宽度跳动", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    const cls = container.querySelector("dialog")?.className ?? "";
    // 固定 h-[85dvh] 会让内容少的页签也撑满；改为只设上限。
    expect(cls).not.toMatch(/(^|\s)h-\[85dvh\]/);
    expect(cls).toContain("max-h-[85dvh]");
    expect(cls).toContain("max-md:max-h-[92dvh]");
    const column = container.querySelector(".overflow-y-auto");
    expect(column?.className ?? "").toContain("[scrollbar-gutter:stable]");
  });

  it("keeps the settings shell scrollable so a 12-section panel is not clipped", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    // §5.6「主体可滚动」：滚动容器是分区列。
    expect(container.querySelector(".overflow-y-auto")).not.toBeNull();
    // 宽度收窄后所有管理分区仍要可达——不能悄悄丢导航项。没有 projectId 时管理导航共 8 项：
    // general、connections、account、commerce、services、scenarios、skillRoutes、storage 各一项。
    const nav = container.querySelector("nav");
    expect(nav).not.toBeNull();
    const labels = Array.from(nav?.querySelectorAll("button") ?? []).map(
      (b) => b.textContent ?? "",
    );
    expect(labels).toHaveLength(8);
    // 分区列表仍然点名每个管理界面（「设置」标题本身是兄弟 `<span>`，不是 nav 按钮）。
    for (const label of ["通用", "API 连接", "模型服务", "场景", "技能路由", "存储"]) {
      expect(labels.some((l) => l.includes(label))).toBe(true);
    }
  });
});
