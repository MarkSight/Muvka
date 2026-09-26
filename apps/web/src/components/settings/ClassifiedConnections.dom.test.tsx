import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * T-E01-F01-007 (DOM layer) — the classified connection view actually RENDERS
 * and REACTS.
 *
 * `apiConnectionsModel.test.ts` proves the derivation is right; this file
 * proves the component is really wired to it. That distinction matters: a
 * correct pure function nobody calls is still a broken screen. Everything here
 * goes through real DOM: tab clicks, typing in the search box, opening the
 * drawer, submitting a save.
 *
 * Scope note: this is a jsdom DOM-interaction test, NOT a real-browser
 * acceptance run. It cannot verify layout, pixel overflow or real keyboard
 * traversal — 008 still records browser evidence as NOT obtained.
 */

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  requestJson: vi.fn(),
  invalidateQueries: vi.fn(),
  queryState: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  mutationState: {
    isPending: false,
    isError: false,
    error: undefined as unknown,
    data: undefined as unknown,
  },
}));

vi.mock("@/lib/api", () => ({ api: mocks.api, requestJson: mocks.requestJson }));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  // The 拉取模型 button derives its spinner from this; the DOM tests never
  // exercise a pull, so a constant 0 (idle) is faithful enough here.
  useIsFetching: () => 0,
  useQuery: (options: { queryKey?: unknown[]; queryFn?: () => unknown }) => {
    // Run the component's own queryFn so a query key with a scope slot really
    // requests the personal endpoint — otherwise a wiring mistake would look
    // like an empty list rather than a failed test.
    if (options.queryKey?.[1] !== undefined) {
      void Promise.resolve(options.queryFn?.()).catch(() => undefined);
    }
    return {
      data: mocks.queryState.data,
      isLoading: mocks.queryState.isLoading,
      isError: mocks.queryState.isError,
      refetch: mocks.queryState.refetch,
    };
  },
  useMutation: (options: {
    mutationFn?: (input: never) => unknown;
    onSuccess?: (result: unknown, input: unknown) => void;
    onError?: (error: unknown, input: unknown) => void;
  }) => ({
    // Faithful-enough stand-in for react-query: run mutationFn, then dispatch
    // the component's own onSuccess/onError. Without this the cache
    // invalidation the component performs would never be observable, and the
    // test could not tell "wired up" from "silently inert".
    mutate: (input: never) => {
      void Promise.resolve()
        .then(() => options.mutationFn?.(input))
        .then(
          (result) => options.onSuccess?.(result, input),
          (error) => options.onError?.(error, input),
        )
        .catch(() => undefined);
    },
    isPending: mocks.mutationState.isPending,
    isError: mocks.mutationState.isError,
    error: mocks.mutationState.error,
    data: mocks.mutationState.data,
  }),
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    locale: "zh",
    setLocale: vi.fn(),
    // Key-echoing `t` proves the RIGHT key is requested, while the validation
    // message below keeps its real literal so a failure reads as text.
    t: new Proxy(
      {
        connectionsDraftReason_name_required: "请填写显示名称。",
      },
      {
        get: (target: Record<string, string>, key: string) => target[key] ?? `t:${key}`,
      },
    ),
  }),
}));

// The rich model editor is covered by its own tests; here it only has to be
// distinguishable in the DOM.
vi.mock("./ConnectionModels", () => ({
  ConnectionModels: ({ providerId }: { providerId: string }) => (
    <div data-testid={`connection-models-${providerId}`} />
  ),
}));

import { ClassifiedConnections } from "./ClassifiedConnections";

function definition(overrides: Record<string, unknown>) {
  return {
    id: "personal_a",
    name: "我的文本服务",
    description: "",
    transport: "generic_async_job",
    origin: "personal" as const,
    capabilities: ["text"],
    offeredKindList: ["text"],
    modelsByKind: { text: ["m1"] },
    revision: 1,
    requestId: "req-a",
    ...overrides,
  };
}

