import { COMMERCE_STRINGS } from "@/lib/i18n/commerce";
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
  invalidateQueries: vi.fn(),
  queryState: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  mutationState: { isPending: false, isError: false, error: undefined as unknown },
}));

vi.mock("@/lib/api", () => ({ api: mocks.api }));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  useQuery: (options: { queryKey?: unknown[]; queryFn?: () => unknown }) => {
    // Run the component's own queryFn so switching scope really re-requests
    // the other endpoint — otherwise a scope switch would look inert here.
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
  }),
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    locale: "zh",
    setLocale: vi.fn(),
    // Key-echoing `t` proves the RIGHT key is requested. The two interpolation
    // templates the component substitutes into keep their placeholders so the
    // rendered result still shows the real count/category values.
    t: new Proxy(
      {
        connectionsModelCount: "{count} 个{kind}模型",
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
  mocks.invalidateQueries.mockReset();
  mocks.api.mockResolvedValue(response());
  mocks.queryState.data = response();
  mocks.queryState.isLoading = false;
  mocks.queryState.isError = false;
  mocks.mutationState.isPending = false;
  mocks.mutationState.isError = false;
});

afterEach(cleanup);

describe("category tabs render and switch (D-001/D-002)", () => {
  it("renders all four category tabs and shows only the text category's connections", () => {
    render(<ClassifiedConnections isAdmin={false} />);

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
    render(<ClassifiedConnections isAdmin={false} />);

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));

    expect(screen.getByRole("tab", { name: /t:connectionKind_video/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("我的视频服务")).toBeVisible();
    expect(screen.queryByText("我的文本服务")).not.toBeInTheDocument();
  });

  it("shows the TTS synthesis hint only on the speech tab", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    expect(screen.queryByText("t:connectionsTabHint")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_tts/ }));
    expect(screen.getByText("t:connectionsTabHint")).toBeVisible();
  });
});

describe("card state is rendered as three separate textual labels (D-001)", () => {
  it("renders configured / enabled / test-result independently, never colour-only", () => {
    render(<ClassifiedConnections isAdmin={false} />);

    // The configured+enabled connection shows all three state texts.
    expect(screen.getAllByText("t:connectionsStatusConfigured").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:enabled").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:connectionsTestOk").length).toBeGreaterThan(0);
    // An unconfigured one shows the not-configured label and an untested state.
    expect(screen.getAllByText("t:connectionsStatusNotConfigured").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:connectionsUntested").length).toBeGreaterThan(0);
  });

  it("shows only the credential-free host, never a key", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    expect(screen.getByText("a.example.test")).toBeVisible();
    expect(document.body.textContent).not.toContain("alice-secret-key");
  });

  it("marks a declared-but-modelless connection as a draft instead of a model count", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    expect(screen.getByText("t:connectionsDraftBadge")).toBeVisible();
  });

  it("counts the current category on a configured card", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    // The component interpolates {count}/{kind} itself, so the rendered text
    // carries the real values rather than the raw template.
    expect(screen.getByText("1 个t:connectionKind_text模型")).toBeVisible();
  });
});

describe("search and status filter (D-001/D-009)", () => {
  it("filters by search term and restores the category when cleared", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    const search = screen.getByPlaceholderText("t:connectionsSearchPlaceholder");

    fireEvent.change(search, { target: { value: "视频" } });
    // A video-matching term must not surface the video row from the text tab.
    expect(screen.queryByText("我的视频服务")).not.toBeInTheDocument();
    expect(screen.getByText("t:connectionsSearchEmpty")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /t:connectionsSearchClear/ }));
    expect(screen.getByText("我的文本服务")).toBeVisible();
    expect(screen.getByText("草稿连接")).toBeVisible();
  });

  it("filters by status and keeps the current category", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    const status = screen.getByLabelText("t:connectionsFilterAll");

    fireEvent.change(status, { target: { value: "configured" } });
    // Only the configured text connection survives; the unconfigured draft does not.
    expect(screen.getByText("我的文本服务")).toBeVisible();
    expect(screen.queryByText("草稿连接")).not.toBeInTheDocument();
  });

  it("renders the empty-category message when a category has no connections", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_tts/ }));
    expect(screen.getByText("t:connectionsEmptyKind")).toBeVisible();
  });
});

