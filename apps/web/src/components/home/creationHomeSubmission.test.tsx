import { FeedbackProvider } from "@/components/feedback/FeedbackProvider";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useStatusAnnouncerStore } from "@/lib/feedback/statusAnnouncerStore";
import { I18nProvider } from "@/lib/i18n/provider";
import {
  COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE,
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
    // 时间线页（`/api/creation/threads/<id>?requests=1&…`）。形状必须是
    // `{ requests: { items, nextCursor } }`——提交成功后 `activeThreadId` 一落地这条查询就开跑，
    // 少一层 `requests` 会在 `getNextPageParam` 里炸成 unhandled error。
    if (url.startsWith("/api/creation/threads/"))
      return Promise.resolve({
        ok: true,
        data: { thread: {}, requests: { items: [], nextCursor: null } },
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
  // 两个反馈 store 都是模块级单例，跨用例共享，而 `error` 档在 `feedbackStore` 里
  // `dismissAt === null`（不自动消失，只等用户点关闭）。不清的话，上一条用例留下的红 toast
  // 会在下一条用例的 DOM 里重新渲染出来，断言「右下角正好一条」就永远对不上。
  useFeedbackStore.getState().reset();
  useStatusAnnouncerStore.getState().reset();
  vi.unstubAllGlobals();
});

/**
 * 挂载真实首页外壳。`FeedbackProvider` 必须在树里——提交失败现在发到共享反馈栈，
 * 没有它 `useFeedbackStore.getState().notify` 会写进一个没人渲染的队列，测试会假绿。
 */
function renderShell() {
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
  return { client, view };
}

/** 当前右下角反馈栈里的错误 toast；没有就是空数组。 */
function errorToasts(): Element[] {
  return Array.from(document.querySelectorAll('[data-feedback-tone="error"]'));
}

/**
 * 错误 toast 的正文。取 `<p>` 而不是 `textContent`，是为了避开外壳里那颗关闭按钮的 `×`
 * 与 `count > 1` 时的 `×N` 计数——它们会把整串文本污染成「文案×」，精确相等就断言不了。
 */
function errorToastMessages(): string[] {
  return errorToasts().map((toast) => toast.querySelector("p")?.textContent ?? "");
}

/**
 * 屏幕阅读器 assertive 播报区的当前文本。
 *
 * 存在的理由：toast 本体不在 live region 里（`FeedbackToast` 只是个 `article`），
 * 屏幕阅读器用户全靠播报区感知提交失败——所以 `reportSubmitError` 里那句
 * `announce(message, "assertive")` 是本次改动的功能面之一，得有断言守着。
 * 全仓只有 `StatusAnnouncer` 用 `aria-live="assertive"`，选择器不会撞车。
 */
function assertiveAnnouncement(): string {
  return document.querySelector('[aria-live="assertive"]')?.textContent ?? "";
}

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
    const { client, view } = renderShell();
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
      // 边界：字段级能力冲突是「改哪个控件」的指引，留在 composer 里贴着控件显示，
      // 不并发一条右下角 toast——否则同一件事报两遍，用户还得自己判断该看哪条。
      expect(errorToasts()).toHaveLength(0);
    } else {
      // 20261007：这条提示从 composer 的行内 `role="alert"` 段落改成共享反馈栈的右下角 toast。
      await waitFor(() =>
        expect(errorToastMessages()).toEqual([
          "Submission failed. Your draft is kept — try again.",
        ]),
      );
      expect(errorToasts()[0]!.closest("[data-feedback-stack]")).not.toBeNull();
      // 行内那一份必须已经彻底下线，不能两处同时报错。
      expect(view.container.querySelector("[data-submit-error]")).toBeNull();
      // toast 不在 live region 里，屏幕阅读器靠播报区感知——锁住本次新增的播报能力。
      expect(assertiveAnnouncement()).toBe("Submission failed. Your draft is kept — try again.");
      expect(generate).not.toHaveAttribute("aria-disabled", "true");
    }
    expect(prompt).toHaveValue(recipe.prompt.text);
    expect(view.container.querySelector(".creation-shell")).toBeInTheDocument();
    client.clear();
  },
);