const TEXT_DEF = definition({});
const VIDEO_DEF = definition({
  id: "personal_video",
  name: "我的视频服务",
  capabilities: ["video"],
  offeredKindList: ["video"],
  modelsByKind: { video: ["v1"] },
  requestId: "req-v",
});
const DRAFT_DEF = definition({
  id: "personal_draft",
  name: "草稿连接",
  capabilities: ["text"],
  offeredKindList: [],
  modelsByKind: { text: [] },
  requestId: "req-d",
});

function response(overrides: Record<string, unknown> = {}) {
  return {
    providers: [
      { id: "personal_a", name: "我的文本服务", description: "" },
      { id: "personal_video", name: "我的视频服务", description: "" },
      { id: "personal_draft", name: "草稿连接", description: "" },
    ],
    definitions: [TEXT_DEF, VIDEO_DEF, DRAFT_DEF],
    configs: [
      {
        providerId: "personal_a",
        enabled: true,
        setKeys: ["apiKey"],
        inputValues: { baseUrl: "https://a.example.test/v1" },
        lastTestOk: true,
        enabledModels: [],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.api.mockReset();
  mocks.requestJson.mockReset();
  mocks.invalidateQueries.mockReset();
  mocks.api.mockResolvedValue(response());
  // A delete succeeds by default; the blocked case overrides this per test.
  mocks.requestJson.mockResolvedValue({ ok: true, data: null });
  mocks.queryState.data = response();
  mocks.queryState.isLoading = false;
  mocks.queryState.isError = false;
  mocks.mutationState.isPending = false;
  mocks.mutationState.isError = false;
  mocks.mutationState.data = undefined;
});

afterEach(cleanup);

describe("category tabs render and switch (D-001/D-002)", () => {
  it("renders all four category tabs and shows only the text category's connections", () => {
    render(<ClassifiedConnections />);

    for (const key of ["text", "image", "video", "tts"]) {
      expect(
        screen.getByRole("tab", { name: new RegExp(`t:connectionKind_${key}`) }),
      ).toBeVisible();
    }
    // Text is the default category.
    expect(screen.getByRole("tab", { name: /t:connectionKind_text/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("我的文本服务")).toBeVisible();
    // The video connection must NOT appear on the text page.
    expect(screen.queryByText("我的视频服务")).not.toBeInTheDocument();
  });

  it("switches category on click and swaps the visible rows", () => {
    render(<ClassifiedConnections />);

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));

    expect(screen.getByRole("tab", { name: /t:connectionKind_video/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("我的视频服务")).toBeVisible();
    expect(screen.queryByText("我的文本服务")).not.toBeInTheDocument();
  });

  it("shows the TTS synthesis hint only on the speech tab", () => {
    render(<ClassifiedConnections />);
    expect(screen.queryByText("t:connectionsTabHint")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_tts/ }));
    expect(screen.getByText("t:connectionsTabHint")).toBeVisible();
  });
});

describe("card state is rendered as three separate textual labels (D-001)", () => {
  it("renders configured / enabled / test-result independently, never colour-only", () => {
    render(<ClassifiedConnections />);

    // The configured+enabled connection shows all three state texts.
    expect(screen.getAllByText("t:connectionsStatusConfigured").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:enabled").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:connectionsTestOk").length).toBeGreaterThan(0);
    // An unconfigured one shows the not-configured label and an untested state.
    expect(screen.getAllByText("t:connectionsStatusNotConfigured").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:connectionsUntested").length).toBeGreaterThan(0);
  });

  it("renders neither the host nor the key on the row", () => {
    render(<ClassifiedConnections />);
    // The row dropped the credential-free host label too: the name plus the
    // three state labels is all the row carries now.
    expect(screen.queryByText("a.example.test")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("alice-secret-key");
  });

  it("no longer renders a declared-model count or draft badge on the row", () => {
    render(<ClassifiedConnections />);
    // The per-row model count ("1 个文本模型") and the "待添加模型" badge were
    // removed: the expanded panel already lists the declared models, so the
    // row ends at the three state labels.
    expect(screen.queryByText("t:connectionsDraftBadge")).not.toBeInTheDocument();
    expect(screen.queryByText(/个t:connectionKind_text模型/)).not.toBeInTheDocument();
  });
});

describe("search and status filter (D-001/D-009)", () => {
  it("filters by search term and restores the category when cleared", () => {
    render(<ClassifiedConnections />);
    const search = screen.getByPlaceholderText("t:connectionsSearchPlaceholder");

    fireEvent.change(search, { target: { value: "视频" } });
    // A video-matching term must not surface the video row from the text tab.
    expect(screen.queryByText("我的视频服务")).not.toBeInTheDocument();
    expect(screen.getByText("t:connectionsSearchEmpty")).toBeVisible();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("我的文本服务")).toBeVisible();
    expect(screen.getByText("草稿连接")).toBeVisible();
  });

  it("filters by status and keeps the current category", () => {
    render(<ClassifiedConnections />);
    const status = screen.getByLabelText("t:connectionsFilterAll");

    fireEvent.change(status, { target: { value: "configured" } });
    // Only the configured text connection survives; the unconfigured draft does not.
    expect(screen.getByText("我的文本服务")).toBeVisible();
    expect(screen.queryByText("草稿连接")).not.toBeInTheDocument();
  });

  it("renders the empty-category message when a category has no connections", () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_tts/ }));
    expect(screen.getByText("t:connectionsEmptyKind")).toBeVisible();
  });
});

