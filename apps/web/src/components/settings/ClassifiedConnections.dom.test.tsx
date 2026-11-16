import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

/**
 * T-E01-F01-007（DOM 层）：验证分类连接视图真的渲染出来、并且真的响应操作。
 *
 * `apiConnectionsModel.test.ts` 证明派生结果正确；本文件证明组件确实接上了它。
 * 这个区分是必要的：一个没人调用的正确纯函数，放到界面上依然是坏的。
 * 这里全部走真实 DOM：点标签页、在搜索框里输入、打开抽屉、提交保存。
 *
 * 范围说明：这是 jsdom 的 DOM 交互测试，不是真实浏览器验收：布局、像素溢出、
 * 真实键盘遍历都验证不了——T-E01-F01-008 仍把浏览器证据记为未取得。
 */

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  requestJson: vi.fn(),
  invalidateQueries: vi.fn(),
  locale: "zh" as Locale,
  useDictionary: false,
  queryState: {
    data: undefined as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  // 「默认绑定」查询（["model-defaults"]）的数据与连接列表形状不同，单独一份状态，
  // PersonalConnectionModels 用它判断「当前默认」并决定改名/删除后要不要清掉悬空绑定。
  defaultsState: {
    data: undefined as unknown,
  },
  // 模型长度元数据查询（["connection-model-metadata", …]）同样单独一份状态：它的返回是
  // `{ metadata }`，与连接列表形状不同，混用会让回填断言看不出到底是哪条链路生效。
  metadataState: {
    data: undefined as unknown,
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
  // 「拉取模型」按钮的转圈状态来自这里；DOM 测试从不触发拉取，
  // 所以恒定返回 0（idle）就够用。
  useIsFetching: () => 0,
  useQuery: (options: { queryKey?: unknown[]; queryFn?: () => unknown }) => {
    // 默认绑定查询用独立状态，不执行它的 queryFn（数据形状与连接列表不同）。
    if (options.queryKey?.[0] === "model-defaults") {
      return {
        data: mocks.defaultsState.data,
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    }
    // 模型长度元数据查询：仍执行 queryFn（这样能观察到组件发出的那一次 `?metadata=` 请求），
    // 但数据取独立状态，回填断言因此只可能来自这条链路。
    if (options.queryKey?.[0] === "connection-model-metadata") {
      void Promise.resolve(options.queryFn?.()).catch(() => undefined);
      return {
        data: mocks.metadataState.data,
        isFetching: false,
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    }
    // 真的执行组件自己的 queryFn，这样带 scope 槽位的 query key 会去请求个人端点；
    // 否则接线错误只会表现成空列表，而不是一条失败的用例。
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
    // 足够还原 react-query 的替身：先跑 mutationFn，再派发组件自己的
    // onSuccess/onError。少了这一步，组件做的缓存失效就观察不到，
    // 测试也分不清「接好了」和「悄无声息什么都没做」。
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
    locale: mocks.locale,
    setLocale: vi.fn(),
    // 回显 key 的 `t` 能证明请求的是正确的 key；下面那条校验消息保留真实文案，
    // 失败时能直接读出内容。
    t: mocks.useDictionary
      ? DICTIONARIES[mocks.locale]
      : new Proxy(
          {
            connectionsDraftReason_name_required: "请填写显示名称。",
          },
          {
            get: (target: Record<string, string>, key: string) => target[key] ?? `t:${key}`,
          },
        ),
  }),
}));

// 完整的模型编辑器由它自己的测试覆盖；这里只需要在 DOM 里可区分即可。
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
  mocks.locale = "zh";
  mocks.useDictionary = false;
  mocks.api.mockReset();
  mocks.requestJson.mockReset();
  mocks.invalidateQueries.mockReset();
  mocks.api.mockResolvedValue(response());
  // 默认删除成功；被占用的场景在各用例里单独覆盖。
  mocks.requestJson.mockResolvedValue({ ok: true, data: null });
  mocks.queryState.data = response();
  mocks.queryState.isLoading = false;
  mocks.queryState.isError = false;
  mocks.defaultsState.data = undefined;
  mocks.metadataState.data = undefined;
  mocks.mutationState.isPending = false;
  mocks.mutationState.isError = false;
  mocks.mutationState.data = undefined;
});

afterEach(cleanup);

describe("category tabs render and switch (D-001/D-002)", () => {
  it("分类导航支持方向键循环与 Home/End，并保留单一键盘入口", () => {
    render(<ClassifiedConnections />);
    const text = screen.getByRole("tab", { name: /t:connectionKind_text/ });
    text.focus();
    fireEvent.keyDown(text, { key: "ArrowLeft" });
    const speech = screen.getByRole("tab", { name: /t:connectionKind_transcription/ });
    expect(speech).toHaveFocus();
    expect(speech).toHaveAttribute("aria-selected", "true");
    expect(text).toHaveAttribute("tabindex", "-1");
    fireEvent.keyDown(speech, { key: "Home" });
    expect(text).toHaveFocus();
    fireEvent.keyDown(text, { key: "ArrowRight" });
    const image = screen.getByRole("tab", { name: /t:connectionKind_image/ });
    expect(image).toHaveFocus();
    fireEvent.keyDown(image, { key: "End" });
    expect(speech).toHaveFocus();
  });

  it("renders all five category tabs and shows only the text category's connections", () => {
    render(<ClassifiedConnections />);

    for (const key of ["text", "image", "video", "tts", "transcription"]) {
      expect(
        screen.getByRole("tab", { name: new RegExp(`t:connectionKind_${key}`) }),
      ).toBeVisible();
    }
    // 文本是默认分类。
    expect(screen.getByRole("tab", { name: /t:connectionKind_text/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText("我的文本服务")).toBeVisible();
    // 视频连接不得出现在文本分类页。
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
    expect(screen.queryByText("t:connectionsTabHintTranscription")).not.toBeInTheDocument();
  });

  it("shows the speech recognition hint only on the recognition tab", () => {
    render(<ClassifiedConnections />);
    expect(screen.queryByText("t:connectionsTabHintTranscription")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_transcription/ }));
    expect(screen.getByText("t:connectionsTabHintTranscription")).toBeVisible();
    expect(screen.queryByText("t:connectionsTabHint")).not.toBeInTheDocument();
  });
});

