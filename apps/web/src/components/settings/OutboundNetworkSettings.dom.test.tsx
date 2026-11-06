/**
 * D-911 设置 → 通用「网络代理」块：三模式三语标签、系统模式的服务端设备说明与不支持警告、自定义模式只显示
 * 已存密码占位而从不渲染密码、明文 HTTP 代理带凭证的警示、409 冲突提示与重载、测试结果的线路 chip 与文案。
 * 服务端接口用全局 fetch 桩替代（真实路由由 `api/settings/network` 的用例覆盖）。
 */
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  locale: "en" as "en" | "zh" | "ja",
  notify: vi.fn(),
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});
vi.mock("@/lib/feedback/useFeedback", () => ({
  useFeedback: () => ({ notify: harness.notify, dismiss: vi.fn() }),
}));

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { OutboundNetworkSettings } from "./OutboundNetworkSettings";

const BUILTIN = ["localhost", "*.localhost", "<private-and-loopback-addresses>", "<local>"];

const directView = {
  mode: "direct",
  custom: null,
  bypass: [] as string[],
  remoteMedia: "proxy",
  revision: 3,
};
const customView = {
  mode: "custom",
  custom: {
    scheme: "http",
    host: "proxy.local",
    port: 8080,
    username: "alice",
    passwordSet: true,
    password: "•••",
  },
  bypass: ["*.corp.example"],
  remoteMedia: "proxy",
  revision: 7,
};
const emptySystem = {
  source: "none",
  http: null,
  https: null,
  bypass: [],
  unsupported: [],
};

interface Call {
  url: string;
  method: string;
  body: unknown;
}
let calls: Call[] = [];
let getReply: unknown;
let putReply: { status: number; body: unknown };
let testReply: { status: number; body: unknown };

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  harness.locale = "en";
  calls = [];
  getReply = { settings: directView, system: emptySystem, builtinDirect: BUILTIN };
  putReply = { status: 200, body: { settings: { ...directView, revision: 4 } } };
  testReply = { status: 200, body: { effective: { kind: "direct" }, results: [] } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/settings/network/test") return respond(testReply.status, testReply.body);
      if (method === "PUT") return respond(putReply.status, putReply.body);
      return respond(200, getReply);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OutboundNetworkSettings />
    </QueryClientProvider>,
  );
}

const t = () => DICTIONARIES[harness.locale];