describe("single personal scope (the scope switch was removed)", () => {
  it("never renders a scope label or personal/official chips", () => {
    render(<ClassifiedConnections />);
    // Everyone — admin included — manages exactly one scope, so no scope
    // control may appear. (Exact matches: the billing hint sentence contains
    // 个人/官方 but is not a scope chip.)
    expect(screen.queryByText("管理范围")).not.toBeInTheDocument();
    expect(screen.queryByText("个人")).not.toBeInTheDocument();
    expect(screen.queryByText("官方")).not.toBeInTheDocument();
    // The add button still exists — every user manages their own connections.
    expect(screen.getByRole("button", { name: "t:connectionsAdd" })).toBeVisible();
  });
});

describe("expand, edit and delete (D-003/D-006)", () => {
  it("expands a personal card, confirms the delete, then calls DELETE", async () => {
    render(<ClassifiedConnections />);

    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    // A personal connection is edited through its DECLARED models — the
    // discovery listing is a built-in-only affordance (D-003).
    expect(screen.getByRole("button", { name: "t:connectionsAddModel" })).toBeVisible();
    expect(screen.queryByTestId("connection-models-personal_a")).not.toBeInTheDocument();

    // Deleting removes the stored key, so the first click only opens the
    // confirm dialog — no DELETE may fire before the user accepts it.
    // [0] is the first row's trash icon.
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsDelete" })[0]!);
    expect(screen.getByText("t:connectionsDeleteConfirm")).toBeVisible();
    expect(mocks.requestJson).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "t:confirmAction" }));
    await waitFor(() => {
      expect(mocks.requestJson).toHaveBeenCalledWith("/api/me/providers/personal_a", {
        method: "DELETE",
      });
    });
  });

  it("names the blocking references when the delete is rejected as in-use", async () => {
    mocks.requestJson.mockResolvedValue({
      ok: false,
      failure: {
        status: 409,
        body: {
          error: "provider_in_use",
          references: [
            { kind: "default_model", label: "text", href: null, id: "text", scope: "user" },
            {
              kind: "active_task",
              label: "story_bible_generation",
              href: "/p/prj_a/tasks",
              id: "tsk_a",
              scope: "user",
            },
          ],
        },
      },
    });
    // The useMutation stand-in exposes a static isError — the mutation error
    // branch is only rendered when it is already true, so set it up front
    // (the onError dispatch below still runs for real through the mock).
    mocks.mutationState.isError = true;
    render(<ClassifiedConnections />);
    // Deleted from the COLLAPSED row's trash icon: when the 409 lands, the
    // row opens itself so the reference summary carried by the panel becomes
    // visible instead of the failure staying silent.
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsDelete" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "t:confirmAction" }));

    await waitFor(() => {
      expect(screen.getByText("t:connectionsDeleteBlocked")).toBeVisible();
    });
    // The 409 summary is rendered as named references, not a bare "in use".
    expect(screen.getByText("t:connectionRef_default_model：text")).toBeVisible();
    expect(screen.getByText("t:connectionRef_active_task：story_bible_generation")).toBeVisible();
  });

  it("toggles the provider-wide enable switch through PUT and invalidates the views", async () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // Every card row now carries its own enable checkbox in the row header;
    // [0] is the first (configured) card's.
    const toggle = screen.getAllByRole("checkbox")[0]!;
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/personal_a", {
        method: "PUT",
        json: { enabled: false },
      });
    });
    await waitFor(() => expect(mocks.invalidateQueries).toHaveBeenCalled());
  });
});