describe("card state is rendered as separate textual labels (D-001)", () => {
  it("renders configured / enabled / link state independently, never colour-only", () => {
    render(<ClassifiedConnections />);

    // 已配置且已启用的连接，前两个状态文字都要出现。
    expect(screen.getAllByText("t:connectionsStatusConfigured").length).toBeGreaterThan(0);
    expect(screen.getAllByText("t:enabled").length).toBeGreaterThan(0);
    // 第三个标签由本会话的模型行链接测试推导：fixture 里一条都没测过，所以是未测试。
    // 它只渲染在个人连接上（内置连接没有模型行链接测试）。
    expect(screen.getAllByText("t:connectionsUntested").length).toBeGreaterThan(0);
    // 未配置的连接显示未配置标签。
    expect(screen.getAllByText("t:connectionsStatusNotConfigured").length).toBeGreaterThan(0);
  });

  it("renders neither the host nor the key on the row", () => {
    render(<ClassifiedConnections />);
    // 行内也不再显示不含凭证的 host 标签：现在一行只有名称加状态标签。
    expect(screen.queryByText("a.example.test")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("alice-secret-key");
  });

  it("no longer renders a declared-model count or draft badge on the row", () => {
    render(<ClassifiedConnections />);
    // 行内的模型计数与「待添加模型」徽标都已去掉：展开面板本来就列出已声明的模型，
    // 一行到状态标签为止。
    expect(screen.queryByText("t:connectionsDraftBadge")).not.toBeInTheDocument();
    expect(screen.queryByText(/个t:connectionKind_text模型/)).not.toBeInTheDocument();
  });
});

/**
 * 2026-10-12 反馈：MiniMax 的两条连接（文本 / 视频）在主标题上分不清。
 * 行头的类别徽标是「这条连接服务哪个模态」的显式标记。
 */
describe("connection kind badge on the row header (2026-10-12)", () => {
  it("marks a single-kind connection with its own category name", () => {
    render(<ClassifiedConnections />);
    const textCard = screen.getByText("我的文本服务").closest(".connection-card");
    if (!textCard) throw new Error("text_card_missing");
    expect(within(textCard as HTMLElement).getByText("t:connectionKind_text")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    const videoCard = screen.getByText("我的视频服务").closest(".connection-card");
    if (!videoCard) throw new Error("video_card_missing");
    expect(within(videoCard as HTMLElement).getByText("t:connectionKind_video")).toBeVisible();
    // 视频页签里只有视频连接，所以徽标只出现一次（页签同名不算，只数连接卡片内的）；
    // 文本徽标不得漏进来。
    const badges = (label: string) =>
      screen.getAllByText(label).filter((node) => node.closest(".connection-card"));
    expect(badges("t:connectionKind_video")).toHaveLength(1);
    expect(badges("t:connectionKind_text")).toHaveLength(0);
  });

  it("never guesses a single label for a connection that serves several kinds", () => {
    const multi = definition({
      id: "personal_multi",
      name: "多模态连接",
      capabilities: ["text", "video"],
      offeredKindList: ["text", "video"],
      modelsByKind: { text: ["m1"], video: ["v1"] },
      requestId: "req-m",
    });
    const data = response({
      providers: [
        { id: "personal_multi", name: "多模态连接", description: "" },
        { id: "personal_a", name: "我的文本服务", description: "" },
      ],
      definitions: [multi, TEXT_DEF],
      configs: [],
    });
    mocks.api.mockResolvedValue(data);
    mocks.queryState.data = data;
    render(<ClassifiedConnections />);
    const card = screen.getByText("多模态连接").closest(".connection-card");
    if (!card) throw new Error("multi_card_missing");
    // 一个词表达不了它服务什么，硬挑一个等于说谎：两种徽标都不出现。
    expect(
      within(card as HTMLElement).queryByText("t:connectionKind_text"),
    ).not.toBeInTheDocument();
    expect(
      within(card as HTMLElement).queryByText("t:connectionKind_video"),
    ).not.toBeInTheDocument();
    // 正对照：同一次渲染里单类别连接照样有徽标，所以上面两条不是因为徽标根本没渲染而空转通过。
    const singleCard = screen.getByText("我的文本服务").closest(".connection-card");
    if (!singleCard) throw new Error("text_card_missing");
    expect(within(singleCard as HTMLElement).getByText("t:connectionKind_text")).toBeVisible();
  });
});

describe("search and status filter (D-001/D-009)", () => {
  it("filters by search term and restores the category when cleared", () => {
    render(<ClassifiedConnections />);
    const search = screen.getByPlaceholderText("t:connectionsSearchPlaceholder");

    fireEvent.change(search, { target: { value: "视频" } });
    // 命中视频的关键词不得把视频行从文本分类里带出来。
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
    // 只剩已配置的文本连接；未配置的草稿连接被过滤掉。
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
    // 所有人（含 admin）只管理一个范围，所以不得出现范围控件。（用精确匹配：
    // 计费提示句里也含「个人」「官方」，但那不是范围标签。）
    expect(screen.queryByText("管理范围")).not.toBeInTheDocument();
    expect(screen.queryByText("个人")).not.toBeInTheDocument();
    expect(screen.queryByText("官方")).not.toBeInTheDocument();
    // 新增按钮仍在：每个用户都管理自己的连接。
    expect(screen.getByRole("button", { name: "t:connectionsAdd" })).toBeVisible();
  });
});

describe("expand, edit and delete (D-003/D-006)", () => {
  it.each(["zh", "en", "ja"] as const)(
    "regression: %s删除错误显示本地化失败提示（2026-10-05）",
    async (locale) => {
      mocks.locale = locale;
      mocks.useDictionary = true;
      mocks.requestJson.mockResolvedValue({ ok: false, failure: { status: 0, body: null } });
      mocks.mutationState.isError = true;
      const t = DICTIONARIES[locale];
      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: t.connectionsDelete })[0]!);
      fireEvent.click(await screen.findByRole("button", { name: t.confirmAction }));
      await waitFor(() => expect(screen.getByText(t.connectionsDeleteFailed)).toBeVisible());
      expect(screen.queryByText(t.connectionsDeleteBlocked)).not.toBeInTheDocument();
    },
  );

  // 回归来源：docs/fixlog/2026-10-05-personal-model-delete.md。
  it("regression: 删除204成功后收起卡片并刷新目录（2026-10-05）", async () => {
    const { requestJson } = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
    mocks.requestJson.mockImplementation(requestJson);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsDelete" })[0]!);
      fireEvent.click(await screen.findByRole("button", { name: "t:confirmAction" }));
      await waitFor(() => {
        expect(mocks.invalidateQueries).toHaveBeenCalledWith({
          queryKey: ["connections-classified", "user"],
        });
        expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["me-catalog"] });
        // 回归来源：docs/fixlog/2026-10-07-home-connected-models.md。
        expect(mocks.invalidateQueries).toHaveBeenCalledWith({
          queryKey: ["creationModelCatalog"],
        });
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({ method: "DELETE" }),
      );
      expect(screen.queryByText("t:connectionsDeleteBlocked")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "t:connectionsSave" })).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([404, 0, 500])(
    "regression: 删除失败%s不能误报为存在引用（2026-10-05）",
    async (status) => {
      mocks.requestJson.mockResolvedValue({
        ok: false,
        failure: { status, body: status === 404 ? { error: "unknown_provider" } : null },
      });
      mocks.mutationState.isError = true;
      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsDelete" })[0]!);
      fireEvent.click(await screen.findByRole("button", { name: "t:confirmAction" }));
      await waitFor(() => expect(screen.getByText("t:connectionsDeleteFailed")).toBeVisible());
      expect(screen.queryByText("t:connectionsDeleteBlocked")).not.toBeInTheDocument();
    },
  );

  it("expands a personal card, confirms the delete, then calls DELETE", async () => {
    render(<ClassifiedConnections />);

    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    // 个人连接通过「已声明的模型」编辑；发现模型列表只在内置预设上出现（D-003）。
    expect(screen.getByRole("button", { name: "t:connectionsAddModel" })).toBeVisible();
    expect(screen.queryByTestId("connection-models-personal_a")).not.toBeInTheDocument();

    // 删除会移除已存的密钥，所以第一次点击只打开确认框：用户确认前不得发出 DELETE。
    // [0] 是第一行的垃圾桶图标。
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
    // useMutation 替身暴露的是静态 isError：只有它为真时组件才渲染 mutation 错误分支，
    // 所以必须提前置位（下面 onError 的派发仍会真实经过替身执行）。
    mocks.mutationState.isError = true;
    render(<ClassifiedConnections />);
    // 从「收起状态」行的垃圾桶图标删除：409 返回后该行会自己展开，
    // 让面板里的引用摘要显示出来，而不是把失败悄悄吞掉。
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsDelete" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "t:confirmAction" }));

    await waitFor(() => {
      expect(screen.getByText("t:connectionsDeleteBlocked")).toBeVisible();
    });
    // 409 摘要按具名引用渲染，而不是一句笼统的「占用中」。
    expect(screen.getByText("t:connectionRef_default_model：text")).toBeVisible();
    expect(screen.getByText("t:connectionRef_active_task：story_bible_generation")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "t:connectionRef_active_task：story_bible_generation" }),
    ).toHaveAttribute("href", "/p/prj_a/tasks");
  });

  it("toggles the provider-wide enable switch through PUT and invalidates the views", async () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // 现在每张卡片的行头都带自己的启用勾选框；[0] 是第一张（已配置）卡片的。
    const toggle = screen.getAllByRole("checkbox")[0]!;
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/personal_a", {
        method: "PUT",
        json: { enabled: false },
      });
    });
    await waitFor(() =>
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["creationModelCatalog"] }),
    );
  });
});

