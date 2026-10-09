import { api } from "@/lib/api";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { SettingsModal } from "./SettingsModal";

/**
 * 「模型服务」页签的「生成视频静音」复选框：读写 `/api/settings/video-audio`。
 *
 * ServicesSection 不导出，所以渲染整个 SettingsModal（管理员身份）并切到「模型服务」页签。
 * `api` 用内存里的服务端状态替身：PUT 成功才改服务端值，失败时服务端值不变，
 * 以此区分「复选框回到服务端状态」与「乐观地停在用户点击后的状态」。
 */

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({ locale: state.locale, setLocale: vi.fn(), t: DICTIONARIES[state.locale] }),
}));
// 模型选择器与本用例无关，且各自会发请求；替换成空节点以免干扰对 api 调用的断言。
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
// 弹窗默认落在「API 连接」页签，它的取数形状与本用例无关。
vi.mock("./ClassifiedConnections", () => ({ ClassifiedConnections: () => null }));
vi.mock("./CommerceSection", () => ({ AccountSection: () => null, CommerceSection: () => null }));

type Policy = "keep" | "mute";
const VIDEO_AUDIO = "/api/settings/video-audio";

let serverPolicy: Policy;
let putImpl: (policy: Policy) => Promise<unknown>;

function videoAudioCalls(method: "GET" | "PUT") {
  return vi
    .mocked(api)
    .mock.calls.filter(
      ([path, init]) =>
        path === VIDEO_AUDIO &&
        ((init as { method?: string } | undefined)?.method ?? "GET") === method,
    );
}

function installApi() {
  vi.mocked(api).mockImplementation((async (path: string, init?: { json?: { policy: Policy } }) => {
    if (path === VIDEO_AUDIO) {
      if (!init) return { policy: serverPolicy };
      const policy = init.json?.policy as Policy;
      await putImpl(policy);
      serverPolicy = policy;
      return { policy };
    }
    if (path === "/api/settings/ffmpeg") return { available: false };
    if (path === "/api/settings/bindings") return { bindings: [] };
    if (path === "/api/settings/agent") return { settings: { subagentModel: null } };
    return {};
  }) as never);
}

async function openServices(locale: Locale = "en") {
  state.locale = locale;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SettingsModal open onClose={() => {}} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: DICTIONARIES[locale].modelServices }));
  return screen.findByRole("checkbox");
}

beforeEach(() => {
  serverPolicy = "keep";
  putImpl = async () => undefined;
  useFeedbackStore.getState().reset();
  // 身份走全局 fetch（currentUser owner），不经 api()。
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ user: { id: "u1", name: "A", locale: "en", role: "admin" } }),
    })),
  );
  installApi();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("生成视频静音复选框", () => {
  it("policy=keep 时未选中", async () => {
    const box = await openServices();
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).not.toBeChecked();
  });

  it("policy=mute 时选中", async () => {
    serverPolicy = "mute";
    const box = await openServices();
    await waitFor(() => expect(box).toBeChecked());
  });

  it("勾选发 PUT { policy: mute }，成功后重新取数", async () => {
    const box = await openServices();
    await waitFor(() => expect(box).toBeEnabled());
    const getsBefore = videoAudioCalls("GET").length;
    fireEvent.click(box);
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(VIDEO_AUDIO, { method: "PUT", json: { policy: "mute" } }),
    );
    await waitFor(() => expect(videoAudioCalls("GET").length).toBeGreaterThan(getsBefore));
    await waitFor(() => expect(box).toBeChecked());
  });

  it("取消勾选发 PUT { policy: keep }", async () => {
    serverPolicy = "mute";
    const box = await openServices();
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.click(box);
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith(VIDEO_AUDIO, { method: "PUT", json: { policy: "keep" } }),
    );
    await waitFor(() => expect(box).not.toBeChecked());
  });

  it("PUT 失败时弹错误反馈，复选框回到服务端状态", async () => {
    putImpl = async () => {
      throw new Error("save-failed");
    };
    const box = await openServices();
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    await waitFor(() =>
      expect(useFeedbackStore.getState().visible).toEqual([
        expect.objectContaining({
          tone: "error",
          message: "save-failed",
          mergeKey: "settings-video-audio-save",
        }),
      ]),
    );
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).not.toBeChecked();
  });

  it("保存期间复选框禁用，结束后恢复", async () => {
    let release: () => void = () => {};
    putImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const box = await openServices();
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeDisabled());
    release();
    await waitFor(() => expect(box).toBeEnabled());
  });

  it.each(["en", "zh", "ja"] as const)("%s 标签文案已本地化", async (locale) => {
    const label = DICTIONARIES[locale].videoNativeAudio;
    expect(label).toBeTruthy();
    expect(label).not.toBe("videoNativeAudio");
    expect(DICTIONARIES[locale].videoNativeAudioHint).toBeTruthy();
    await openServices(locale);
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.getByText(DICTIONARIES[locale].videoNativeAudioHint)).toBeInTheDocument();
  });
});