describe("add drawer (D-003, direct custom-endpoint form)", () => {
  it("opens the custom-endpoint form directly and saves a legal draft as DISABLED", async () => {
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    render(<ClassifiedConnections />);
    // Open from the VIDEO category — the drawer must inherit that context.
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));

    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });

    // The drawer opens straight onto the form — no template-picker step. The
    // protocol list is filtered by the video category and shows LOCALIZED
    // protocol labels, never raw transport ids.
    const protocol = within(drawer).getByRole("combobox");
    expect(
      within(protocol).queryByRole("option", { name: "t:connectionsTransport_openai_compatible" }),
    ).toBeNull();
    expect(
      within(protocol).getByRole("option", { name: "t:connectionsTransport_comfyui" }),
    ).toBeInTheDocument();

    // Save is always clickable — an incomplete draft is answered by the
    // bottom-right validation toast, not by a silently inert button.
    const save = within(drawer).getByRole("button", { name: "t:connectionsSave" });
    expect(save).toBeEnabled();

    // Target each field by its own label — a positional selector will happily
    // fill the wrong box and still leave a "valid" draft.
    fireEvent.change(within(drawer).getByLabelText("t:connectionsDisplayName"), {
      target: { value: "新视频连接" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsBaseUrl"), {
      target: { value: "https://new.example.test/v1" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsApiKey"), {
      target: { value: "new-secret" },
    });
    // The model list is one single-line input per model: the first row is
    // prefilled by the drawer, 添加模型 appends another row. Whitespace is
    // trimmed and duplicates dropped on save.
    const modelRow = (index: number) =>
      within(drawer).getAllByLabelText("t:connectionsManualModel")[index]!;
    fireEvent.change(modelRow(0), { target: { value: "  v1 " } });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsAddModel" }));
    fireEvent.change(modelRow(1), { target: { value: "v1" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsAddModel" }));
    fireEvent.change(modelRow(2), { target: { value: "v2" } });

    fireEvent.click(save);

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers",
        expect.objectContaining({ method: "POST" }),
      );
    });
    // Several bare GETs hit the same path, so match the POST specifically.
    const postCall = apiMock.mock.calls.find(
      ([path, init]) =>
        path === "/api/me/providers" &&
        (init as { method?: string } | undefined)?.method === "POST",
    );
    const body = (
      postCall?.[1] as {
        json: {
          requestId: string;
          definition: {
            name: string;
            capabilities: string[];
            models: { kind: string; modelName: string }[];
          };
          inputValues: Record<string, string>;
          enabled: boolean;
        };
      }
    ).json;
    // Each field landed where it belongs, the category was inherited, model
    // lines are trimmed and deduplicated, and the connection is saved DISABLED
    // (no auto-test / auto-billing).
    expect(body.definition.name).toBe("新视频连接");
    expect(body.definition.capabilities).toEqual(["video"]);
    expect(body.definition.models.map((model) => model.modelName)).toEqual(["v1", "v2"]);
    expect(body.inputValues.baseUrl).toBe("https://new.example.test/v1");
    expect(body.inputValues.apiKey).toBe("new-secret");
    expect(body.enabled).toBe(false);
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("pops a bottom-right red toast naming the missing fields when saving an incomplete draft", () => {
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockClear();
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));

    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });
    // Everything empty → all four requirements are named in one toast.
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));

    const toast = screen.getByRole("alert");
    // The i18n stand-in keeps this one real literal (see the provider mock);
    // the rest arrive as echoed keys.
    expect(toast.textContent).toContain("请填写显示名称。");
    expect(toast.textContent).toContain("t:connectionsDraftReason_base_url_required");
    expect(toast.textContent).toContain("t:connectionsDraftReason_api_key_required");
    expect(toast.textContent).toContain("t:connectionsDraftReason_model_required");
    // The toast is the fade-out validation popup, not a failed-save notice.
    expect(toast).toHaveClass("validation-toast");
    // An invalid draft never reaches the API.
    expect(apiMock).not.toHaveBeenCalledWith("/api/me/providers", expect.anything());

    // Filling everything in and saving again dismisses the toast by sending.
    fireEvent.change(within(drawer).getByLabelText("t:connectionsDisplayName"), {
      target: { value: "连接" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsBaseUrl"), {
      target: { value: "https://new.example.test/v1" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsApiKey"), {
      target: { value: "new-secret" },
    });
    fireEvent.change(within(drawer).getAllByLabelText("t:connectionsManualModel")[0]!, {
      target: { value: "m1" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));

    return waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers",
        expect.objectContaining({ method: "POST" }),
      );
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("closes the drawer on cancel without sending anything", () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));
    expect(screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" })).toBeInTheDocument();

    fireEvent.click(
      within(screen.getByRole("dialog")).getAllByRole("button", {
        name: "t:connectionsCancel",
      })[0]!,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mocks.api).not.toHaveBeenCalledWith("/api/me/providers", expect.anything());
  });
});

