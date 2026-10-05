import { api } from "@/lib/api";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { ConnectionModels } from "./ConnectionModels";

const state = vi.hoisted(() => ({ locale: "zh" as Locale }));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: state.locale, t: DICTIONARIES[state.locale] }),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount(kind: "text" | "image" | "video" | "tts", locale: Locale = "zh") {
  state.locale = locale;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.includes("/models?")) {
      return {
        models: [
          { modelName: "model-a", name: "Model A", source: "remote" },
          { modelName: "model-b", name: "Model B", source: "remote" },
        ],
      };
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
      <ConnectionModels providerId="studio" supportedKinds={[kind]} kind={kind} />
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