describe("row-header enable toggle failure feedback", () => {
  it("expands the collapsed row so the save-failure message becomes visible", async () => {
    const fixture = response();
    mocks.api.mockImplementation((path: string, init?: { method?: string }) =>
      (init as { method?: string } | undefined)?.method === "PUT"
        ? Promise.reject(new Error("request_failed_500"))
        : Promise.resolve(fixture),
    );
    mocks.queryState.data = fixture;
    // useMutation 替身暴露的是静态 isError；提前置位，面板页脚的错误分支才可能渲染。
    mocks.mutationState.isError = true;

    render(<ClassifiedConnections />);
    // 折叠行上看不到保存失败提示。
    expect(screen.queryByText("t:connectionsSaveKeepDraft")).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("checkbox")[0]!);

    // 保存失败后行自动展开，错误条显形——而不是把失败悄悄吞掉。
    await waitFor(() => {
      expect(screen.getByText("t:connectionsSaveKeepDraft")).toBeVisible();
    });
  });
});

describe("add drawer (D-003, direct custom-endpoint form)", () => {
  // 回归来源：docs/fixlog/2026-10-01-media-connections.md。
  it.each(["image", "video", "tts"])(
    "regression: %s 接入保存可编辑的媒体路径（2026-10-01）",
    async (kind) => {
      render(<ClassifiedConnections />);
      fireEvent.click(screen.getByRole("tab", { name: new RegExp(`t:connectionKind_${kind}`) }));
      fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));
      const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });
      const field = (key: string) => within(drawer).getByLabelText(`t:${key}`);
      expect(field("connectionsSubmitPath")).toHaveValue(
        kind === "image"
          ? "/images/generations"
          : kind === "video"
            ? "/videos/generations"
            : "/audio/speech",
      );
      fireEvent.change(field("connectionsDisplayName"), { target: { value: "媒体服务" } });
      fireEvent.change(field("connectionsBaseUrl"), { target: { value: "https://media.test/v1" } });
      if (kind !== "tts")
        fireEvent.change(field("connectionsApiKey"), { target: { value: "fixture-key" } });
      fireEvent.change(field("connectionsManualModel"), { target: { value: "media-1" } });
      fireEvent.change(field("connectionsSubmitPath"), { target: { value: "/custom/generate" } });
      if (kind === "video")
        fireEvent.change(field("connectionsPollPath"), { target: { value: "/custom/{id}" } });
      fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));
      await waitFor(() =>
        expect(mocks.api).toHaveBeenCalledWith(
          "/api/me/providers",
          expect.objectContaining({
            method: "POST",
            json: expect.objectContaining({
              definition: expect.objectContaining({
                endpoints: expect.objectContaining({
                  submitPath: "/custom/generate",
                  ...(kind === "video" ? { pollPath: "/custom/{id}" } : {}),
                }),
              }),
            }),
          }),
        ),
      );
    },
  );
  it("本地 ComfyUI 不填写可选密钥也能保存，切换协议会换正确默认值", async () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));
    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });
    fireEvent.change(within(drawer).getByRole("combobox"), { target: { value: "vidu_video" } });
    expect(within(drawer).getByLabelText("t:connectionsAuthPrefix")).toHaveValue("Token ");
    fireEvent.change(within(drawer).getByRole("combobox"), { target: { value: "comfyui" } });
    expect(within(drawer).getByLabelText("t:connectionsSubmitPath")).toHaveValue("/prompt");
    for (const [label, value] of [
      ["connectionsDisplayName", "本地"],
      ["connectionsBaseUrl", "http://localhost:8188"],
      ["connectionsManualModel", "workflow-1"],
    ])
      fireEvent.change(within(drawer).getByLabelText(`t:${label}`), { target: { value } });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/me/providers",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });
  it("opens the custom-endpoint form directly and saves a legal draft as DISABLED", async () => {
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    render(<ClassifiedConnections />);
    // 从视频分类打开：抽屉必须继承这个上下文。
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));

    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });

    // 抽屉直接打开表单，没有模板选择这一步。协议列表按视频分类过滤，
    // 显示的是本地化后的协议名，不是原始 transport id。
    const protocol = within(drawer).getByRole("combobox");
    expect(
      within(protocol).queryByRole("option", { name: "t:connectionsTransport_openai_compatible" }),
    ).toBeNull();
    expect(
      within(protocol).getByRole("option", { name: "t:connectionsTransport_comfyui" }),
    ).toBeInTheDocument();

    // 保存始终可点：草稿不完整时由右下角校验提示作答，而不是把按钮变成哑的。
    const save = within(drawer).getByRole("button", { name: "t:connectionsSave" });
    expect(save).toBeEnabled();

    // 按各自的 label 定位字段：用位置选择器会填错框，草稿看起来却依然「合法」。
    fireEvent.change(within(drawer).getByLabelText("t:connectionsDisplayName"), {
      target: { value: "新视频连接" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsBaseUrl"), {
      target: { value: "https://new.example.test/v1" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsApiKey"), {
      target: { value: "new-secret" },
    });
    // 模型列表是每个模型一个单行输入：第一行由抽屉预填，点「添加模型」再加一行。
    // 保存时会去掉首尾空白并去重。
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
    // 多个裸 GET 会命中同一路径，所以要专门匹配 POST。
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
    // 每个字段都落到该去的位置，分类被继承，模型行去掉空白并去重，
    // 连接以「禁用」状态保存（不自动测试、不自动计费）。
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
    // 全部为空：四条必填要求在同一条提示里点名。
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));

    const toast = screen.getByRole("alert");
    // i18n 替身只让这一条保留真实文案（见 provider 的 mock），其余都回显 key。
    expect(toast.textContent).toContain("请填写显示名称。");
    expect(toast.textContent).toContain("t:connectionsDraftReason_base_url_required");
    // API key 按输入声明为可选（本地网关无 key），不再出现在缺项提示里（F-003）。
    expect(toast.textContent).not.toContain("t:connectionsDraftReason_api_key_required");
    expect(toast.textContent).toContain("t:connectionsDraftReason_model_required");
    // 这条提示是淡出的校验浮层，不是保存失败通知。
    expect(toast).toHaveClass("validation-toast");
    // 非法草稿不会发到 API。
    expect(apiMock).not.toHaveBeenCalledWith("/api/me/providers", expect.anything());

    // 补全后再保存，提示随请求发出而消失。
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

  it("asks for confirmation before discarding a non-empty draft through the cancel path", async () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));
    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });

    // 草稿非空时点取消：先弹确认，抽屉不直接关闭。
    fireEvent.change(within(drawer).getByLabelText("t:connectionsDisplayName"), {
      target: { value: "未保存的连接" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsCancel" }));
    expect(screen.getByText("t:connectionsDrawerDiscardConfirm")).toBeVisible();
    expect(screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" })).toBeInTheDocument();

    // 在确认框里点取消（遮罩与取消按钮同名，任一出口都判否）→ 抽屉保留，草稿原样还在。
    fireEvent.click(screen.getAllByRole("button", { name: "t:cancel" })[0]!);
    expect(screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" })).toBeInTheDocument();
    expect(
      within(drawer).getByLabelText("t:connectionsDisplayName") as HTMLInputElement,
    ).toHaveValue("未保存的连接");

    // 再点取消并确认放弃 → 抽屉才真正关闭，且什么都没发出去。
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsCancel" }));
    fireEvent.click(screen.getByRole("button", { name: "t:confirmAction" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "t:connectionsDrawerTitle" }),
      ).not.toBeInTheDocument();
    });
    expect(mocks.api).not.toHaveBeenCalledWith("/api/me/providers", expect.anything());
  });
});