describe("manage panel credentials (URL/key form)", () => {
  // A configured built-in preset declared with the usual baseUrl+apiKey inputs.
  // It sorts first (configured before presets), so the first Manage button
  // opens its expanded panel.
  const builtinWithInputs = response({
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        description: "",
        inputs: [
          { key: "baseUrl", type: "url", label: "Base URL" },
          { key: "apiKey", type: "password", label: "API Key" },
        ],
      },
      { id: "personal_a", name: "我的文本服务", description: "" },
      { id: "personal_video", name: "我的视频服务", description: "" },
      { id: "personal_draft", name: "草稿连接", description: "" },
    ],
    definitions: [
      definition({ id: "deepseek", name: "DeepSeek", origin: "builtin" }),
      TEXT_DEF,
      VIDEO_DEF,
      DRAFT_DEF,
    ],
    configs: [
      {
        providerId: "deepseek",
        enabled: true,
        setKeys: ["apiKey"],
        inputValues: { baseUrl: "https://api.deepseek.test/v1", apiKey: "•••" },
        lastTestOk: null,
        enabledModels: [],
      },
    ],
  });

  beforeEach(() => {
    mocks.api.mockResolvedValue(builtinWithInputs);
    mocks.queryState.data = builtinWithInputs;
  });

  it("shows the declared URL/key fields prefilled and saves them through PUT", async () => {
    render(<ClassifiedConnections />);

    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    const url = screen.getByLabelText("t:connectionsBaseUrl") as HTMLInputElement;
    const key = screen.getByLabelText("t:connectionsApiKey") as HTMLInputElement;
    // The URL echoes verbatim; the saved key only ever shows the mask.
    expect(url.value).toBe("https://api.deepseek.test/v1");
    expect(key.value).toBe("•••");

    fireEvent.change(url, { target: { value: "https://changed.example.test/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/deepseek", {
        method: "PUT",
        json: {
          inputValues: { baseUrl: "https://changed.example.test/v1", apiKey: "•••" },
        },
      });
    });
  });

  it("no longer shows the built-in-undeletable note in the manage panel", () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    expect(screen.queryByText("t:connectionsClearedBuiltin")).not.toBeInTheDocument();
  });

  it("hides a fixed (official-endpoint) base URL and never submits it", async () => {
    // A cloud preset whose official endpoint ships with the definition: only
    // the API key is user-facing, so the URL field must not render and the
    // submission must not carry a stale or empty baseUrl.
    const fixture = response({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          description: "",
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL", required: false, fixed: true },
            { key: "apiKey", type: "password", label: "API Key" },
          ],
          endpoints: { baseUrl: "https://api.deepseek.com/v1" },
        },
      ],
      definitions: [definition({ id: "deepseek", name: "DeepSeek", origin: "builtin" })],
      configs: [
        {
          providerId: "deepseek",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { apiKey: "•••" },
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    expect(screen.queryByLabelText("t:connectionsBaseUrl")).not.toBeInTheDocument();
    expect(screen.getByLabelText("t:connectionsApiKey")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/deepseek", {
        method: "PUT",
        json: { inputValues: { apiKey: "•••" } },
      });
    });
  });
});

