/**
 * 设置 →「自动化」页签的 DOM 契约：总开关与五个门都用 `aria-checked` 分段单选渲染；点击即保存，
 * PUT body 只带本次改动的局部补丁（总开关 `{mode}`，单个门 `{gates: {<门>}}`）；保存失败走
 * `useFeedbackStore.notify` 并回滚到服务端策略；服务端 `review` 模式下逐门列表整个不渲染。
 *
 * 请求层用 `@/lib/api` 的 mock 替代真实的 `/api/settings/automation`；接口本身（schema、鉴权、
 * 持久化）由路由与服务端 `automationPolicy` 的用例覆盖。
 */
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  locale: "en" as "en" | "zh" | "ja",
  notify: vi.fn(),
  api: vi.fn(),
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});
vi.mock("@/lib/feedback/feedbackStore", () => ({
  useFeedbackStore: { getState: () => ({ notify: harness.notify }) },
}));
vi.mock("@/lib/api", () => ({ api: harness.api }));

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { AutomationSection } from "./AutomationSection";

const GATE_KEYS = [
  "candidateAdoption",
  "keyframeApproval",
  "continuityAck",
  "productionDecision",
  "deliveryReview",
] as const;

const BASE_POLICY: PolicyFixture = {
  version: "auto-production-v1",
  mode: "auto",
  gates: {
    candidateAdoption: "auto",
    keyframeApproval: "auto",
    continuityAck: "auto",
    productionDecision: "auto",
    deliveryReview: "auto",
  },
  adoption: { acceptProvisional: true, acceptLegacy: true, maxAutoAdoptPerTarget: 1 },
  repair: { maxRepairAttempts: 1, reusePrompt: true },
};

/** 与服务端 `AutomationPolicy` 同形的测试夹具。 */
interface PolicyFixture {
  version: string;
  mode: "auto" | "review";
  gates: Record<(typeof GATE_KEYS)[number], "auto" | "manual">;
  adoption: { acceptProvisional: boolean; acceptLegacy: boolean; maxAutoAdoptPerTarget: number };
  repair: { maxRepairAttempts: number; reusePrompt: boolean };
}

/** 造一份 GET/PUT 响应；`active` 是 mode 的投影，这里按服务端口径同步。 */
function view(policy: PolicyFixture = BASE_POLICY) {
  return { policy, active: policy.mode === "auto" };
}

/** 记录发出的请求；GET 与 PUT 走同一个 `api` 入口。 */
let calls: { method: string; body: unknown }[] = [];
/** 服务端当前策略：PUT 按补丁合并后回写，GET 读它；保证组件看到的是真实合并语义。 */
let serverPolicy: PolicyFixture = BASE_POLICY;
let getFailure: Error | null = null;
let putFailure: Error | null = null;

beforeEach(() => {
  harness.locale = "en";
  harness.notify.mockReset();
  calls = [];
  serverPolicy = BASE_POLICY;
  getFailure = null;
  putFailure = null;
  harness.api.mockImplementation(
    async (_path: string, init?: { method?: string; json?: unknown }) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.json });
      if (method === "PUT") {
        if (putFailure) throw putFailure;
        const patch = (init?.json ?? {}) as {
          mode?: PolicyFixture["mode"];
          gates?: Partial<PolicyFixture["gates"]>;
        };
        serverPolicy = {
          ...serverPolicy,
          ...(patch.mode ? { mode: patch.mode } : {}),
          ...(patch.gates ? { gates: { ...serverPolicy.gates, ...patch.gates } } : {}),
        };
        return view(serverPolicy);
      }
      if (getFailure) throw getFailure;
      return view(serverPolicy);
    },
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <AutomationSection />
    </QueryClientProvider>,
  );
}

const t = () => DICTIONARIES[harness.locale];

/** 等总开关渲染出来（说明 GET 已返回并灌进表单）。 */
async function findModeGroup() {
  return screen.findByRole("radiogroup", { name: t().automationSection });
}