describe("manage panel credentials (URL/key form)", () => {
  // 一个已配置的内置预设，按常见方式声明了 baseUrl + apiKey 两个输入。
  // 它排在最前（已配置的排在内置项之前），所以第一个管理按钮打开的
  // 就是它的展开面板。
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
    // URL 原样回显；已保存的密钥只显示掩码。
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
    // 官方端点随定义下发的云预设：只有 API key 面向用户，所以 URL 字段不得渲染，
    // 提交里也不得带上过期或空的 baseUrl。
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

describe("内置本地供应商：Base URL 预填与 key 可选（F-002 / F-003）", () => {
  const localFixture = () =>
    response({
      providers: [
        {
          id: "lmstudio",
          name: "LM Studio",
          description: "",
          transport: "openai_compatible",
          endpoints: { baseUrl: "http://127.0.0.1:1234/v1" },
          inputs: [
            { key: "baseUrl", type: "url", label: "Base URL", required: true },
            { key: "apiKey", type: "password", label: "API Key", required: false },
          ],
        },
      ],
      definitions: [definition({ id: "lmstudio", name: "LM Studio", origin: "builtin" })],
      configs: [],
    });

  it("无用户值时以内置 endpoints.baseUrl 作 placeholder，留空保存提交默认值", async () => {
    const fixture = localFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    const url = screen.getByLabelText("t:connectionsBaseUrl") as HTMLInputElement;
    expect(url.value).toBe("");
    expect(url.placeholder).toBe("http://127.0.0.1:1234/v1");

    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/lmstudio", {
        method: "PUT",
        json: { inputValues: { baseUrl: "http://127.0.0.1:1234/v1", apiKey: "" } },
      });
    });
  });

  it("添加抽屉：本地网关不填 API key 也能保存", async () => {
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAdd" }));
    const drawer = screen.getByRole("dialog", { name: "t:connectionsDrawerTitle" });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsDisplayName"), {
      target: { value: "本地网关" },
    });
    fireEvent.change(within(drawer).getByLabelText("t:connectionsBaseUrl"), {
      target: { value: "http://127.0.0.1:8080/v1" },
    });
    fireEvent.change(within(drawer).getAllByLabelText("t:connectionsManualModel")[0]!, {
      target: { value: "local-1" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/me/providers",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });
});

describe("连接并发可调并显示生效值（F-070）", () => {
  const concurrencyFixture = (override: number | null) =>
    response({
      providers: [
        {
          id: "deepseek",
          name: "DeepSeek",
          description: "",
          transport: "openai_compatible",
          defaultConcurrency: 3,
          inputs: [{ key: "apiKey", type: "password", label: "API Key" }],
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
          concurrency: override,
        },
      ],
    });

  function open(override: number | null) {
    const fixture = concurrencyFixture(override);
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    return screen.getByLabelText("t:connectionsConcurrency") as HTMLInputElement;
  }

  it("显示生效值与来源；改值保存发出 concurrency", async () => {
    const input = open(null);
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("3");
    expect(screen.getByText(/t:connectionsConcurrencyEffective/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/deepseek", {
        method: "PUT",
        json: { inputValues: { apiKey: "•••" }, concurrency: 5 },
      });
    });
  });

  it("已有个人值回显；清空保存发出 null 回到默认", async () => {
    const input = open(4);
    expect(input.value).toBe("4");
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/deepseek", {
        method: "PUT",
        json: { inputValues: { apiKey: "•••" }, concurrency: null },
      });
    });
  });

  it("未改并发时保存不携带 concurrency 字段", async () => {
    open(4);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/me/providers/deepseek", {
        method: "PUT",
        json: { inputValues: { apiKey: "•••" } },
      });
    });
  });
});