describe("custom connections: add models by hand, then test the link (D-003)", () => {
  /** The screenshot's case: a hand-registered Volcengine Ark endpoint. */
  const personalFixture = () =>
    response({
      providers: [
        {
          id: "personal_a",
          name: "火山 自定义接口",
          description: "",
          transport: "openai_compatible",
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL", required: true },
            { key: "apiKey", type: "password", label: "API Key", required: false },
          ],
          endpoints: {
            submitPath: "",
            pollPath: "",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          },
          models: [{ kind: "text", modelName: "doubao-seed-1-6", name: "Doubao Seed" }],
        },
        { id: "personal_video", name: "我的视频服务", description: "" },
        { id: "personal_draft", name: "草稿连接", description: "" },
      ],
      definitions: [
        definition({
          id: "personal_a",
          name: "火山 自定义接口",
          transport: "openai_compatible",
          modelsByKind: { text: ["doubao-seed-1-6"] },
        }),
        VIDEO_DEF,
        DRAFT_DEF,
      ],
      configs: [
        {
          providerId: "personal_a",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3" },
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });

  const builtinFixture = () =>
    response({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          description: "",
          transport: "openai_compatible",
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL", required: true },
            { key: "apiKey", type: "password", label: "API Key", required: false },
          ],
          endpoints: { baseUrl: "https://api.deepseek.test/v1" },
        },
        { id: "personal_video", name: "我的视频服务", description: "" },
        { id: "personal_draft", name: "草稿连接", description: "" },
      ],
      definitions: [
        definition({
          id: "deepseek",
          name: "DeepSeek",
          origin: "builtin",
          transport: "openai_compatible",
        }),
        VIDEO_DEF,
        DRAFT_DEF,
      ],
      configs: [
        {
          providerId: "deepseek",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { baseUrl: "https://api.deepseek.test/v1" },
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });

  it("offers 测试连接 and a manual model form, and never 拉取模型", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    expect(screen.getByRole("button", { name: "t:connectionsTest" })).toBeVisible();
    expect(screen.getByRole("button", { name: "t:connectionsAddModel" })).toBeVisible();
    // The declared model is listed from the definition, not from a pull —
    // the row shows the model id, exactly the string the endpoint expects.
    expect(document.body.textContent).toContain("doubao-seed-1-6");
    // The manual add form lives behind the 添加模型 button.
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
    expect(screen.getByLabelText("t:connectionsManualModel")).toBeVisible();
    expect(screen.queryByRole("button", { name: /拉取模型/ })).not.toBeInTheDocument();
  });

  it("keeps 拉取模型 on a built-in preset", () => {
    const fixture = builtinFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    expect(screen.getByRole("button", { name: /拉取模型/ })).toBeVisible();
    // A built-in row never grows the trash icon: on this tab's fixture only
    // the one personal draft row carries one.
    expect(screen.getAllByRole("button", { name: "t:connectionsDelete" })).toHaveLength(1);
  });

  it("probes the SAVED connection through the test route and renders the verdict", async () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;
    // A verdict comes back from POST …/test; the stand-in exposes it as the
    // mutation's `data`, exactly like react-query would after the request.
    mocks.mutationState.data = { status: { state: "connected", detail: "200" } };

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsTest" }));

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/personal_a/test", {
        method: "POST",
      });
    });
    // The verdict renders as the bare state word — the probe's raw detail
    // ("200", "credentials rejected (HTTP 401)") stays in the API payload and
    // is deliberately NOT appended to the panel message.
    expect(screen.getByText("t:connectionsTestOk")).toBeVisible();
  });

  it("blocks the probe while the URL form holds unsaved edits", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    expect(screen.getByRole("button", { name: "t:connectionsTest" })).not.toBeDisabled();

    fireEvent.change(screen.getByLabelText("t:connectionsBaseUrl"), {
      target: { value: "https://changed.example.test/v1" },
    });

    // Testing the unsaved value would validate a connection that does not
    // exist yet, so the button is blocked WITH a reason.
    expect(screen.getByRole("button", { name: "t:connectionsTest" })).toBeDisabled();
    expect(screen.getByText("t:connectionsSaveFirst")).toBeVisible();
  });

  it("adds a model by hand through a full-definition PUT", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // The manual add form opens from the 添加模型 button in the 模型列表 header.
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
    const idInput = screen.getByLabelText("t:connectionsManualModel") as HTMLInputElement;
    const confirmButton = screen.getByRole("button", { name: "t:connectionsModelConfirmAdd" });
    // Nothing to add yet — the confirm button says so by being disabled, not
    // by silently writing an empty model.
    expect(confirmButton).toBeDisabled();

    fireEvent.change(idInput, { target: { value: "  doubao-seed-1-6-flash  " } });
    fireEvent.change(screen.getByLabelText("t:connectionsManualModelName"), {
      target: { value: "Doubao Flash" },
    });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({ method: "PUT" }),
      );
    });
    const putCall = apiMock.mock.calls.find(
      ([path, init]) =>
        path === "/api/me/providers/personal_a" &&
        (init as { method?: string } | undefined)?.method === "PUT",
    );
    const body = (
      putCall?.[1] as {
        json: {
          expectedRevision: number;
          definition: {
            capabilities: string[];
            transport: string;
            models: { kind: string; modelName: string; name: string }[];
          };
        };
      }
    ).json;
    // The edit names the revision it read (optimistic lock) and sends the FULL
    // definition, with the id trimmed and the display name attached.
    expect(body.expectedRevision).toBe(1);
    expect(body.definition.capabilities).toEqual(["text"]);
    expect(body.definition.transport).toBe("openai_compatible");
    expect(body.definition.models).toEqual([
      { kind: "text", modelName: "doubao-seed-1-6", name: "Doubao Seed" },
      { kind: "text", modelName: "doubao-seed-1-6-flash", name: "Doubao Flash" },
    ]);
  });

  it("explains a duplicate model instead of writing a rejected definition", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
    fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
      target: { value: "doubao-seed-1-6" },
    });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsModelConfirmAdd" }));

    expect(screen.getByText("t:connectionsModelAlreadyAdded")).toBeVisible();
    expect(mocks.api).not.toHaveBeenCalledWith(
      "/api/me/providers/personal_a",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("removes a declared model through the same definition PUT", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(
      screen.getByRole("button", { name: "t:connectionsModelRemove doubao-seed-1-6" }),
    );

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({ method: "PUT" }),
      );
    });
    const putCall = apiMock.mock.calls.find(
      ([path, init]) =>
        path === "/api/me/providers/personal_a" &&
        (init as { method?: string } | undefined)?.method === "PUT",
    );
    expect(
      (putCall?.[1] as { json: { definition: { models: unknown[] } } }).json.definition.models,
    ).toEqual([]);
  });

  it("blocks the switch of a connection's only enabled model", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // An empty whitelist means "all enabled", and with one declared model the
    // switch cannot go off — an empty list would flip the meaning back.
    expect(
      screen.getByRole("switch", { name: "t:connectionsModelDisable doubao-seed-1-6" }),
    ).toBeDisabled();
  });

  it("toggles a model's enabled state through a config-only PUT", async () => {
    const fixture = response({
      providers: [
        {
          id: "personal_a",
          name: "火山 自定义接口",
          description: "",
          transport: "openai_compatible",
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL", required: true },
            { key: "apiKey", type: "password", label: "API Key", required: false },
          ],
          endpoints: {
            submitPath: "",
            pollPath: "",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          },
          models: [
            { kind: "text", modelName: "doubao-seed-1-6", name: "Doubao Seed" },
            { kind: "text", modelName: "doubao-seed-1-6-flash", name: "Doubao Flash" },
          ],
        },
        { id: "personal_video", name: "我的视频服务", description: "" },
        { id: "personal_draft", name: "草稿连接", description: "" },
      ],
      definitions: [
        definition({
          id: "personal_a",
          name: "火山 自定义接口",
          transport: "openai_compatible",
          modelsByKind: { text: ["doubao-seed-1-6", "doubao-seed-1-6-flash"] },
        }),
        VIDEO_DEF,
        DRAFT_DEF,
      ],
      configs: [
        {
          providerId: "personal_a",
          enabled: true,
          setKeys: ["apiKey"],
          inputValues: { baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3" },
          lastTestOk: null,
          enabledModels: ["doubao-seed-1-6"],
        },
      ],
    });
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // The whitelisted model is the only one enabled, so ITS switch is blocked…
    expect(
      screen.getByRole("switch", { name: "t:connectionsModelDisable doubao-seed-1-6" }),
    ).toBeDisabled();
    // …and the unlisted model's switch turns it on by writing the whitelist.
    fireEvent.click(
      screen.getByRole("switch", { name: "t:connectionsModelEnable doubao-seed-1-6-flash" }),
    );

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({ method: "PUT" }),
      );
    });
    const putCall = apiMock.mock.calls.find(
      ([path, init]) =>
        path === "/api/me/providers/personal_a" &&
        (init as { method?: string } | undefined)?.method === "PUT",
    );
    // No definition rides along — a pure connection change needs no revision.
    expect(putCall?.[1] as { json: unknown }).toMatchObject({
      json: { enabledModels: ["doubao-seed-1-6", "doubao-seed-1-6-flash"] },
    });
  });

  it("renames a declared model through the edit form's definition PUT", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsModelEdit doubao-seed-1-6" }));

    fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
      target: { value: "doubao-seed-2-0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsModelSave" }));

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({ method: "PUT" }),
      );
    });
    const putCall = apiMock.mock.calls.find(
      ([path, init]) =>
        path === "/api/me/providers/personal_a" &&
        (init as { method?: string } | undefined)?.method === "PUT",
    );
    const body = (
      putCall?.[1] as {
        json: { expectedRevision: number; definition: { models: unknown[] } };
      }
    ).json;
    expect(body.expectedRevision).toBe(1);
    // The rename keeps the display name and stays inside the full definition.
    expect(body.definition.models).toEqual([
      { kind: "text", modelName: "doubao-seed-2-0", name: "Doubao Seed" },
    ]);
  });

  it("runs a per-model link test and renders the verdict on the row", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockImplementation((path: string) =>
      typeof path === "string" && path.includes("/models?")
        ? Promise.resolve({ models: [{ modelName: "doubao-seed-1-6" }] })
        : Promise.resolve(fixture),
    );
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(
      screen.getByRole("button", { name: "t:connectionsModelLinkTest doubao-seed-1-6" }),
    );

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a/models?kind=text&refresh=1",
      );
    });
    await waitFor(() => {
      expect(screen.getByText("t:connectionsModelTestOk")).toBeVisible();
    });
  });
});

describe("loading and error branches (D-009)", () => {
  it("renders a loading skeleton, never a blank panel", () => {
    mocks.queryState.data = undefined;
    mocks.queryState.isLoading = true;
    const { container } = render(<ClassifiedConnections />);
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("renders a retry affordance on failure and calls refetch", () => {
    mocks.queryState.data = undefined;
    mocks.queryState.isLoading = false;
    mocks.queryState.isError = true;
    render(<ClassifiedConnections />);

    expect(screen.getByText("t:connectionsLoadFailed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsRetry" }));
    expect(mocks.queryState.refetch).toHaveBeenCalled();
  });
});
