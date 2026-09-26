/**
 * 草稿系统 + 我的空间 (DOM, 2026-09-24): a typed prompt is autosaved to its
 * session slot, survives a full remount (refresh), shows up in 我的空间 ›
 * 草稿, and "discard" really removes it.
 */

import { FeedbackProvider } from "@/components/feedback/FeedbackProvider";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { CreationHomeShell } from "./CreationHomeShell";
import { DRAFT_STORAGE_PREFIX, NEW_SESSION_DRAFT } from "./creationDraftStore";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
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

const USER = {
  id: "usr_1",
  name: "Mark",
  locale: "en",
  role: "user",
  canPreview: false,
  preview: false,
};

function renderShell() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <FeedbackProvider>
          <CreationHomeShell initialTier="desktop" />
        </FeedbackProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.innerWidth = 1440;
  window.localStorage.clear();
  apiMock.mockReset();
  requestJsonMock.mockReset();
  requestJsonMock.mockImplementation((url: string) => {
    if (url === "/api/generations/catalog") {
      return Promise.resolve({ ok: true, data: { models: localCatalogFixture() } });
    }
    if (typeof url === "string" && url.startsWith("/api/creation/assets?")) {
      return Promise.resolve({ ok: true, data: { items: [], nextCursor: null } });
    }
    if (typeof url === "string" && url.startsWith("/api/creation/records")) {
      return Promise.resolve({ ok: true, data: { items: [], nextCursor: null } });
    }
    return Promise.resolve({ ok: true, data: {} });
  });
  apiMock.mockImplementation((path: string) => {
    if (typeof path === "string" && path.startsWith("/api/creation/threads")) {
      return Promise.resolve({ items: [], nextCursor: null });
    }
    if (path === "/api/projects") return Promise.resolve({ projects: [] });
    if (typeof path === "string" && path.startsWith("/api/status/connections")) {
      return Promise.resolve({ connections: {} });
    }
    if (typeof path === "string" && path.endsWith("/tasks")) return Promise.resolve({ tasks: [] });
    return Promise.resolve({});
  });
  vi.stubGlobal("fetch", (url: string) => {
    if (url === "/api/auth/me") {
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ user: USER }) });
    }
    return Promise.resolve({ status: 200, ok: true, json: async () => ({}) });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("draft system", () => {
  it("autosaves the new-session draft and restores it after a refresh", async () => {
    const first = renderShell();
    const prompt = await waitFor(() => screen.getByRole("textbox", { name: "Prompt" }));
    // 目录先把草稿模型落到本地 H3 家族；等模型触发器读出目录（不再是空态占位）再输入。
    await waitFor(() =>
      expect(
        first.container.querySelector('[data-composer-trigger="model"]')?.textContent ?? "",
      ).not.toContain("No models yet"),
    );
    fireEvent.change(prompt, { target: { value: "雨夜霓虹街头，少女回眸" } });
    await waitFor(() =>
      expect(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}usr_1`)).toContain("少女回眸"),
    );
    // 20260925 输入卡重设计去掉了摘要行上的「Draft saved」chip（`data-draft-saved`、`props.draftSaved`
    // 与 `.gc-draft-saved` 一并下线）；自动保存的契约改由落盘内容见证——槽位里是一条带这段提示词的
    // 完整 recipe，而不是一段临时文本。
    const stored = JSON.parse(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}usr_1`) ?? "{}");
    expect(stored[NEW_SESSION_DRAFT]?.recipe?.prompt?.text).toBe("雨夜霓虹街头，少女回眸");
    first.unmount();

    renderShell();
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Prompt" })).toHaveValue("雨夜霓虹街头，少女回眸"),
    );
  });

  it("lists drafts in My space and discards them for real", async () => {
    window.localStorage.setItem(
      `${DRAFT_STORAGE_PREFIX}usr_1`,
      JSON.stringify({
        new: {
          slot: "new",
          updatedAt: Date.now(),
          scope: { kind: "private" },
          recipe: {
            modality: "video",
            mode: "text",
            prompt: { text: "海边日落的长镜头" },
            inputs: [],
            controls: { promptEnhancement: false },
            selection: { policy: "auto" },
            output: {
              video: {
                durationSec: 5,
                aspect: "9:16",
                resolution: "768P",
                frameRatePolicy: "provider_native",
                audioIntent: "native",
                format: "mp4",
              },
            },
          },
        },
      }),
    );
    renderShell();
    fireEvent.click(await screen.findByRole("tab", { name: "My space" }));
    fireEvent.click(screen.getByRole("tab", { name: /Drafts/ }));
    expect(await screen.findByText("海边日落的长镜头")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(screen.getByText("No unsent drafts.")).toBeInTheDocument());
    expect(window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}usr_1`)).toBeNull();
  });
});
