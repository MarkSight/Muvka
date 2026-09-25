// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceTabs } from "./WorkspaceTabs";

/*
 * D-008 (UI-02): unsaved workspace drafts survive tab switches. The draft is
 * cached per `${projectId}:${kind}`; a successful save clears it, a failed
 * save keeps the editor in edit mode with the draft intact, and drafts never
 * cross projects.
 */

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/client/generationStream", () => ({
  isStreaming: () => false,
  useGenerationStream: () => null,
}));
vi.mock("@/components/CreativeDocumentGenerateButton", () => ({
  CreativeDocumentGenerateButton: () => null,
}));

import { api } from "@/lib/api";
const apiMock = vi.mocked(api);

const TABS = [
  { kind: "skeleton", label: "Skeleton" },
  { kind: "strategy", label: "Strategy" },
];

function renderTabs(projectId = "prj_1") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceTabs projectId={projectId} tabs={TABS} />
    </QueryClientProvider>,
  );
}

function textboxValue(): string | undefined {
  return (screen.queryByRole("textbox") as HTMLTextAreaElement | null)?.value;
}

async function enterEditAndType(text: string) {
  await screen.findByRole("button", { name: "Edit" });
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const textarea = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: text } });
  expect(textarea.value).toBe(text);
}

describe("WorkspaceTabs unsaved draft protection (D-008)", () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockResolvedValue({ workspace: null });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps an unsaved draft when switching tabs and back", async () => {
    renderTabs();
    await enterEditAndType("unique-draft-text-42");

    // Switch to the other tab and back — the draft is still there.
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    expect(await screen.findByRole("textbox")).toHaveProperty("value", "unique-draft-text-42");
  });

  it("clears the cached draft after a successful save (dirty cleared)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && init?.method === "PUT") {
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    await enterEditAndType("saved-draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // The editor leaves edit mode after a successful save.
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    // Switching away and back does NOT resurrect the saved draft.
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps the draft in edit mode when the save fails (version conflict keeps draft)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && init?.method === "PUT") {
        return Promise.reject(new Error("version_conflict"));
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    await enterEditAndType("conflicted-draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // Save failed: still editing with the draft intact.
    await waitFor(() => expect(textboxValue()).toBe("conflicted-draft"));
    // Switching away and back still restores it.
    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    fireEvent.click(screen.getByRole("button", { name: "Skeleton" }));
    expect(((await screen.findByRole("textbox")) as HTMLTextAreaElement).value).toBe(
      "conflicted-draft",
    );
  });

  it("drafts never cross projects (projectId+kind keying)", async () => {
    const first = renderTabs("prj_1");
    await enterEditAndType("prj-one-draft");
    first.unmount();

    renderTabs("prj_2");
    await screen.findByRole("button", { name: "Edit" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("a failed document read shows an error with retry — never an editable empty doc (D-012)", async () => {
    apiMock.mockImplementation((input: string, init?: RequestInit) => {
      if (typeof input === "string" && input.includes("/workspaces/") && !init?.method) {
        return Promise.reject(new Error("read failed"));
      }
      return Promise.resolve({ workspace: null });
    });
    renderTabs();
    // The error panel replaces the editor: no Edit button, no generate entry.
    const errorPanel = await screen.findByTestId("workspace-load-error");
    expect(errorPanel.getAttribute("role")).toBe("alert");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();

    // Retry succeeds → the editor mounts again.
    apiMock.mockImplementation((input: string) =>
      Promise.resolve(
        typeof input === "string" && input.includes("/workspaces/") ? { workspace: null } : {},
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Edit" })).toBeDefined();
    expect(screen.queryByTestId("workspace-load-error")).toBeNull();
  });
});

/*
 * §5.5 Tab 与分段控件：页面级 tab（WorkspaceTabs）是 pill tab —— 激活态用
 * `.tab-active`（底 `--mal-chip` + `--mal-text-heading`），未激活透明
 * `--mal-text-secondary`，且**不用底边下划线**（存量下划线样式已迁移）。
 * §5.1：pill 圆角为 `rounded-full`，不得退回被禁止的 `rounded-md`。
 */
describe("WorkspaceTabs pill tab（§5.5 / §5.1）", () => {
  beforeEach(() => {
    apiMock.mockReset();
    apiMock.mockResolvedValue({ workspace: null });
  });

  afterEach(() => {
    cleanup();
  });

  function tabElements(): HTMLElement[] {
    return TABS.map((tab) => screen.getByRole("button", { name: tab.label }));
  }

  it("激活 tab 用 .tab-active，其余 tab 不激活，且都是 pill 形状", async () => {
    renderTabs();
    await screen.findByRole("button", { name: "Edit" });

    const [skeleton, strategy] = tabElements() as [HTMLElement, HTMLElement];
    // 首个 tab 默认激活。
    expect(skeleton.className).toContain("tab-active");
    expect(strategy.className).not.toContain("tab-active");
    // 两个 tab 都是 pill（§5.1 pill 档）。
    expect(skeleton.className).toContain("rounded-full");
    expect(strategy.className).toContain("rounded-full");
    // 不得使用禁止的 rounded-md / 下划线激活语言。
    expect(skeleton.className).not.toContain("rounded-md");
    expect(strategy.className).not.toContain("rounded-md");
  });

  it("切换 tab 后激活态转移，且不使用底边下划线表达激活", async () => {
    renderTabs();
    await screen.findByRole("button", { name: "Edit" });

    fireEvent.click(screen.getByRole("button", { name: "Strategy" }));
    const [skeleton, strategy] = tabElements() as [HTMLElement, HTMLElement];
    expect(strategy.className).toContain("tab-active");
    expect(skeleton.className).not.toContain("tab-active");
    // §5.5：不用底边下划线（border-b / underline）表达激活。
    expect(strategy.className).not.toContain("border-b");
    expect(strategy.className).not.toContain("underline");
  });
});
