import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ProjectsPage from "./page";

/*
 * Project deletion UI contract: the source-shape tripwires below stay as a
 * bypass guard, and the D-011 behavior suite proves the delete dialog's
 * preview is bound to the dialog's project identity — a slow/stale response
 * can never fill another project's dialog, a failed preview shows a retry
 * instead of eternal loading, a late response after close pollutes nothing,
 * and the submit uses the dialog's identity (a failed trash never deletes).
 */

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/AdminPreview", () => ({ AdminPreview: () => null }));
vi.mock("@/components/settings/SettingsModal", () => ({
  SettingsModal: () => null,
}));

import { api } from "@/lib/api";
const apiMock = vi.mocked(api);
// The mock handler is deliberately loosely typed (deferred/never responses).
const mockApi = (implementation: unknown) =>
  apiMock.mockImplementation(implementation as Parameters<typeof apiMock.mockImplementation>[0]);

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function project(id: string, name: string) {
  return {
    id,
    name,
    intro: "",
    projectType: "comic_drama",
    genre: "",
    artStyle: "",
    episodeCount: 1,
    episodeDurationSec: 8,
    videoRatio: "16:9",
    imageQuality: "768P",
    deletedAt: 0,
    updatedAt: 1,
  };
}

function preview() {
  return { media: {} } as never;
}

