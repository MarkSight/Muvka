import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * 设置弹窗与连接列表的 className 契约（T-E04-F01-010，`docs/design-rules/DESIGN.md`
 * §2.4 / §2.7 / §5.6）。
 *
 * 只钉两条带具体数值的迁移规则，断言对象是真实渲染出的 DOM，不是源码快照：
 *   1. §2.4 / D-006：连接测试的右下角结果提示与行头状态 chip 用登记语义色（`status-success-*` /
 *      `status-danger-*`），不得出现 Tailwind 原色；测试进行中要有可辨认的进行中反馈。
 *      测试入口只有模型行那一个图标，跑的是整条连接的连通性测试，见
 *      `docs/designs/2026-10-07-模型行整体连接测试.md`。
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
      if (options.queryKey?.[0] === "settings-network") {
        return { data: undefined, isLoading: true, isError: false };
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
      // 模型行链接测试的「进行中」反馈直接读 `isPending`，没有这次重渲染就永远看不到那个态。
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
      // 组件文案取真正的 zh 字典（导航、标签与结论断言的就是线上文案）。Proxy 让字典按 key 读取，
      // 缺条目时暴露为 `t:<key>` 而不是 `undefined`——漏掉一个 key 会立刻在断言里现形。
      // 连接级测试的三个串已随路由下线，这里不再补合成 key（见
      // docs/designs/2026-10-07-移除连接级测试连接.md）。
      t: new Proxy(DICTIONARIES.zh as Record<string, string>, {
        get: (target: Record<string, string>, key: string) => target[key] ?? `t:${key}`,
      }),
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

/**
 * 分类视图的响应夹具。`lastTestOk` 就是行头第三个标签的数据源：夹具按用例传入三档取值。
 */
function response(lastTestOk: boolean | null, overrides: Record<string, unknown> = {}) {
  return {
    // `inputs` 必须非空：凭据表单按声明的输入渲染字段，空数组等于一张没有内容可编辑的卡。
    providers: [
      {
        id: "personal_a",
        name: "我的文本服务",
        description: "",
        transport: "openai_compatible",
        inputs: [{ key: "apiKey", type: "password", label: "API Key", required: true }],
        // 声明模型（`provider.models`）才是模型行的来源；`definitions[].modelsByKind` 只用于
        // 判定「这个类别是不是待添加」。少了这一段，展开面板里就没有任何模型行可测。
        models: [{ kind: "text", modelName: "m1", name: "M1" }],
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

/** 按文案找行头状态 chip：同一行还有「已配置 / 已启用」两个 chip，只能靠文案区分。 */
function chipByText(container: HTMLElement, text: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll<HTMLElement>(".chip")).find(
    (chip) => (chip.textContent ?? "").trim() === text,
  );
}

/** 找右下角的连接测试结果提示：它是卡片里唯一带这个类名的节点。 */
function testToast(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".connection-test-toast");
  if (!el) throw new Error("connection test toast not found");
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

  it("paints a passing connection test toast with the success token", async () => {
    mocks.queryState.data = response(true);
    // 模型行的按钮跑整体连接测试：`POST …/test` 回一条连接状态。
    mocks.api.mockResolvedValue({ status: { state: "connected", detail: "" } });
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接 m1" }));
    const toast = await waitFor(() => testToast(container));
    expect(toast.className).toContain("bg-status-success-soft");
    expect(toast.className).toContain("text-status-success-fg");
    // 行头第三个标签读落库的 `lastTestOk`，同样走登记语义色。
    const chip = chipByText(container, "已连接");
    expect(chip).not.toBeUndefined();
    expect(chip?.className).toContain("bg-status-success-soft");
    expect(chip?.className).toContain("text-status-success-fg");
    expect(paletteHits(container)).toEqual([]);
  });

  it("paints a failing connection test toast with the danger token", async () => {
    // 落库结论为不通过：行头第三个标签走 danger 语义色。
    mocks.queryState.data = response(false);
    mocks.api.mockResolvedValue({
      status: { state: "disconnected", detail: "401 Unauthorized" },
    });
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接 m1" }));
    const toast = await waitFor(() => testToast(container));
    expect(toast.className).toContain("bg-status-danger-soft");
    expect(toast.className).toContain("text-status-danger-fg");
    // 失败原因用服务端原文，不本地化成又一句套话。
    expect(toast.textContent).toContain("401 Unauthorized");
    const chip = chipByText(container, "未连接");
    expect(chip).not.toBeUndefined();
    expect(chip?.className).toContain("bg-status-danger-soft");
    expect(chip?.className).toContain("text-status-danger-fg");
    expect(paletteHits(container)).toEqual([]);
  });

  it("keeps the untested state neutral — queued semantics carry no color (§2.4)", () => {
    mocks.queryState.data = response(null);
    const { container } = render(<ClassifiedConnections />);

    expect(paletteHits(container)).toEqual([]);
    // 中性兜底是 Tier-2 表面别名，守卫也判它合法。
    const chips = container.querySelectorAll(".chip");
    expect(chips.length).toBeGreaterThan(0);
    // 从未跑过整体测试时，行头第三个标签是「未测试」，不带语义色。
    expect(chipByText(container, "未测试")?.className).toContain("bg-chip");
  });

  it("shows a running affordance on the model row while the connection test is in flight", async () => {
    mocks.queryState.data = response(true);
    // 永不 resolve：整个用例期间测试都停在飞行中，正是要断言的那个状态。
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { container } = render(<ClassifiedConnections />);
    openManagePanel(container);

    fireEvent.click(within(container).getByRole("button", { name: "测试连接 m1" }));
    // 进行中不能只靠颜色表达：按钮禁用，且这一行的测试图标在动。
    await waitFor(() => {
      const button = within(container).getByRole("button", { name: "测试连接 m1" });
      expect(button).toBeDisabled();
      expect(button.querySelector(".animate-pulse")).not.toBeNull();
    });
    expect(paletteHits(container)).toEqual([]);
  });
});

describe("settings dialog width contract (§5.6)", () => {
  const styles = readFileSync(new URL("../../app/stageWorkspaces.css", import.meta.url), "utf8");

  it("sizes the dialog for wide and narrow viewports and provides a mobile section picker", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    expect(container.querySelector("dialog.settings-workbench")).not.toBeNull();
    expect(styles).toContain("width: min(1040px, calc(100vw - 32px))");
    expect(styles).toContain("width: calc(100vw - 16px)");
    const picker = container.querySelector("select.settings-mobile-select") as HTMLSelectElement;
    expect(picker.options).toHaveLength(container.querySelectorAll("nav button").length);
    fireEvent.change(picker, { target: { value: "general" } });
    expect(container.querySelector('nav button[aria-current="true"]')?.textContent).toContain(
      "通用",
    );
  });

  it("bounds the dialog and allows the content column to scroll independently", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    expect(container.querySelector(".settings-workbench-content")).not.toBeNull();
    expect(styles).toContain("max-height: 85dvh");
    expect(styles).toContain("max-height: 92dvh");
    expect(styles).toMatch(
      /\.settings-workbench-content\s*\{[^}]*overflow: auto;[^}]*scrollbar-gutter: stable;/,
    );
  });

  it("keeps the settings shell scrollable so a 13-section panel is not clipped", () => {
    const { container } = render(<SettingsModal open onClose={() => {}} />);
    // §5.6「主体可滚动」：滚动容器是分区列。
    expect(container.querySelector(".settings-workbench-content")).not.toBeNull();
    // 宽度收窄后所有管理分区仍要可达——不能悄悄丢导航项。没有 projectId 时管理导航共 9 项：
    // general、automation、connections、account、commerce、services、scenarios、skillRoutes、storage 各一项。
    const nav = container.querySelector("nav");
    expect(nav).not.toBeNull();
    const labels = Array.from(nav?.querySelectorAll("button") ?? []).map(
      (b) => b.textContent ?? "",
    );
    expect(labels).toHaveLength(9);
    // 分区列表仍然点名每个管理界面（「设置」标题本身是兄弟 `<span>`，不是 nav 按钮）。
    for (const label of ["通用", "自动化", "API 连接", "模型服务", "场景", "技能路由", "存储"]) {
      expect(labels.some((l) => l.includes(label))).toBe(true);
    }
  });
});
