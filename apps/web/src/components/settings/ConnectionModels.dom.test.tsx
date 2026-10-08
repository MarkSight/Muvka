import { api } from "@/lib/api";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { ConnectionModels } from "./ConnectionModels";
import { PersonalConnectionModels } from "./PersonalConnectionModels";
import { type ConnectionsResponse, buildConnectionCards } from "./apiConnectionsModel";

const state = vi.hoisted(() => ({ locale: "zh" as Locale }));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: state.locale, t: DICTIONARIES[state.locale] }),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount(
  kind: "text" | "image" | "video" | "tts",
  locale: Locale = "zh",
  visionByModel?: Record<string, boolean | undefined>,
  models: { modelName: string; name: string; source: string; status?: string }[] = [
    { modelName: "model-a", name: "Model A", source: "remote" },
    { modelName: "model-b", name: "Model B", source: "remote" },
  ],
) {
  state.locale = locale;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.includes("/models?")) {
      return { models };
    }
    if (path === "/api/me/model-defaults") {
      return {
        defaults: { [kind]: { providerId: "studio", modelName: "model-a", scope: "user" } },
      };
    }
    return { models: [] };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ConnectionModels
        providerId="studio"
        supportedKinds={[kind]}
        kind={kind}
        visionByModel={visionByModel}
      />
    </QueryClientProvider>,
  );
}

describe("模型列表的默认选择与本地化", () => {
  it.each(["text", "image", "video", "tts"] as const)(
    "%s 模型独立显示，选择默认保持类别和用户范围",
    async (kind) => {
      mount(kind);
      await screen.findByText("Model B");
      expect(screen.getByRole("button", { name: "默认" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "设为默认" }));
      await waitFor(() =>
        expect(api).toHaveBeenCalledWith("/api/me/model-defaults", {
          method: "PUT",
          json: { kind, scope: "user", providerId: "studio", modelName: "model-b" },
        }),
      );
    },
  );

  it.each([
    ["zh", "设为默认"],
    ["en", "Set default"],
    ["ja", "デフォルトに設定"],
  ] as const)("%s 的默认操作显示本地化文本", async (locale, label) => {
    mount("text", locale);
    expect(await screen.findByRole("button", { name: label })).toBeEnabled();
  });
});

describe("文本模型视觉能力标注（F-071）", () => {
  it("supportsVision=true 显示「视觉」；未声明显示「视觉：未核实」；显式 false 不标", async () => {
    mount("text", "zh", { "model-a": true, "model-b": undefined });
    await screen.findByText("Model B");
    const rowA = screen.getByText("Model A").closest("li") as HTMLElement;
    const rowB = screen.getByText("Model B").closest("li") as HTMLElement;
    expect(within(rowA).getByText("视觉")).toBeInTheDocument();
    expect(within(rowA).queryByText(/未核实/)).not.toBeInTheDocument();
    expect(within(rowB).getByText(/未核实/)).toBeInTheDocument();
    expect(within(rowB).queryByText("视觉")).not.toBeInTheDocument();
  });

  it("显式 supportsVision=false 的模型不显示任何视觉标注", async () => {
    mount("text", "zh", { "model-a": false, "model-b": false });
    await screen.findByText("Model B");
    expect(screen.queryByText(/视觉/)).not.toBeInTheDocument();
  });

  it("非文本类别不显示视觉标注", async () => {
    mount("image", "zh", {});
    await screen.findByText("Model B");
    expect(screen.queryByText(/视觉/)).not.toBeInTheDocument();
  });

  it("三语文案都有", async () => {
    for (const [locale, vision] of [
      ["en", "Vision"],
      ["ja", "ビジョン"],
    ] as const) {
      mount("text", locale, { "model-a": true, "model-b": true });
      await screen.findAllByText(vision);
      cleanup();
    }
  });

  it("个人连接的文本模型行：声明 supportsVision 的显示「视觉」，手写模型显示未核实", () => {
    state.locale = "zh";
    vi.mocked(api).mockResolvedValue({ defaults: {} });
    const data = {
      providers: [
        {
          id: "personal_x",
          name: "X",
          description: "",
          transport: "openai_compatible",
          models: [
            { kind: "text", modelName: "vl-model", name: "VL", supportsVision: true },
            { kind: "text", modelName: "plain-model", name: "Plain" },
          ],
        },
      ],
      definitions: [
        {
          id: "personal_x",
          name: "X",
          description: "",
          transport: "openai_compatible",
          origin: "personal",
          capabilities: ["text"],
          offeredKindList: ["text"],
          modelsByKind: { text: ["vl-model", "plain-model"] },
          revision: 1,
          requestId: "r",
        },
      ],
      configs: [],
    } as unknown as ConnectionsResponse;
    const card = buildConnectionCards(data, "text")[0]!;
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        {/* 连接测试是卡片级的动作（进行态与拦截都由连接卡传入），
            所以直接挂面板时要显式给一份静止、未拦截的状态与一个空的动作。 */}
        <PersonalConnectionModels
          card={card}
          kind="text"
          testing={false}
          testBlocked={false}
          onTest={() => {}}
        />
      </QueryClientProvider>,
    );
    const vl = screen.getByText("vl-model").closest("li") as HTMLElement;
    const plain = screen.getByText("plain-model").closest("li") as HTMLElement;
    expect(within(vl).getByText("视觉")).toBeInTheDocument();
    expect(within(plain).getByText(/未核实/)).toBeInTheDocument();
  });
});

describe("不可达模型标注（F-006）", () => {
  const withDown = [
    { modelName: "model-down", name: "Model Down", source: "remote", status: "unreachable" },
    { modelName: "model-a", name: "Model A", source: "remote" },
    { modelName: "model-b", name: "Model B", source: "remote", status: "ready" },
  ];

  it("不可用模型显示「不可用」、排在末尾，且不能设为默认", async () => {
    mount("text", "zh", {}, withDown);
    await screen.findByText("Model Down");
    const names = screen
      .getAllByRole("listitem")
      .map((row) => row.textContent ?? "")
      .map((text) => (["Model A", "Model B", "Model Down"] as const).find((n) => text.includes(n)));
    expect(names).toEqual(["Model A", "Model B", "Model Down"]);

    const downRow = screen.getByText("Model Down").closest("li") as HTMLElement;
    expect(within(downRow).getByText("不可用")).toBeInTheDocument();
    expect(within(downRow).getByRole("button", { name: "设为默认" })).toBeDisabled();

    // Model A 是 mount 里的当前默认；用 Model B 验证可用模型仍可设为默认。
    const okRow = screen.getByText("Model B").closest("li") as HTMLElement;
    expect(within(okRow).queryByText("不可用")).not.toBeInTheDocument();
    expect(within(okRow).getByRole("button", { name: "设为默认" })).toBeEnabled();
  });

  it("三语都有「不可用」文案", async () => {
    for (const [locale, text] of [
      ["en", "Unavailable"],
      ["ja", "利用不可"],
    ] as const) {
      mount("text", locale, {}, withDown);
      await screen.findByText(text);
      cleanup();
    }
  });
});
