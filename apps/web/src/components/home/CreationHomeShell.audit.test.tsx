// 2026-09-30 回归：docs/fixlog/2026-09-30-audit-ui-generation-replay.md
// 与 docs/fixlog/2026-09-30-audit-ui-draft-response.md。
import type { GenerationRecipe } from "@markartland/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreationHomeShell } from "./CreationHomeShell";
import { readDraft } from "./creationDraftStore";

const mocks = vi.hoisted(() => ({ create: vi.fn(), submit: vi.fn(), serial: 0 }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/lib/client/creationHomeClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client/creationHomeClient")>()),
  createCreationThread: mocks.create,
  submitGeneration: mocks.submit,
  fetchCreationModelCatalog: vi.fn(async () => []),
  fetchCreationTimelineRequests: vi.fn(async () => ({
    thread: { id: "thr_audit", scopeKind: "private", projectId: null },
    requests: { items: [], nextCursor: null },
  })),
  fetchCreationRecords: vi.fn(async () => ({ items: [], nextCursor: null })),
  listCreationAssets: vi.fn(async () => ({ items: [], nextCursor: null })),
}));
// 替换表单视觉层，运行真实 Shell 状态、提交回调、QueryClient 与 localStorage。
vi.mock("@/components/generation/GenerationComposer", () => ({
  GenerationComposer: (props: {
    recipe: GenerationRecipe;
    onRecipeChange: (recipe: GenerationRecipe) => void;
    onSubmit: (recipe: GenerationRecipe, requestId: string) => Promise<void>;
    submitPending: boolean;
  }) => (
    <div>
      <textarea
        aria-label="audit prompt"
        value={props.recipe.prompt.text}
        onChange={(event) =>
          props.onRecipeChange({
            ...props.recipe,
            prompt: { ...props.recipe.prompt, text: event.target.value },
          })
        }
      />
      <button
        type="button"
        disabled={props.submitPending}
        onClick={() => void props.onSubmit(props.recipe, `grq_test_${++mocks.serial}`)}
      >
        audit send
      </button>
      <button
        type="button"
        onClick={() => {
          void props.onSubmit(props.recipe, `grq_test_${++mocks.serial}`);
          void props.onSubmit(props.recipe, `grq_test_${++mocks.serial}`);
        }}
      >
        audit double
      </button>
    </div>
  ),
}));