describe("ComfyUI 卡片的导入工作流入口（F-046）", () => {
  const comfyFixture = () =>
    response({
      providers: [
        {
          id: "comfyui",
          name: "ComfyUI",
          description: "",
          transport: "comfyui",
          inputs: [{ key: "baseUrl", type: "url", label: "Base URL", required: true }],
        },
        { id: "deepseek", name: "DeepSeek", description: "", transport: "openai_compatible" },
      ],
      definitions: [
        definition({
          id: "comfyui",
          name: "ComfyUI",
          origin: "builtin",
          transport: "comfyui",
          capabilities: ["image", "video"],
          offeredKindList: ["image", "video"],
          modelsByKind: { image: ["wf"], video: ["wf"] },
        }),
        definition({ id: "deepseek", name: "DeepSeek", origin: "builtin" }),
      ],
      configs: [
        {
          providerId: "comfyui",
          enabled: true,
          setKeys: [],
          inputValues: { baseUrl: "http://127.0.0.1:8188" },
          lastTestOk: null,
          enabledModels: [],
        },
        {
          providerId: "deepseek",
          enabled: true,
          setKeys: [],
          inputValues: {},
          lastTestOk: null,
          enabledModels: [],
        },
      ],
    });

  function openComfy() {
    const fixture = comfyFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_image/ }));
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
  }

  it("ComfyUI 展开面板有导入入口，选文件后以 name/kind/json 调用 /api/comfy-files", async () => {
    openComfy();
    const input = screen.getByLabelText("t:connectionsImportWorkflow") as HTMLInputElement;
    const file = new File(['{"1":{"class_type":"X","inputs":{}}}'], "my-flow.json", {
      type: "application/json",
    });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => {
      expect(mocks.api).toHaveBeenCalledWith("/api/comfy-files", {
        method: "POST",
        json: { name: "my-flow", kind: "image", json: '{"1":{"class_type":"X","inputs":{}}}' },
      });
    });
    await screen.findByText(/t:connectionsImportWorkflowDone/);
  });

  it("导入失败（如非管理员 403）显示失败提示", async () => {
    openComfy();
    mocks.api.mockImplementation(async (path: string) => {
      if (path === "/api/comfy-files") throw new Error("forbidden");
      return comfyFixture();
    });
    const input = screen.getByLabelText("t:connectionsImportWorkflow") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["{}"], "a.json")] } });
    await screen.findByText("t:connectionsImportWorkflowFailed");
  });

  it("本地发行不显示「仅管理员」限制：提示与失败文案用不含管理员的版本，服务器发行保持原文案", async () => {
    vi.stubEnv("NEXT_PUBLIC_MUVKA_DEPLOYMENT", "local");
    try {
      openComfy();
      expect(screen.getByText("t:connectionsImportWorkflowHintLocal")).toBeInTheDocument();
      expect(screen.queryByText("t:connectionsImportWorkflowHint")).not.toBeInTheDocument();
      mocks.api.mockImplementation(async (path: string) => {
        if (path === "/api/comfy-files") throw new Error("bad json");
        return comfyFixture();
      });
      const input = screen.getByLabelText("t:connectionsImportWorkflow") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [new File(["{}"], "a.json")] } });
      await screen.findByText("t:connectionsImportWorkflowFailedLocal");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("非 ComfyUI 连接没有导入入口", () => {
    const fixture = comfyFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_text/ }));
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    expect(screen.queryByLabelText("t:connectionsImportWorkflow")).not.toBeInTheDocument();
  });
});