describe("scope switch is admin-only (D-001/D-004)", () => {
  it("hides the scope control from an ordinary user", () => {
    render(<ClassifiedConnections isAdmin={false} />);
    // The scope LABEL is the tell: a user with one scope must not be offered a
    // choice. (The title text itself always renders.)
    expect(screen.queryByText(COMMERCE_STRINGS.scopeLabel.zh)).not.toBeInTheDocument();
    expect(screen.queryByText(COMMERCE_STRINGS.scopeSystem.zh)).not.toBeInTheDocument();
    // The add button still exists — a user manages their own connections.
    expect(screen.getByRole("button", { name: "t:connectionsAdd" })).toBeVisible();
  });

  it("shows the personal/official switch to an admin and re-queries on switch", async () => {
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockImplementation((path: string) =>
      Promise.resolve(path === "/api/providers" ? response({ configs: [] }) : response()),
    );
    render(<ClassifiedConnections isAdmin />);

    expect(screen.getByRole("button", { name: COMMERCE_STRINGS.scopePersonal.zh })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: COMMERCE_STRINGS.scopeSystem.zh }));

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith("/api/providers");
    });
  });
});

describe("expand, edit and delete (D-003/D-006)", () => {
  it("expands a built-in-free personal card and offers delete, then calls DELETE", async () => {
    render(<ClassifiedConnections isAdmin={false} />);

    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    // The per-category model editor is mounted for the expanded connection.
    expect(screen.getByTestId("connection-models-personal_a")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "t:connectionsDelete" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/personal_a", { method: "DELETE" });
    });
  });

  it("toggles the provider-wide enable switch through PUT and invalidates the views", async () => {
    render(<ClassifiedConnections isAdmin={false} />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    const toggle = screen.getByRole("checkbox");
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

describe("add drawer (D-003)", () => {
  it("opens with the current category preselected and saves a legal draft as DISABLED", async () => {
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    render(<ClassifiedConnections isAdmin={false} />);
    // Open from the VIDEO category — the drawer must inherit that context.
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));

    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });
    // The protocol list is filtered by the video category.
    const protocol = within(drawer).getByRole("combobox");
    expect(within(protocol).queryByRole("option", { name: "openai_compatible" })).toBeNull();
    expect(within(protocol).getByRole("option", { name: "comfyui" })).toBeInTheDocument();

    // Save stays disabled until the draft is legal, with no silent inertness.
    const save = within(drawer).getByRole("button", { name: "t:connectionsSave" });
    expect(save).toBeDisabled();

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

    await waitFor(() => expect(save).not.toBeDisabled());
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
          definition: { name: string; capabilities: string[] };
          inputValues: Record<string, string>;
          enabled: boolean;
        };
      }
    ).json;
    // Each field landed where it belongs, the category was inherited, and the
    // connection is saved DISABLED (no auto-test / auto-billing).
    expect(body.definition.name).toBe("新视频连接");
    expect(body.definition.capabilities).toEqual(["video"]);
    expect(body.inputValues.baseUrl).toBe("https://new.example.test/v1");
    expect(body.inputValues.apiKey).toBe("new-secret");
    expect(body.enabled).toBe(false);
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("closes the drawer on cancel without sending anything", () => {
    render(<ClassifiedConnections isAdmin={false} />);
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

describe("loading and error branches (D-009)", () => {
  it("renders a loading skeleton, never a blank panel", () => {
    mocks.queryState.data = undefined;
    mocks.queryState.isLoading = true;
    const { container } = render(<ClassifiedConnections isAdmin={false} />);
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("renders a retry affordance on failure and calls refetch", () => {
    mocks.queryState.data = undefined;
    mocks.queryState.isLoading = false;
    mocks.queryState.isError = true;
    render(<ClassifiedConnections isAdmin={false} />);

    expect(screen.getByText("t:connectionsLoadFailed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsRetry" }));
    expect(mocks.queryState.refetch).toHaveBeenCalled();
  });
});
