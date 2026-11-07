import { api } from "@/lib/api";
import { subscribeOpenSettings } from "@/lib/client/openSettings";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageRefineDialog } from "./ImageRefineDialog";
import type { RefineOptions } from "./imageRefineModel";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/components/settings/ModelPicker", () => ({
  ModelPicker: () => <div data-testid="model-picker" />,
}));

const OPTIONS_PATH = "/api/projects/p1/media-candidates/c1/refine-options";

const options = (over: Partial<RefineOptions> = {}): RefineOptions => ({
  source: { ready: true, reason: null, width: 640, height: 480 },
  capabilities: {
    modelRef: "p::m",
    referenceLimit: 2,
    modes: {
      inpaint: { available: false, reason: "mask_edit_unverified" },
      mark_edit: { available: true, reason: null },
      view_relight: { available: true, reason: null },
    },
  },
  gridSplit: { available: true },
  ...over,
});

function setup(response: RefineOptions | Promise<RefineOptions>) {
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (String(path).startsWith(OPTIONS_PATH)) return response;
    return { taskId: "t1" };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onClose = vi.fn();
  const onQueued = vi.fn();
  const onOpenSettings = vi.fn();
  const ui = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <ImageRefineDialog
          projectId="p1"
          candidateId="c1"
          imageSrc="/img.png"
          gridDestinations={[{ value: "storyboard:s1", label: "Shot 1" }]}
          onClose={onClose}
          onQueued={onQueued}
          onOpenSettings={onOpenSettings}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...ui, onClose, onQueued, onOpenSettings };
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem("mal_locale", "en");
});
afterEach(cleanup);

describe("ImageRefineDialog", () => {
  it("能力加载中显示骨架，不渲染模式与提交按钮", () => {
    const ui = setup(new Promise(() => {}));
    expect(ui.getByTestId("refine-loading")).toBeTruthy();
    expect(ui.queryByRole("tab")).toBeNull();
  });

  it("只渲染可用模式（局部重绘未验证时没有该标签）", async () => {
    const ui = setup(options());
    const tabs = await ui.findAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Mark-up edit", "Relight", "Grid split"]);
  });

  it("无可用模式时显示空态与去设置入口", async () => {
    const ui = setup(
      options({
        gridSplit: { available: false },
        source: { ready: true, reason: null, width: 640, height: 480 },
        capabilities: {
          modelRef: null,
          referenceLimit: 0,
          modes: {
            inpaint: { available: false, reason: "model_not_configured" },
            mark_edit: { available: false, reason: "model_not_configured" },
            view_relight: { available: false, reason: "model_not_configured" },
          },
        },
      }),
    );
    fireEvent.click(await ui.findByRole("button", { name: "Go to Settings" }));
    expect(ui.onOpenSettings).toHaveBeenCalled();
    expect(ui.getByTestId("refine-empty").textContent).toContain("No model");
  });

  it("无可用模式且未传 onOpenSettings 时点击去设置调用 openSettings 通道", async () => {
    const listener = vi.fn();
    const unsub = subscribeOpenSettings(listener);
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (String(path).startsWith(OPTIONS_PATH)) {
        return options({
          gridSplit: { available: false },
          source: { ready: true, reason: null, width: 640, height: 480 },
          capabilities: {
            modelRef: null,
            referenceLimit: 0,
            modes: {
              inpaint: { available: false, reason: "model_not_configured" },
              mark_edit: { available: false, reason: "model_not_configured" },
              view_relight: { available: false, reason: "model_not_configured" },
            },
          },
        });
      }
      return { taskId: "t1" };
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <ImageRefineDialog
            projectId="p1"
            candidateId="c1"
            imageSrc="/img.png"
            onClose={() => {}}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );
    fireEvent.click(await ui.findByRole("button", { name: "Go to Settings" }));
    expect(listener).toHaveBeenCalledWith("connections");
    unsub();
  });

  it("来源不可用时所有模式禁用并给来源原因文案", async () => {
    const ui = setup(
      options({
        source: { ready: false, reason: "refine_source_not_ready", width: null, height: null },
        gridSplit: { available: false },
      }),
    );
    const alert = await ui.findByRole("alert");
    expect(alert.textContent?.length).toBeGreaterThan(5);
    expect(ui.queryByRole("tab")).toBeNull();
  });

  it("标记重绘显示整图重出说明，主按钮带宾语，说明必填后提交 multipart", async () => {
    const ui = setup(options());
    await ui.findAllByRole("tab");
    expect(ui.getByTestId("refine-whole-image-note")).toBeTruthy();
    const submit = ui.getByRole("button", { name: "Generate mark-up edit candidate" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(ui.getByLabelText("Edit instruction"), { target: { value: "remove logo" } });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(ui.onQueued).toHaveBeenCalled());
    const call = vi.mocked(api).mock.calls.find(([path]) => String(path).endsWith("/refine"));
    expect(call?.[0]).toBe("/api/projects/p1/media-candidates/c1/refine");
    const form = (call?.[1] as { body: FormData }).body;
    expect(JSON.parse(String(form.get("spec")))).toEqual({
      mode: "mark_edit",
      instruction: "remove logo",
      model: null,
    });
    expect(ui.onClose).toHaveBeenCalled();
  });

  it("光影模式同样提示整图重出，宫格切分按已指派格数给主按钮", async () => {
    const ui = setup(options());
    await ui.findAllByRole("tab");
    fireEvent.click(ui.getByRole("tab", { name: "Relight" }));
    expect(ui.getByTestId("refine-whole-image-note")).toBeTruthy();
    fireEvent.click(ui.getByRole("tab", { name: "Grid split" }));
    expect(ui.queryByTestId("refine-whole-image-note")).toBeNull();
    const split = ui.getByRole("button", { name: /Split and backfill 0 cells/ });
    expect((split as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(ui.getByLabelText("Destination 1"), { target: { value: "storyboard:s1" } });
    expect(ui.getByRole("button", { name: /Split and backfill 1 cells/ })).toBeTruthy();
  });

  it("提交失败时用诊断码文案内联显示，不关闭对话框", async () => {
    const ui = setup(options());
    await ui.findAllByRole("tab");
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (String(path).startsWith(OPTIONS_PATH)) return options();
      throw new Error("refine_capability_unverified");
    });
    fireEvent.change(ui.getByLabelText("Edit instruction"), { target: { value: "x" } });
    fireEvent.click(ui.getByRole("button", { name: "Generate mark-up edit candidate" }));
    const alert = await ui.findByRole("alert");
    expect(alert.textContent).not.toContain("refine_capability_unverified");
    expect(ui.onClose).not.toHaveBeenCalled();
  });
});
