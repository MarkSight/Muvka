import { FeedbackProvider } from "@/components/feedback/FeedbackProvider";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { I18nProvider } from "@/lib/i18n/provider";
import {
  COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE,
  resolveGenerationProfile,
} from "@markartland/providers";
import type { GenerationRecipe } from "@markartland/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { CreationHomeShell } from "./CreationHomeShell";
import { saveDraft } from "./creationDraftStore";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
const apiMock = vi.fn();
const requestJsonMock = vi.fn();
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  requestJson: (...args: unknown[]) => requestJsonMock(...args),
}));

const recipe: GenerationRecipe = {
  modality: "image",
  mode: "text",
  prompt: { text: "月光下的城堡" },
  inputs: [],
  output: { image: { count: 1, aspect: "16:9", resolution: "1.5K", format: "png" } },
  controls: { promptEnhancement: false },
  // 20261006：钉 studio t2i——目录夹具已不含 legacy 的 configA 文生图，保存的旧 pin
  // 会被 reconcileWithCatalog heal 成它，mock 的冲突组必须与 heal 后的钉选一致。
  selection: {
    policy: "pinned",
    providerId: "comfyui",
    modelName: COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.modelName,
  },
};

beforeEach(() => {
  window.localStorage.clear();
  saveDraft(window.localStorage, "usr_1", null, recipe, { kind: "private" });
  apiMock.mockReset();
  requestJsonMock.mockReset();
  apiMock.mockImplementation((path: string) => {
    if (path === "/api/projects") return Promise.resolve({ projects: [] });
    if (path.startsWith("/api/creation/threads"))
      return Promise.resolve({ items: [], nextCursor: null });
    if (path.startsWith("/api/status/connections")) return Promise.resolve({ connections: {} });
    return Promise.resolve({});
  });
  requestJsonMock.mockImplementation((url: string) => {
    if (url === "/api/generations/catalog")
      return Promise.resolve({ ok: true, data: { models: localCatalogFixture() } });
    if (url === "/api/creation/threads")
      return Promise.resolve({ ok: true, data: { thread: { id: "thr_1" } } });
    if (url === "/api/generations/validate")
      return Promise.resolve({
        ok: true,
        data: {
          valid: true,
          normalizedRecipe: recipe,
          capabilities: [],
          allCapabilities: [],
          automaticAdjustments: [],
        },
      });
    return Promise.resolve({ ok: true, data: { items: [], nextCursor: null } });
  });
  vi.stubGlobal("fetch", () =>
    Promise.resolve({
      status: 200,
      ok: true,
      json: async () => ({
        user: {
          id: "usr_1",
          name: "Mark",
          locale: "en",
          role: "user",
          canPreview: false,
          preview: false,
        },
      }),
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// 真实Shell/Composer点击链；复盘：docs/fixlog/2026-10-06-generation-conflict-crash.md。
it.each(["field", "availability"] as const)(
  "regression: 图片生成%s拒绝后主界面保持可用且保留草稿（2026-10-06）",
  async (kind) => {
    const resolution = resolveGenerationProfile({
      recipe:
        kind === "field"
          ? { ...recipe, output: { image: { ...recipe.output.image, resolution: "unsupported" } } }
          : recipe,
      profiles: [COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE],
      availability: [],
    });
    const originalMock = requestJsonMock.getMockImplementation()!;
    requestJsonMock.mockImplementation((url: string, ...args: unknown[]) =>
      url === "/api/generations"
        ? Promise.resolve({
            ok: false,
            failure: { status: 422, body: { error: "capability_conflict", conflicts: resolution } },
          })
        : originalMock(url, ...args),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <FeedbackProvider>
            <CreationHomeShell initialTier="desktop" />
          </FeedbackProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    const prompt = await screen.findByRole("textbox", { name: "Prompt" });
    await waitFor(() => expect(prompt).toHaveValue(recipe.prompt.text));
    const generate = screen.getByRole("button", { name: "Generate" });
    await waitFor(() => expect(generate).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(generate);
    await waitFor(() =>
      expect(requestJsonMock).toHaveBeenCalledWith("/api/generations", expect.anything()),
    );
    if (kind === "field") {
      await waitFor(() =>
        expect(view.container.querySelector('[data-composer-trigger="spec"]')).toHaveAttribute(
          "data-conflict",
          "true",
        ),
      );
    } else {
      await screen.findByText("Submission failed. Your draft is kept — try again.");
      expect(generate).not.toHaveAttribute("aria-disabled", "true");
    }
    expect(prompt).toHaveValue(recipe.prompt.text);
    expect(view.container.querySelector(".creation-shell")).toBeInTheDocument();
    client.clear();
  },
);