const user = {
  id: "usr_audit",
  name: "Audit",
  role: "user",
  locale: "en",
  canPreview: false,
  preview: false,
};
function mount() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  client.setQueryData(["me"], { user });
  client.setQueryData(["creationThreads", ""], {
    pages: [{ items: [], nextCursor: null }],
    pageParams: [""],
  });
  return render(
    <QueryClientProvider client={client}>
      <CreationHomeShell />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  window.localStorage.clear();
  mocks.serial = 0;
  mocks.create.mockReset().mockResolvedValue({ id: "thr_audit" });
  mocks.submit.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.includes("auth/me")
              ? { user }
              : url.includes("/projects")
                ? { projects: [] }
                : url.includes("connections")
                  ? { connections: {} }
                  : { items: [], nextCursor: null },
          ),
          { status: 200 },
        ),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("regression: 生成提交意图与晚到回包（2026-09-30-audit-ui）", () => {
  it("响应丢失后编辑配方建立新意图与新 requestId", async () => {
    mocks.submit
      .mockRejectedValueOnce(new Error("response_lost"))
      .mockResolvedValueOnce({ ok: true, value: {} });
    mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "recipe A" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() =>
      expect((screen.getByText("audit send") as HTMLButtonElement).disabled).toBe(false),
    );
    const original = mocks.submit.mock.calls[0]?.[0];
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "recipe B" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls[1]?.[0].requestId).not.toBe(original.requestId);
    expect(mocks.submit.mock.calls[1]?.[0].recipe.prompt.text).toBe("recipe B");
  });

  it("明确新建会话后旧首建回执不能恢复已清除的提交意图", async () => {
    let completeCreation!: (value: unknown) => void;
    mocks.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeCreation = resolve;
        }),
    );
    mocks.submit
      .mockRejectedValueOnce(new Error("response_lost"))
      .mockResolvedValueOnce({ ok: true, value: {} });
    mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "same recipe" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "same recipe" } });
    await act(async () => completeCreation({ id: "thr_previous" }));
    await waitFor(() =>
      expect((screen.getByText("audit send") as HTMLButtonElement).disabled).toBe(false),
    );
    const original = mocks.submit.mock.calls[0]?.[0];
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls[1]?.[0].requestId).not.toBe(original.requestId);
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.submit.mock.calls[1]?.[0].threadId).toBe("thr_audit");
  });

  it("卸载重挂后旧首建回执不能恢复新实例已清除的意图", async () => {
    let completeCreation!: (value: unknown) => void;
    mocks.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeCreation = resolve;
        }),
    );
    mocks.submit
      .mockRejectedValueOnce(new Error("response_lost"))
      .mockResolvedValueOnce({ ok: true, value: {} });
    const first = mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "same recipe" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
    first.unmount();
    mount();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "same recipe" } });
    await act(async () => completeCreation({ id: "thr_previous" }));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    const original = mocks.submit.mock.calls[0]?.[0];
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls[1]?.[0].requestId).not.toBe(original.requestId);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it("卸载后旧成功不能清除新实例恢复中的持久意图", async () => {
    let completeSubmit!: (value: unknown) => void;
    mocks.submit
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeSubmit = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true, value: {} });
    const first = mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), {
      target: { value: "restore recipe" },
    });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    const original = mocks.submit.mock.calls[0]?.[0];
    first.unmount();
    mount();
    await waitFor(() =>
      expect((screen.getByLabelText("audit prompt") as HTMLTextAreaElement).value).toBe(
        "restore recipe",
      ),
    );
    await act(async () => completeSubmit({ ok: true, value: {} }));
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls[1]?.[0]).toEqual(original);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("首建会话回包丢失后重试使用原创建幂等键", async () => {
    mocks.create
      .mockRejectedValueOnce(new Error("thread_response_lost"))
      .mockResolvedValueOnce({ id: "thr_audit" });
    mocks.submit.mockResolvedValue({ ok: true, value: {} });
    mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), {
      target: { value: "first creation" },
    });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() =>
      expect((screen.getByText("audit send") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    expect(mocks.create.mock.calls[1]).toEqual(mocks.create.mock.calls[0]);
  });

  it("明确新建会话后旧成功响应不夺回上下文或清空新稿", async () => {
    let complete!: (value: unknown) => void;
    mocks.submit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const selected = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    client.setQueryData(["me"], { user });
    client.setQueryData(["creationThreads", ""], {
      pages: [{ items: [], nextCursor: null }],
      pageParams: [""],
    });
    render(
      <QueryClientProvider client={client}>
        <CreationHomeShell onThreadSelect={selected} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), {
      target: { value: "previous context" },
    });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.change(screen.getByLabelText("audit prompt"), {
      target: { value: "new context draft" },
    });
    await act(async () => complete({ ok: true, value: {} }));
    expect((screen.getByLabelText("audit prompt") as HTMLTextAreaElement).value).toBe(
      "new context draft",
    );
    expect(selected).not.toHaveBeenCalled();
  });

  it("响应丢失后沿用同一 requestId 和首建 thread，不再造第二请求", async () => {
    mocks.submit
      .mockRejectedValueOnce(new Error("response_lost"))
      .mockResolvedValueOnce({ ok: true, value: {} });
    mount();
    await waitFor(() => expect(screen.getByLabelText("audit prompt")).toBeTruthy());
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "first shot" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() =>
      expect((screen.getByText("audit send") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.submit.mock.calls[1]?.[0]).toEqual(mocks.submit.mock.calls[0]?.[0]);
  });

  it("旧成功响应保留等待期间输入的新草稿", async () => {
    let complete!: (value: unknown) => void;
    mocks.submit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "sent shot" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("audit prompt"), {
      target: { value: "next shot in progress" },
    });
    await act(async () => complete({ ok: true, value: {} }));
    expect((screen.getByLabelText("audit prompt") as HTMLTextAreaElement).value).toBe(
      "next shot in progress",
    );
  });

  it("同一渲染帧的重复调用只执行一次提交", async () => {
    let complete!: (value: unknown) => void;
    mocks.submit.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "one shot" } });
    fireEvent.click(screen.getByText("audit double"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(1));
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await act(async () => complete({ ok: true, value: {} }));
  });

  it("刷新后从冻结意图恢复原 requestId/thread，成功后下一次发送换键", async () => {
    mocks.submit
      .mockRejectedValueOnce(new Error("response_lost"))
      .mockResolvedValue({ ok: true, value: {} });
    const first = mount();
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "reload shot" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() =>
      expect((screen.getByText("audit send") as HTMLButtonElement).disabled).toBe(false),
    );
    const original = mocks.submit.mock.calls[0]?.[0];
    expect(original.recipe.prompt.text).toBe("reload shot");
    expect(readDraft(window.localStorage, user.id, null)?.recipe.prompt.text).toBe("reload shot");
    first.unmount();
    mount();
    await waitFor(() =>
      expect((screen.getByLabelText("audit prompt") as HTMLTextAreaElement).value).toBe(
        "reload shot",
      ),
    );
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(2));
    expect(mocks.submit.mock.calls[1]?.[0]).toEqual(original);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect((screen.getByLabelText("audit prompt") as HTMLTextAreaElement).value).toBe(""),
    );
    fireEvent.change(screen.getByLabelText("audit prompt"), { target: { value: "reload shot" } });
    fireEvent.click(screen.getByText("audit send"));
    await waitFor(() => expect(mocks.submit).toHaveBeenCalledTimes(3));
    expect(mocks.submit.mock.calls[2]?.[0].requestId).not.toBe(original.requestId);
  });
});