describe("AutomationSection", () => {
  it.each(["en", "zh", "ja"] as const)(
    "renders the master switch, every gate and its hint with %s copy",
    async (locale) => {
      harness.locale = locale;
      mount();
      const master = await findModeGroup();
      const options = within(master).getAllByRole("radio");
      expect(options.map((option) => option.textContent)).toEqual([
        t().automationAuto,
        t().automationReview,
      ]);
      expect(within(master).getByRole("radio", { name: t().automationAuto })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(within(master).getByRole("radio", { name: t().automationReview })).toHaveAttribute(
        "aria-checked",
        "false",
      );
      expect(screen.getByText(t().automationAutoHint)).toBeInTheDocument();

      const rows = document.querySelectorAll("[data-automation-gate]");
      expect(rows).toHaveLength(5);
      for (const gate of GATE_KEYS) {
        const row = document.querySelector(`[data-automation-gate="${gate}"]`) as HTMLElement;
        expect(row).not.toBeNull();
        const suffix = `${gate[0]?.toUpperCase() ?? ""}${gate.slice(1)}`;
        const dict = t() as Record<string, string>;
        const label = dict[`automationGate${suffix}`];
        const hint = dict[`automationGate${suffix}Hint`];
        expect(row.textContent).toContain(label);
        expect(row.textContent).toContain(hint);
        const group = within(row).getByRole("radiogroup", { name: label });
        expect(within(group).getByRole("radio", { name: t().automationAuto })).toHaveAttribute(
          "aria-checked",
          "true",
        );
        expect(within(group).getByRole("radio", { name: t().automationManual })).toHaveAttribute(
          "aria-checked",
          "false",
        );
      }
    },
  );

  it("saves the master switch as a mode-only patch and hides the gates in review mode", async () => {
    mount();
    const master = await findModeGroup();
    fireEvent.click(within(master).getByRole("radio", { name: t().automationReview }));

    await waitFor(() => {
      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        { method: "PUT", body: { mode: "review" } },
      ]);
    });
    await waitFor(() =>
      expect(document.querySelectorAll("[data-automation-gate]")).toHaveLength(0),
    );
  });

  it("saves a single gate as a partial gates patch", async () => {
    mount();
    await findModeGroup();
    const row = document.querySelector('[data-automation-gate="candidateAdoption"]') as HTMLElement;
    fireEvent.click(within(row).getByRole("radio", { name: t().automationManual }));

    await waitFor(() => {
      expect(calls.filter((call) => call.method === "PUT")).toEqual([
        { method: "PUT", body: { gates: { candidateAdoption: "manual" } } },
      ]);
    });
  });

  it("notifies and rolls back to the server policy when saving fails", async () => {
    putFailure = new Error("network_unreachable");
    mount();
    const master = await findModeGroup();
    fireEvent.click(within(master).getByRole("radio", { name: t().automationReview }));

    await waitFor(() => {
      expect(harness.notify).toHaveBeenCalledWith(
        expect.objectContaining({ tone: "error", message: "network_unreachable" }),
      );
    });
    // 保存失败后回到服务端策略（auto），门列表仍在，总开关也回到「自动」。
    await waitFor(() =>
      expect(within(master).getByRole("radio", { name: t().automationAuto })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(document.querySelectorAll("[data-automation-gate]")).toHaveLength(5);
  });

  it("does not render the per-gate switches when the server policy is review", async () => {
    serverPolicy = { ...BASE_POLICY, mode: "review" };
    mount();
    const master = await findModeGroup();
    expect(within(master).getByRole("radio", { name: t().automationReview })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(document.querySelectorAll("[data-automation-gate]")).toHaveLength(0);
  });

  it("shows an inline error with retry when the policy cannot be loaded", async () => {
    getFailure = new Error("network_unreachable");
    mount();
    expect(await screen.findByRole("alert")).toHaveTextContent(t().operationFailed);

    getFailure = null;
    fireEvent.click(screen.getByRole("button", { name: t().retry }));
    expect(await findModeGroup()).toBeInTheDocument();
    expect(document.querySelectorAll("[data-automation-gate]")).toHaveLength(5);
  });
});