// 复盘：docs/fixlog/2026-10-07-跨模态切模态生成无响应.md。真实用户序列：视频会话草稿钉着视频档 →
// 界面切「图片生成」→ 点生成。切换若不重钉，POST 的图片配方带着视频档 pin，服务端按
// capability_conflict 拒掉且无文字反馈（会话行已建、生成请求零行）。
it("regression: 视频钉选草稿切图片后点生成提交的是图片档钉选（2026-10-07）", async () => {
  const videoRecipe: GenerationRecipe = {
    modality: "video",
    mode: "text",
    prompt: { text: "一个小女孩跳舞" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: {
      policy: "pinned",
      providerId: COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE.providerId,
      modelName: COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE.modelName,
    },
    output: {
      video: {
        durationSec: 10,
        aspect: "16:9",
        resolution: "768P",
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
        count: 1,
      },
    },
  };
  saveDraft(window.localStorage, "usr_1", null, videoRecipe, { kind: "private" });
  const originalMock = requestJsonMock.getMockImplementation()!;
  requestJsonMock.mockImplementation((url: string, ...args: unknown[]) => {
    if (url === "/api/generations") {
      return Promise.resolve({
        ok: true,
        data: { requestId: "greq_test", attemptId: "gat_test", threadId: "thr_1", reused: false },
      });
    }
    return originalMock(url, ...args);
  });
  const { client, view } = renderShell();
  const prompt = await screen.findByRole("textbox", { name: "Prompt" });
  await waitFor(() => expect(prompt).toHaveValue("一个小女孩跳舞"));
  // 目录到手（模型触发器不再是「暂无模型」）后才切模态——与真实页面的时序一致。
  const modelTrigger = view.container.querySelector('[data-composer-trigger="model"]')!;
  await waitFor(() => expect(modelTrigger.textContent).not.toContain("No models yet"));
  fireEvent.click(
    view.container.querySelector<HTMLButtonElement>('[data-composer-trigger="modality"]')!,
  );
  // 菜单渲染在 portal 里，要从 document 查（与 GenerationComposer.test.tsx 同款）。
  const modalityOptions = document.querySelectorAll<HTMLButtonElement>(
    '[data-composer-menu="modality"] [data-composer-option="true"]',
  );
  expect(modalityOptions.length).toBe(2);
  fireEvent.click(modalityOptions[0]!);
  const generate = screen.getByRole("button", { name: "Generate" });
  await waitFor(() => expect(generate).not.toHaveAttribute("aria-disabled", "true"));
  fireEvent.click(generate);
  await waitFor(() => {
    const call = requestJsonMock.mock.calls.find(([url]) => url === "/api/generations");
    expect(call).toBeTruthy();
  });
  const submitCall = requestJsonMock.mock.calls.find(([url]) => url === "/api/generations")!;
  const body = (submitCall[1] as { json: { recipe: GenerationRecipe } }).json.recipe;
  expect(body.modality).toBe("image");
  expect(body.prompt.text).toBe("一个小女孩跳舞");
  expect(body.selection).toEqual({
    policy: "pinned",
    providerId: COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.providerId,
    modelName: COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.modelName,
  });
  // 提交成功不该在右下角留下任何错误 toast（20261007：提交结果整体移到反馈栈）。
  await waitFor(() => expect(errorToasts()).toHaveLength(0));
  client.clear();
});

// 20261007 用户裁决：三档提交失败全部改成右下角弹出，且各带自己的文案——不能都退化成
// 「提交失败，草稿已保留」。幂等冲突与工作流丢失各有下一步指示，串了文案就等于没指示。
it.each([
  ["idempotency_conflict", "This request was already submitted."],
  [
    "workflow_missing",
    "The workflow behind this model is gone. Register it again in Settings → ComfyUI or pick another model.",
  ],
] as const)(
  "regression: 提交失败 %s 弹自己的右下角提示（2026-10-07）",
  async (errorCode, expected) => {
    const originalMock = requestJsonMock.getMockImplementation()!;
    requestJsonMock.mockImplementation((url: string, ...args: unknown[]) =>
      url === "/api/generations"
        ? Promise.resolve({ ok: false, failure: { status: 409, body: { error: errorCode } } })
        : originalMock(url, ...args),
    );
    const { client, view } = renderShell();
    const prompt = await screen.findByRole("textbox", { name: "Prompt" });
    await waitFor(() => expect(prompt).toHaveValue(recipe.prompt.text));
    const generate = screen.getByRole("button", { name: "Generate" });
    await waitFor(() => expect(generate).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(generate);

    const message = await waitFor(() => {
      expect(errorToastMessages()).toEqual([expected]);
      return errorToasts()[0]!;
    });
    expect(message.closest("[data-feedback-stack]")).not.toBeNull();
    expect(view.container.querySelector("[data-submit-error]")).toBeNull();
    // 三档失败都必须播报，否则屏幕阅读器用户对这两条一无所知。
    expect(assertiveAnnouncement()).toBe(expected);
    // 文案本身没承诺草稿保留（只有 `failed` 那句带「草稿已保留」），但三档事实上都不能清草稿——
    // 幂等冲突说的是「这条请求早交过」，工作流丢失说的是「换个模型」，两者都还该拿原稿重试。
    expect(prompt).toHaveValue(recipe.prompt.text);
    client.clear();
  },
);

// `error` 档在 `feedbackStore` 里 `dismissAt === null`（不自动消失，要用户自己关），所以失败之后
// 再提交成功必须自己收尾——否则那条红提示会一直挂在右下角，读起来像这次也失败了。
it("regression: 提交失败后重试成功，右下角提示自动收掉（2026-10-07）", async () => {
  const originalMock = requestJsonMock.getMockImplementation()!;
  let failNext = true;
  requestJsonMock.mockImplementation((url: string, ...args: unknown[]) => {
    if (url !== "/api/generations") return originalMock(url, ...args);
    if (failNext) {
      failNext = false;
      return Promise.resolve({ ok: false, failure: { status: 500, body: { error: "internal" } } });
    }
    return Promise.resolve({
      ok: true,
      data: { requestId: "greq_test", attemptId: "gat_test", threadId: "thr_1", reused: false },
    });
  });
  const { client } = renderShell();
  const prompt = await screen.findByRole("textbox", { name: "Prompt" });
  await waitFor(() => expect(prompt).toHaveValue(recipe.prompt.text));
  const generate = screen.getByRole("button", { name: "Generate" });
  await waitFor(() => expect(generate).not.toHaveAttribute("aria-disabled", "true"));

  // 第一次：失败 → 右下角一条错误提示。
  fireEvent.click(generate);
  await waitFor(() =>
    expect(errorToastMessages()).toEqual(["Submission failed. Your draft is kept — try again."]),
  );

  // 第二次：成功 → 上一条被收掉，界面不再留着一句已经过时的失败。
  fireEvent.click(generate);
  await waitFor(() => expect(errorToasts()).toHaveLength(0));
  client.clear();
});