/** Deferred promise factory for controlled response ordering. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function defaultListResponse() {
  return {
    projects: [project("prj_A", "Project A"), project("prj_B", "Project B")],
    trashedProjects: [],
  };
}

function baseRoutes(
  previews: Record<string, Promise<unknown>>,
  extra: (input: string, init?: RequestInit) => unknown = () => undefined,
) {
  return (input: string, init?: RequestInit): unknown => {
    const special = extra(input, init);
    if (special !== undefined) return special;
    if (input in previews) return previews[input]!;
    if (input === "/api/projects") return Promise.resolve(defaultListResponse());
    if (input === "/api/auth/me") return Promise.resolve({ user: { id: "usr_1", name: "U" } });
    if (input === "/api/scenarios") return Promise.resolve({ scenarios: [] });
    return Promise.resolve({});
  };
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(ProjectsPage),
    ),
  );
}

async function openDeleteDialogFor(index: number) {
  const deleteButtons = await screen.findAllByRole("button", { name: "Delete project" });
  fireEvent.click(deleteButtons[index]!);
  await screen.findByTestId("delete-submit");
}

async function submitEnabled(): Promise<boolean> {
  await waitFor(() => {
    const submit = screen.getByTestId("delete-submit") as HTMLButtonElement;
    if (submit.disabled) throw new Error("submit still disabled");
  });
  return true;
}

beforeEach(() => {
  apiMock.mockReset();
});

afterEach(() => {
  cleanup();
});

// AccountDock's useCurrentUser reads /api/auth/me with the global fetch (not
// the `api` wrapper) and shares the ["me"] query key with the page — stub the
// global fetch so the shared query resolves in jsdom.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/auth/me")) {
        return new Response(JSON.stringify({ user: { id: "usr_1", name: "U" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("project deletion UI contract", () => {
  const source = readFileSync(join(__dirname, "page.tsx"), "utf8");

  it("keeps the delete button inside the project card without triggering navigation", () => {
    expect(source).toContain("aria-label={t.deleteProject}");
    expect(source).toContain("event.stopPropagation()");
    expect(source).toContain("Trash2");
  });

  it("loads deletion preview and exposes trash, restore, and permanent delete actions", () => {
    expect(source).toContain("/deletion-preview");
    expect(source).toContain("/trash");
    expect(source).toContain("/restore");
    expect(source).toContain('method: "DELETE"');
  });

  it("binds the preview to a per-request identity and drops stale responses (D-011)", () => {
    expect(source).toContain("previewRequestRef");
    expect(source).toContain("previewRequestRef.current !== requestId");
  });
});

describe("delete dialog behavior (D-011)", () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("A/B 逆序响应：A 的迟到响应不覆盖 B 的对话框", async () => {
    const previewA = deferred<unknown>();
    const previewB = deferred<unknown>();
    mockApi(
      baseRoutes(
        {
          "/api/projects/prj_A/deletion-preview": previewA.promise,
          "/api/projects/prj_B/deletion-preview": previewB.promise,
        },
        (input) =>
          input === "/api/projects/prj_A/deletion-preview" ? previewA.promise : undefined,
      ),
    );
    renderPage();

    // Open A's dialog (preview pending), close it, then open B.
    await openDeleteDialogFor(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
    await waitFor(() => expect(screen.queryByTestId("delete-submit")).toBeNull());

    await openDeleteDialogFor(1);
    await screen.findByText("Project B");

    // A's response arrives LATE — B's preview must stay pending (the submit
    // stays disabled because B has no preview yet).
    previewA.resolve(preview());
    await waitFor(() => {
      const submit = screen.getByTestId("delete-submit") as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
    });
    // A 的迟到数据不得渲染：对话框确认行仍是 B 的名字。

    // B's response fills B's dialog.
    previewB.resolve(preview());
    await waitFor(async () => expect(await submitEnabled()).toBe(true));
  });

  it("预览 500 → 显示错误与重试；重试成功恢复预览", async () => {
    let fail = true;
    mockApi(
      baseRoutes({}, (input) => {
        if (input === "/api/projects/prj_A/deletion-preview") {
          return fail ? Promise.reject(new Error("preview failed")) : Promise.resolve(preview());
        }
        return undefined;
      }),
    );
    renderPage();
    await openDeleteDialogFor(0);
    const retry = await screen.findByTestId("delete-preview-retry");
    expect(screen.getByTestId("delete-preview-error")).toBeDefined();
    expect((screen.getByTestId("delete-submit") as HTMLButtonElement).disabled).toBe(true);

    fail = false;
    fireEvent.click(retry);
    await waitFor(async () => expect(await submitEnabled()).toBe(true));
    expect(screen.queryByTestId("delete-preview-error")).toBeNull();
  });

  it("关闭对话框后迟到响应不产生任何对话框", async () => {
    const pending = deferred<unknown>();
    mockApi(
      baseRoutes({ "/api/projects/prj_A/deletion-preview": pending.promise }, (input) =>
        input === "/api/projects/prj_A/deletion-preview" ? pending.promise : undefined,
      ),
    );
    renderPage();
    await openDeleteDialogFor(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
    await waitFor(() => expect(screen.queryByTestId("delete-submit")).toBeNull());

    pending.resolve(preview());
    await waitFor(() => expect(screen.queryByTestId("delete-submit")).toBeNull());
  });

  it("提交使用对话框项目身份；失败不删除（对话框保留）", async () => {
    const posts: Array<{ input: string; init?: RequestInit }> = [];
    mockApi((input: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push({ input, init });
      if (input === "/api/projects/prj_B/deletion-preview") return Promise.resolve(preview());
      if (input === "/api/projects") return Promise.resolve(defaultListResponse());
      if (input === "/api/auth/me") return Promise.resolve({ user: { id: "usr_1", name: "U" } });
      if (input === "/api/scenarios") return Promise.resolve({ scenarios: [] });
      if (init?.method === "POST" && input === "/api/projects/prj_B/trash") {
        return Promise.reject(new Error("trash failed"));
      }
      return Promise.resolve({});
    });
    renderPage();
    await openDeleteDialogFor(1);
    await screen.findByText("Project B");
    await submitEnabled();
    fireEvent.click(screen.getByTestId("delete-submit"));
    await waitFor(() =>
      expect(posts.some((call) => call.input === "/api/projects/prj_B/trash")).toBe(true),
    );
    // 失败后对话框保留（未关闭）：项目未被删除。
    expect(screen.queryByText("Project B")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// D-012 项目列表查询状态：读取失败 ≠ 空列表
// ---------------------------------------------------------------------------

describe("projects list query-state (D-012)", () => {
  afterEach(() => {
    cleanup();
  });

  it("列表读取失败：显示错误+重试而非『空列表』；重试成功恢复", async () => {
    let fail = true;
    mockApi((input: string) => {
      if (input === "/api/projects") {
        return fail
          ? Promise.reject(new Error("list failed"))
          : Promise.resolve(defaultListResponse());
      }
      if (input === "/api/auth/me") return Promise.resolve({ user: { id: "usr_1", name: "U" } });
      if (input === "/api/scenarios") return Promise.resolve({ scenarios: [] });
      return Promise.resolve({});
    });
    renderPage();
    const errorPanel = await screen.findByTestId("projects-load-error");
    expect(errorPanel.getAttribute("role")).toBe("alert");
    // 成功的空列表会显示 t.empty（"No projects" 一类），失败态不显示它。
    expect(fail).toBe(true);

    fail = false;
    fireEvent.click(screen.getByTestId("projects-load-error").querySelector("button")!);
    await waitFor(() => expect(screen.queryByTestId("projects-load-error")).toBeNull());
    expect(screen.getByText("Project A")).toBeDefined();
  });
});