describe("OutboundNetworkSettings (D-911)", () => {
  it.each(["en", "zh", "ja"] as const)("renders the three modes with %s labels", async (locale) => {
    harness.locale = locale;
    mount();
    const group = await screen.findByRole("radiogroup");
    const labels = within(group)
      .getAllByRole("radio")
      .map((radio) => radio.textContent);
    expect(labels).toEqual([
      t().networkProxyModeDirect,
      t().networkProxyModeSystem,
      t().networkProxyModeCustom,
    ]);
    expect(screen.getByRole("heading", { name: t().networkProxySection })).toBeInTheDocument();
    expect(within(group).getByRole("radio", { name: t().networkProxyModeDirect })).toBeChecked();
  });

  it("system mode shows the server-device note and the unsupported warning", async () => {
    getReply = {
      settings: { ...directView, mode: "system" },
      system: {
        source: "os",
        http: { host: "10.0.0.2", port: 3128, hasAuth: false },
        https: null,
        bypass: [],
        unsupported: ["socks"],
      },
      builtinDirect: BUILTIN,
    };
    mount();
    expect(await screen.findByText(t().networkProxyServerDeviceNote)).toBeInTheDocument();
    expect(screen.getByText(t().networkProxySystemUnsupported)).toBeInTheDocument();
    expect(screen.getByText(/10\.0\.0\.2:3128/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(t().networkProxySourceOs))).toBeInTheDocument();
  });

  it("system mode shows a readable error when the device settings cannot be read", async () => {
    getReply = {
      settings: { ...directView, mode: "system" },
      system: { readError: "system_proxy_unreadable" },
      builtinDirect: BUILTIN,
    };
    mount();
    expect(await screen.findByText(t().networkProxySystemUnreadable)).toBeInTheDocument();
  });

  it("custom mode shows a saved-password placeholder and never renders the password", async () => {
    getReply = { settings: customView, system: emptySystem, builtinDirect: BUILTIN };
    const { container } = mount();
    const password = await screen.findByLabelText(t().networkProxyPassword);
    expect(password).toHaveValue("");
    expect(password).toHaveAttribute("placeholder", t().networkProxyPasswordSaved);
    expect(password).toHaveAttribute("autocomplete", "off");
    expect(container.innerHTML).not.toContain("•••");
    for (const input of container.querySelectorAll("input")) {
      expect((input as HTMLInputElement).value).not.toBe("•••");
    }
    expect(screen.getByDisplayValue("proxy.local")).toBeInTheDocument();
  });

  it("plain HTTP proxy with credentials shows the plaintext warning; HTTPS does not", async () => {
    getReply = { settings: customView, system: emptySystem, builtinDirect: BUILTIN };
    mount();
    expect(await screen.findByText(t().networkProxyPlaintextWarning)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(t().networkProxyScheme), { target: { value: "https" } });
    expect(screen.queryByText(t().networkProxyPlaintextWarning)).toBeNull();
  });

  it("keeps filled custom fields when switching modes back and forth", async () => {
    mount();
    await screen.findByRole("radiogroup");
    fireEvent.click(screen.getByRole("radio", { name: t().networkProxyModeCustom }));
    fireEvent.change(screen.getByLabelText(t().networkProxyHost), {
      target: { value: "p.example" },
    });
    fireEvent.click(screen.getByRole("radio", { name: t().networkProxyModeDirect }));
    expect(screen.queryByLabelText(t().networkProxyHost)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: t().networkProxyModeCustom }));
    expect(screen.getByLabelText(t().networkProxyHost)).toHaveValue("p.example");
  });

  it("blocks saving and shows field errors for an invalid host, port and bypass line", async () => {
    mount();
    await screen.findByRole("radiogroup");
    fireEvent.click(screen.getByRole("radio", { name: t().networkProxyModeCustom }));
    fireEvent.change(screen.getByLabelText(t().networkProxyHost), {
      target: { value: "http://bad" },
    });
    fireEvent.change(screen.getByLabelText(t().networkProxyPort), { target: { value: "70000" } });
    fireEvent.change(screen.getByLabelText(t().networkProxyBypass), {
      target: { value: "ok.example\n!!bad!!" },
    });
    expect(screen.getByText(t().networkProxyInvalidHost)).toBeInTheDocument();
    expect(screen.getByText(t().networkProxyInvalidPort)).toBeInTheDocument();
    expect(
      screen.getByText(t().networkProxyInvalidBypass.replace("{line}", "2")),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t().networkProxySave })).toBeDisabled();
  });

  it("saves with the loaded revision, never sends the saved password back, and clears the input", async () => {
    getReply = { settings: customView, system: emptySystem, builtinDirect: BUILTIN };
    putReply = { status: 200, body: { settings: { ...customView, revision: 8 } } };
    mount();
    await screen.findByLabelText(t().networkProxyPassword);
    fireEvent.click(screen.getByRole("button", { name: t().networkProxySave }));
    await waitFor(() => expect(harness.notify).toHaveBeenCalled());
    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toMatchObject({
      expectedRevision: 7,
      mode: "custom",
      custom: { scheme: "http", host: "proxy.local", port: 8080, username: "alice" },
      bypass: ["*.corp.example"],
      remoteMedia: "proxy",
    });
    expect(JSON.stringify(put?.body)).not.toContain("password");
    expect(harness.notify).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "success", message: t().networkProxySaved }),
    );
  });

  it("a 409 shows the conflict message with reload, which refetches the latest settings", async () => {
    putReply = {
      status: 409,
      body: { error: "version_conflict", currentRevision: 5 },
    };
    mount();
    await screen.findByRole("radiogroup");
    fireEvent.click(screen.getByRole("button", { name: t().networkProxySave }));
    expect(await screen.findByText(t().networkProxyConflict)).toBeInTheDocument();

    getReply = {
      settings: { ...directView, revision: 5, bypass: ["fresh.example"] },
      system: emptySystem,
      builtinDirect: BUILTIN,
    };
    fireEvent.click(screen.getByRole("button", { name: t().networkProxyReload }));
    await waitFor(() => expect(screen.queryByText(t().networkProxyConflict)).toBeNull());
    expect(await screen.findByDisplayValue("fresh.example")).toBeInTheDocument();
  });

  it("test results render route chips and outcome text", async () => {
    testReply = {
      status: 200,
      body: {
        effective: { kind: "proxy" },
        results: [
          { target: "https://api.a.example", route: "proxy", outcome: "ok", elapsedMs: 40 },
          {
            target: "https://api.b.example",
            route: "direct",
            outcome: "policy_rejected",
            elapsedMs: 1,
          },
          {
            target: "https://api.c.example",
            route: "proxy",
            outcome: "proxy_auth_failed",
            elapsedMs: 9,
          },
        ],
      },
    };
    mount();
    await screen.findByRole("radiogroup");
    fireEvent.click(screen.getByRole("button", { name: t().networkProxyTest }));
    const rows = await screen.findAllByText(/^https:\/\/api\./);
    expect(rows).toHaveLength(3);
    const rowOf = (target: string) =>
      screen.getByText(target).closest("[data-network-result]") as HTMLElement;
    expect(
      within(rowOf("https://api.a.example")).getByText(t().networkProxyRouteProxy),
    ).toBeInTheDocument();
    expect(
      within(rowOf("https://api.a.example")).getByText(t().networkProxyOutcome_ok),
    ).toBeInTheDocument();
    expect(
      within(rowOf("https://api.b.example")).getByText(t().networkProxyRouteDirect),
    ).toBeInTheDocument();
    expect(
      within(rowOf("https://api.b.example")).getByText(t().networkProxyOutcome_policy_rejected),
    ).toBeInTheDocument();
    expect(
      within(rowOf("https://api.c.example")).getByText(t().diagnosticCode_proxy_auth_failed),
    ).toBeInTheDocument();
    const test = calls.find((call) => call.url === "/api/settings/network/test");
    expect(test?.body).toMatchObject({ draft: { mode: "direct" }, targets: [] });
  });

  it("an empty test result list asks for an extra test address", async () => {
    mount();
    await screen.findByRole("radiogroup");
    fireEvent.click(screen.getByRole("button", { name: t().networkProxyTest }));
    expect(await screen.findByText(t().networkProxyNoTargets)).toBeInTheDocument();
  });

  it("a failed load shows an inline error with a retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => respond(500, { error: "boom" })),
    );
    mount();
    expect(await screen.findByText(t().networkProxyLoadFailed)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t().networkProxyReload })).toBeInTheDocument();
  });
});
