import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProductionVideoModelControl } from "./ProductionVideoModelControl";

vi.mock("@/lib/api", () => ({
  api: async (path: string) =>
    path.startsWith("/api/me/catalog")
      ? {
          models: [
            {
              providerId: "comfyui",
              providerName: "ComfyUI",
              kind: "video",
              name: "H3",
              modelName: "comfyui-video",
            },
          ],
        }
      : path === "/api/comfy-files"
        ? {
            files: [
              { id: "one", kind: "video", name: "H3 image" },
              { id: "duplicate", kind: "video", name: "H3 image" },
              { id: "text", kind: "video", name: "H3 text" },
            ],
          }
        : { providers: [] },
}));

function Harness({
  initialValue = "comfyui::comfyui-video:one",
}: { initialValue?: string | null }) {
  const [manual, setManual] = useState(false);
  const [value, setValue] = useState<string | null>(initialValue);
  return (
    <>
      <ProductionVideoModelControl
        value={value}
        manual={manual}
        onChange={setValue}
        onManualChange={setManual}
      />
      <output data-testid="submitted-model">{manual ? value : "auto"}</output>
    </>
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("制作页视频高级选项", () => {
  it("没有缓存时开启手动模式，可见首选工作流就是提交引用", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <Harness initialValue={null} />
      </QueryClientProvider>,
    );
    container.querySelector("details")!.open = true;
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() =>
      expect(screen.getByTestId("submitted-model").textContent).toBe("comfyui::comfyui-video:one"),
    );
    client.clear();
  });
  it.each(["en", "zh", "ja"] as const)("%s 默认自动且工作流折叠，缓存草稿不会生效", (locale) => {
    window.localStorage.setItem("mal_locale", locale);
    const { container } = render(
      <I18nProvider>
        <Harness />
      </I18nProvider>,
    );
    const t = DICTIONARIES[locale];
    expect(screen.getByText(t.productionVideoAuto)).toBeTruthy();
    expect(screen.getByText(t.productionVideoAdvanced)).toBeTruthy();
    expect(container.querySelector("details")?.open).toBe(false);
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(screen.getByTestId("submitted-model").textContent).toBe("auto");
  });

  it("展开并手动选择工作流时去重，可恢复自动生成", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    container.querySelector("details")!.open = true;
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() =>
      expect(screen.getAllByRole("option", { name: "H3 image" })).toHaveLength(1),
    );
    const modelSelect = (await screen.findByRole("option", { name: "H3 text" })).closest("select")!;
    fireEvent.change(modelSelect, { target: { value: "comfyui-video:text" } });
    await waitFor(() =>
      expect(screen.getByTestId("submitted-model").textContent).toBe("comfyui::comfyui-video:text"),
    );
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expect(screen.getByTestId("submitted-model").textContent).toBe("auto");
    client.clear();
  });
});