describe("custom connections: add models by hand, then test the link (D-003)", () => {
  /** 对应截图里的场景：手工注册的火山方舟（Volcengine Ark）接口。 */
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

  // 回归来源：docs/fixlog/2026-10-01-media-connections.md。不提供模型列表的网关照样能跑整体
  // 连接测试；结论「主机可达，远程接口不做主动探测」按 unknown 提示，不假报成功或失败。
  it("无法判定的整体测试给出 unknown 提示，不假报成功或失败", async () => {
    const fixture = response({
      providers: [
        {
          id: "personal_media",
          name: "媒体",
          transport: "generic_async_job",
          inputs: [{ key: "baseUrl", type: "url" }],
          endpoints: {
            submitPath: "/videos/generations",
            pollPath: "/videos/tasks/{id}",
            authHeader: "Authorization",
            authPrefix: "Bearer ",
          },
          models: [{ kind: "video", modelName: "v/1" }],
        },
      ],
      definitions: [
        definition({
          id: "personal_media",
          name: "媒体",
          transport: "generic_async_job",
          capabilities: ["video"],
          offeredKindList: ["video"],
          modelsByKind: { video: ["v/1"] },
        }),
      ],
      configs: [
        {
          providerId: "personal_media",
          enabled: true,
          inputValues: { baseUrl: "https://media.test/v1" },
          enabledModels: [],
          lastTestOk: null,
        },
      ],
    });
    mocks.queryState.data = fixture;
    mocks.api.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith("/test") ? { status: { state: "unknown", detail: "" } } : fixture,
      ),
    );
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsManage" }));
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsTest v/1" }));
    await waitFor(() => expect(screen.getByText("t:connectionsTestUnknown")).toBeVisible());
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/me/providers/personal_media/test",
      expect.objectContaining({ method: "POST" }),
    );
    expect(screen.queryByText("t:connectionsTestOk")).toBeNull();
    expect(screen.queryByText("t:connectionsNotConnected")).toBeNull();
  });

  it("管理页端点修改与凭证同次保存，携带revision", async () => {
    const fixture = personalFixture();
    mocks.queryState.data = fixture;
    mocks.api.mockImplementation((path: string, init?: { method?: string }) =>
      Promise.resolve(
        init?.method === "PUT"
          ? { config: { inputValues: fixture.configs[0]?.inputValues } }
          : fixture,
      ),
    );
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    // 凭据表单里不再有连接级「测试连接」：测试入口只在模型行（见 D-1）。
    expect(screen.queryByRole("button", { name: "t:connectionsTest" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("t:connectionsAuthPrefix"), {
      target: { value: "Custom " },
    });
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/me/providers/personal_a",
        expect.objectContaining({
          method: "PUT",
          json: expect.objectContaining({
            expectedRevision: 1,
            definition: expect.objectContaining({
              endpoints: expect.objectContaining({ authPrefix: "Custom " }),
              models: expect.arrayContaining([
                expect.objectContaining({ modelName: "doubao-seed-1-6" }),
              ]),
            }),
          }),
        }),
      ),
    );
  });

  it("内置连接保存后用响应里的掩码重置表单", async () => {
    // 回归来源：docs/fixlog/2026-10-03-builtin-save-test-disabled.md。内置 PUT 曾只回
    // { ok: true }，表单里的明文没被重置成掩码，输入框会一直显示刚敲进去的明文。
    const fixture = builtinFixture();
    // 首次保存密钥的场景：重取前卡片里还没有 apiKey。
    mocks.queryState.data = fixture;
    mocks.api.mockImplementation((_path: string, init?: { method?: string }) =>
      init?.method === "PUT"
        ? // 修复后的服务端契约：与个人路径同一份掩码 config。
          Promise.resolve({
            ok: true,
            config: { inputValues: { baseUrl: "https://api.deepseek.test/v1", apiKey: "•••" } },
          })
        : Promise.resolve(mocks.queryState.data),
    );
    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.change(screen.getByLabelText("t:connectionsApiKey"), {
      target: { value: "sk-brand-new" },
    });
    expect(screen.getByLabelText("t:connectionsApiKey")).toHaveValue("sk-brand-new");

    fireEvent.click(screen.getByRole("button", { name: "t:connectionsSave" }));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenCalledWith(
        "/api/me/providers/deepseek",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
    // onSuccess 用响应里的掩码重置了表单明文——明文不再滞留在输入框里。
    await waitFor(() => expect(screen.getByLabelText("t:connectionsApiKey")).toHaveValue("•••"));
  });

  it("offers a manual model form, and never 拉取模型", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    expect(screen.getByRole("button", { name: "t:connectionsAddModel" })).toBeVisible();
    // 声明的模型来自定义、不是来自拉取；行里显示模型 id，
    // 也就是端点期望的那个字符串。
    expect(document.body.textContent).toContain("doubao-seed-1-6");
    // 手工添加表单藏在「添加模型」按钮后面。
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
    // 内置行永远不会有垃圾桶图标：这个分类的 fixture 里只有那一行个人草稿连接带。
    expect(screen.getAllByRole("button", { name: "t:connectionsDelete" })).toHaveLength(1);
  });

  // 回归来源：docs/fixlog/2026-10-07-移除连接级测试连接.md 与
  // docs/designs/2026-10-07-模型行整体连接测试.md。连接级「测试连接」按钮与面板内结论条都已下线，
  // 模型行那个图标是唯一入口，它跑的是整条连接的连通性测试。
  it("regression: 连接卡上没有连接级测试按钮，测试入口只在模型行（2026-10-07）", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // 凭据表单旁边只有「保存连接」，没有第二个连接级测试按钮。
    expect(screen.queryByRole("button", { name: "t:connectionsTest" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "t:connectionsTest doubao-seed-1-6" })).toBeVisible();
  });

  it("regression: 行头链接状态读落库的整体测试结论（2026-10-07）", () => {
    // 三档取值各验一次：没跑过 → 未测试，跑过 → 按结论取值。
    for (const [lastTestOk, label] of [
      [null, "t:connectionsUntested"],
      [true, "t:connectionsTestOk"],
      [false, "t:connectionsNotConnected"],
    ] as const) {
      const fixture = personalFixture();
      const config: { lastTestOk: boolean | null } = fixture.configs[0]!;
      config.lastTestOk = lastTestOk;
      mocks.api.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;

      const view = render(<ClassifiedConnections />);
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
      view.unmount();
    }
  });

  it("regression: 跑过测试但没有结论时，状态不再显示成「未测试」（2026-11-15）", async () => {
    // 现场形态（用户保存时 2026-11-15 报「点了测试没有任何提示，还是显示未测试」）：
    // 远端网关不提供 /models，探针判 unknown，`lastTestOk` 落库为 null，但 `lastTestAt` 有值。
    // 只看 lastTestOk 会把「测过但没结论」与「从没测过」显示成同一个标签，用户以为按钮没反应。
    const fixture = personalFixture();
    const config = fixture.configs[0] as { lastTestOk: boolean | null; lastTestAt?: number | null };
    config.lastTestOk = null;
    config.lastTestAt = 1794708077062;
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    const view = render(<ClassifiedConnections />);
    // 断言只针对目标卡片：同一 fixture 里另外两条个人连接从没测过，本来就该显示「未测试」。
    const cardChips = () =>
      screen
        .getAllByRole("button", { name: "t:connectionsManage" })[0]!
        .closest(".connection-card") as HTMLElement;
    expect(within(cardChips()).queryByText("t:connectionsUntested")).toBeNull();
    expect(within(cardChips()).getAllByText("t:connectionsTestNoVerdict").length).toBeGreaterThan(
      0,
    );
    view.unmount();

    // 对比：从没测过（lastTestAt 也是 null）仍然显示「未测试」。
    const never = personalFixture();
    const neverConfig = never.configs[0] as {
      lastTestOk: boolean | null;
      lastTestAt?: number | null;
    };
    neverConfig.lastTestOk = null;
    neverConfig.lastTestAt = null;
    mocks.api.mockResolvedValue(never);
    mocks.queryState.data = never;

    const second = render(<ClassifiedConnections />);
    const neverChips = within(
      screen
        .getAllByRole("button", { name: "t:connectionsManage" })[0]!
        .closest(".connection-card") as HTMLElement,
    );
    expect(neverChips.getAllByText("t:connectionsUntested").length).toBeGreaterThan(0);
    expect(neverChips.queryByText("t:connectionsTestNoVerdict")).toBeNull();
    second.unmount();
  });

  it("regression: 上次测试的结论常驻在展开面板里，不只靠 5 秒淡出的角标（2026-11-15）", () => {
    const fixture = personalFixture();
    const config = fixture.configs[0] as { lastTestOk: boolean | null; lastTestAt?: number | null };
    config.lastTestOk = null;
    config.lastTestAt = 1794708077062;
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // 角标会消失，但「这条连接上次测出来是什么」是连接自己的属性，必须在面板里读得到。
    const summary = document.querySelector(".connection-test-summary") as HTMLElement;
    expect(summary).not.toBeNull();
    expect(summary).toHaveTextContent("t:connectionsTestNoVerdict");
    expect(summary).toHaveTextContent("t:connectionsTestNoVerdictHint");
  });

  it("regression: 整体测试成功在右下角提示已连接（2026-10-07）", async () => {
    const fixture = personalFixture();
    mocks.api.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith("/test") ? { status: { state: "connected", detail: "" } } : fixture,
      ),
    );
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsTest doubao-seed-1-6" }));

    await waitFor(() => expect(screen.getByText("t:connectionsTestOk")).toBeVisible());
  });

  it("regression: 整体测试失败在右下角高亮给出原因（2026-10-07）", async () => {
    const fixture = personalFixture();
    mocks.api.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith("/test")
          ? { status: { state: "disconnected", detail: "401 Unauthorized" } }
          : fixture,
      ),
    );
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsTest doubao-seed-1-6" }));

    // 失败原因用服务端原文，拼在结论后面。
    await waitFor(() =>
      expect(screen.getByText("t:connectionsNotConnected · 401 Unauthorized")).toBeVisible(),
    );
  });

  it("regression: 凭据表单有未保存改动时模型行测试按钮禁用（2026-10-07）", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    const button = () => screen.getByRole("button", { name: "t:connectionsTest doubao-seed-1-6" });
    expect(button()).toBeEnabled();

    // 改了字段但没保存：测试只探存量凭证，此时按钮带理由地拦住。
    fireEvent.change(screen.getByLabelText("t:connectionsApiKey"), {
      target: { value: "sk-brand-new" },
    });
    expect(button()).toBeDisabled();
    expect(button()).toHaveAttribute("title", "t:connectionsSaveFirst");
  });

  it("adds a model by hand through a full-definition PUT", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // 手工添加表单从「模型列表」标题栏的「添加模型」按钮打开。
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
    const idInput = screen.getByLabelText("t:connectionsManualModel") as HTMLInputElement;
    const confirmButton = screen.getByRole("button", { name: "t:connectionsModelConfirmAdd" });
    // 还没内容可加：确认按钮用禁用状态表达这一点，而不是悄悄写入一个空模型。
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
    // 这次编辑带上它读到的 revision（乐观锁），并发送完整定义：
    // id 去掉首尾空白，显示名一并附上。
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

  it("removes a declared model, syncs enabledModels whitelist, and invalidates creationModelCatalog", async () => {
    const fixture = personalFixture();
    (fixture.configs[0] as { enabledModels?: string[] }).enabledModels = [
      "doubao-seed-1-6",
      "other-model",
    ];
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    const removeBtn = screen.getByRole("button", {
      name: "t:connectionsModelRemove doubao-seed-1-6",
    });
    expect(removeBtn).toHaveAttribute("title", "t:connectionsModelRemove");
    fireEvent.click(removeBtn);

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
    expect((putCall?.[1] as { json: { enabledModels?: string[] } }).json.enabledModels).toEqual([
      "other-model",
    ]);
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["creationModelCatalog"],
    });
  });

  it("blocks the switch of a connection's only enabled model", () => {
    const fixture = personalFixture();
    mocks.api.mockResolvedValue(fixture);
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);

    // 空白名单表示「全部启用」；只声明了一个模型时这个开关不能关：
    // 一旦写成空列表，语义就反过来了。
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

    // 白名单里的模型是唯一启用的，所以它自己的开关被禁用……
    expect(
      screen.getByRole("switch", { name: "t:connectionsModelDisable doubao-seed-1-6" }),
    ).toBeDisabled();
    // ……而白名单外的模型，打开它就是改写白名单。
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
    // 不附带定义：只改连接状态，不需要 revision。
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
    // 重命名保留显示名，并且仍然装在整个定义里提交。
    expect(body.definition.models).toEqual([
      { kind: "text", modelName: "doubao-seed-2-0", name: "Doubao Seed" },
    ]);
  });

  it("runs the connection test from a model row and reports it in the corner", async () => {
    const fixture = personalFixture();
    const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
    apiMock.mockImplementation((path: string) =>
      typeof path === "string" && path.endsWith("/test")
        ? Promise.resolve({ status: { state: "connected", detail: "" } })
        : Promise.resolve(fixture),
    );
    mocks.queryState.data = fixture;

    render(<ClassifiedConnections />);
    fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "t:connectionsTest doubao-seed-1-6" }));

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        "/api/me/providers/personal_a/test",
        expect.objectContaining({ method: "POST" }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText("t:connectionsTestOk")).toBeVisible();
    });
  });

  describe("default binding cleanup when the defaulted model is renamed or removed", () => {
    // DELETE /api/me/model-defaults 成功返回 204 无 body；组件因此走原生 fetch，
    // 测试里也直接替身全局 fetch 观察这次调用。
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const stubDefaultsDelete = () => {
      const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    };

    const textDefaultOn = (modelName: string) => {
      mocks.defaultsState.data = {
        defaults: { text: { providerId: "personal_a", modelName, scope: "user" } },
      };
    };

    it("clears the category default binding after renaming the defaulted model", async () => {
      const fixture = personalFixture();
      const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
      apiMock.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;
      textDefaultOn("doubao-seed-1-6");
      const fetchMock = stubDefaultsDelete();

      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(
        screen.getByRole("button", { name: "t:connectionsModelEdit doubao-seed-1-6" }),
      );
      fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
        target: { value: "doubao-seed-2-0" },
      });
      fireEvent.click(screen.getByRole("button", { name: "t:connectionsModelSave" }));

      // 定义 PUT 先落地，紧接着同一次保存流程里清掉已悬空的默认绑定。
      await waitFor(() => {
        expect(apiMock).toHaveBeenCalledWith(
          "/api/me/providers/personal_a",
          expect.objectContaining({ method: "PUT" }),
        );
      });
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/me/model-defaults?kind=text", {
          method: "DELETE",
        });
      });
    });

    it("clears the category default binding after removing the defaulted model", async () => {
      const fixture = personalFixture();
      const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
      apiMock.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;
      textDefaultOn("doubao-seed-1-6");
      const fetchMock = stubDefaultsDelete();

      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(
        screen.getByRole("button", { name: "t:connectionsModelRemove doubao-seed-1-6" }),
      );

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/me/model-defaults?kind=text", {
          method: "DELETE",
        });
      });
    });

    it("refreshes queries and shows a retryable error when the cleanup DELETE fails", async () => {
      const fixture = personalFixture();
      const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
      apiMock.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;
      textDefaultOn("doubao-seed-1-6");
      const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
      vi.stubGlobal("fetch", fetchMock);

      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(
        screen.getByRole("button", { name: "t:connectionsModelRemove doubao-seed-1-6" }),
      );

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith("/api/me/model-defaults?kind=text", {
          method: "DELETE",
        });
      });
      // 定义已保存，只差清绑定这一步：先失效查询让界面反映已保存的定义，
      // 再显式报可重试错误，而不是按整体保存失败静默呈现。
      expect(mocks.invalidateQueries).toHaveBeenCalledWith({ queryKey: ["model-defaults"] });
      await waitFor(() => {
        expect(screen.getByText("t:connectionsModelDefaultClearFailed")).toBeVisible();
      });
    });

    it("leaves the default binding alone when renaming a model that is not the default", async () => {
      const fixture = personalFixture();
      const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
      apiMock.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;
      // 默认指向另一个模型名：这次改名不该碰绑定。
      textDefaultOn("some-other-model");
      const fetchMock = stubDefaultsDelete();

      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(
        screen.getByRole("button", { name: "t:connectionsModelEdit doubao-seed-1-6" }),
      );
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
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  /**
   * 输入模型标识后自动拉取上下文长度与输出长度：这是「添加模型」表单的核心承诺，
   * 所以在这里钉住整条链路——发请求、回填、标注来源、随保存写进定义。
   */
  describe("text model limits are pulled from the endpoint", () => {
    /** 打开连接管理面板并展开添加表单。 */
    const openAddForm = (fixture: ReturnType<typeof personalFixture>) => {
      mocks.api.mockImplementation((path: string) =>
        typeof path === "string" && path.includes("metadata=")
          ? Promise.resolve({
              metadata: { contextWindow: 262144, maxOutputTokens: 32768, source: "remote" },
            })
          : Promise.resolve(fixture),
      );
      mocks.queryState.data = fixture;
      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
    };

    it("asks the endpoint for the limits, fills them in, and saves what it pulled", async () => {
      const fixture = personalFixture();
      const apiMock = mocks.api as unknown as ReturnType<typeof vi.fn>;
      mocks.metadataState.data = {
        metadata: { contextWindow: 262144, maxOutputTokens: 32768, source: "remote" },
      };
      openAddForm(fixture);

      fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
        target: { value: "qwen3-27b" },
      });

      // 防抖之后带着模型 id 与它要用的协议去问端点：多模态连接里文本模型靠模型级覆盖接出去，
      // 服务端没有这个协议就不知道该去打哪个 `/models`。
      await waitFor(() => {
        expect(apiMock).toHaveBeenCalledWith(
          "/api/me/providers/personal_a/models?kind=text&transport=openai_compatible&metadata=qwen3-27b",
        );
      });
      // 拉到的值直接回填进两个输入框。
      await waitFor(() => {
        expect(
          (screen.getByLabelText("t:connectionsContextWindow") as HTMLInputElement).value,
        ).toBe("262144");
      });
      expect(
        (screen.getByLabelText("t:connectionsMaxOutputTokens") as HTMLInputElement).value,
      ).toBe("32768");
      // 来源必须标出来，否则用户分不清这是端点给的事实还是推断。
      expect(screen.getByText("t:connectionsMetadataFromEndpoint")).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "t:connectionsModelConfirmAdd" }));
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
      const body = (putCall?.[1] as { json: { definition: { models: unknown[] } } }).json;
      // 回填的值随定义一起落库，而不是只停留在表单里。
      expect(body.definition.models[1]).toEqual({
        kind: "text",
        modelName: "qwen3-27b",
        name: "qwen3-27b",
        contextWindow: 262144,
        maxOutputTokens: 32768,
      });
    });

    it("labels an inferred limit as a guess so the user knows to check it", async () => {
      const fixture = personalFixture();
      mocks.metadataState.data = {
        metadata: { contextWindow: 65536, maxOutputTokens: 8192, source: "catalog" },
      };
      openAddForm(fixture);

      fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
        target: { value: "deepseek-v4.1-flash" },
      });

      // 端点没通报时按模型名推断，值照样回填……
      await waitFor(() => {
        expect(
          (screen.getByLabelText("t:connectionsContextWindow") as HTMLInputElement).value,
        ).toBe("65536");
      });
      // ……但必须明确标成推断而不是事实，用户才知道要核对。
      expect(screen.getByText("t:connectionsMetadataFromCatalog")).toBeVisible();
    });

    it("keeps a hand-edited limit instead of overwriting it with the pulled value", async () => {
      const fixture = personalFixture();
      mocks.metadataState.data = {
        metadata: { contextWindow: 262144, maxOutputTokens: 32768, source: "remote" },
      };
      openAddForm(fixture);

      fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
        target: { value: "qwen3-27b" },
      });
      await waitFor(() => {
        expect(
          (screen.getByLabelText("t:connectionsContextWindow") as HTMLInputElement).value,
        ).toBe("262144");
      });

      // 用户改成自己的值之后，后台结果不得再把它冲掉。
      fireEvent.change(screen.getByLabelText("t:connectionsContextWindow"), {
        target: { value: "131072" },
      });
      // 再等一个完整的防抖周期，确认后台结果没有回头把它冲掉。
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect((screen.getByLabelText("t:connectionsContextWindow") as HTMLInputElement).value).toBe(
        "131072",
      );
    });

    it("refuses an out-of-range limit instead of sending a definition the server would reject", () => {
      const fixture = personalFixture();
      mocks.api.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;

      render(<ClassifiedConnections />);
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
      fireEvent.change(screen.getByLabelText("t:connectionsManualModel"), {
        target: { value: "qwen3-27b" },
      });
      fireEvent.change(screen.getByLabelText("t:connectionsContextWindow"), {
        target: { value: "200000000" },
      });

      // 超范围时拦下提交并说明原因，而不是发一个必然被服务端拒掉的定义——
      // 那样界面只剩一句笼统的「添加失败」，用户看不出是哪个字段的问题。
      expect(screen.getByRole("button", { name: "t:connectionsModelConfirmAdd" })).toBeDisabled();
      expect(screen.getByText("t:connectionsTokenRangeInvalid")).toBeVisible();
    });

    it("hides the limit fields for non-text models, which have no context length", () => {
      // 视频连接同样要有一条配置行，卡片才会展开出「添加模型」入口。
      const fixture = response({
        providers: [
          {
            id: "personal_video",
            name: "我的视频服务",
            description: "",
            transport: "generic_async_job",
            inputs: [],
            endpoints: {},
            models: [{ kind: "video", modelName: "v1", name: "V1" }],
          },
        ],
        definitions: [VIDEO_DEF],
        configs: [
          {
            providerId: "personal_video",
            enabled: true,
            setKeys: [],
            inputValues: {},
            lastTestOk: null,
            enabledModels: [],
          },
        ],
      });
      mocks.api.mockResolvedValue(fixture);
      mocks.queryState.data = fixture;

      render(<ClassifiedConnections />);
      // 切到视频分类：那里的连接没有「上下文长度」这个概念。
      fireEvent.click(screen.getByRole("tab", { name: /t:connectionKind_video/ }));
      fireEvent.click(screen.getAllByRole("button", { name: "t:connectionsManage" })[0]!);
      fireEvent.click(screen.getByRole("button", { name: "t:connectionsAddModel" }));
      expect(screen.getByLabelText("t:connectionsManualModel")).toBeVisible();
      expect(screen.queryByLabelText("t:connectionsContextWindow")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("t:connectionsMaxOutputTokens")).not.toBeInTheDocument();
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
