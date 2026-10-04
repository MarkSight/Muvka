/**
 * F-015 的 Shell 接线（DOM 级）：composer 的上传入口真的走带 scope 的客户端命令，
 * 并把物化后的媒体版本落成草稿参考图。
 *
 * 传输由 Shell 负责（`uploadCreationAssets` 带草稿 scope POST 到
 * `/api/creation/assets/upload`）；composer 只上报用户选中的文件。两半都在这里
 * 用真实挂载观察。
 *
 * 用真实挂载而非静态渲染：断言要看上传完成后的参考图 DOM 与 Feedback 记录，
 * 需要事件通路，所以走 `@testing-library/react` 的 `render`。
 */

import { FeedbackProvider } from "@/components/feedback/FeedbackProvider";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { I18nProvider } from "@/lib/i18n/provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { CreationHomeShell } from "./CreationHomeShell";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

const uploadCreationAssets = vi.fn();
const triggerMediaVersionDownload = vi.fn();
vi.mock("@/lib/client/creationHomeClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/client/creationHomeClient")>();
  return {
    ...actual,
    uploadCreationAssets: (...args: unknown[]) => uploadCreationAssets(...args),
    triggerMediaVersionDownload: (...args: unknown[]) => triggerMediaVersionDownload(...args),
  };
});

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

function renderShell(initialActiveThreadId?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <FeedbackProvider>
          <CreationHomeShell initialTier="desktop" initialActiveThreadId={initialActiveThreadId} />
        </FeedbackProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const THREAD = {
  id: "thr_1",
  title: "Lighthouse",
  scopeKind: "private" as const,
  projectId: null,
  lastSubmittedAt: 1,
  deletedAt: 0,
  favorite: false,
};

const READY_OUTPUT = {
  id: "out_1",
  requestId: "req_1",
  ordinal: 0,
  state: "ready",
  hasNativeAudio: false,
  lateResult: false,
  mediaVersionId: "mv_1",
  errorReason: null,
  width: 1080,
  height: 1920,
  durationMs: 4000,
  mediaKind: "video",
};

beforeEach(() => {
  useFeedbackStore.getState().reset();
  uploadCreationAssets.mockReset();
  triggerMediaVersionDownload.mockReset();
  apiMock.mockReset();
  requestJsonMock.mockReset();
  // jsdom 实现了 dialog 元素但没有 showModal/close 语义；候选动作住在详情弹层里
  // （2026-10-03 卡面收敛），装最小 shim 让下钻入口可点（同 useModalDialog.test）。
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement & { open: boolean }) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement & { open: boolean }) {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  requestJsonMock.mockImplementation((url: string) => {
    if (url === "/api/generations/catalog") {
      return Promise.resolve({ ok: true, data: { models: localCatalogFixture() } });
    }
    if (typeof url === "string" && url.includes("requests=1")) {
      return Promise.resolve({
        ok: true,
        data: {
          thread: THREAD,
          requests: {
            items: [
              {
                id: "req_1",
                state: "succeeded",
                modality: "video",
                promptText: "a lighthouse in the storm",
                createdAt: 1,
                parentRequestId: null,
                operation: null,
                outputs: [READY_OUTPUT],
              },
            ],
            nextCursor: null,
          },
        },
      });
    }
    // 即便本套用例从不打开资产抽屉，Shell 的抽屉查询也会随上传接线一起发出；
    // 给它一个形状完整的空页，避免查询报错。
    if (typeof url === "string" && url.startsWith("/api/creation/assets?")) {
      return Promise.resolve({ ok: true, data: { items: [], nextCursor: null } });
    }
    return Promise.resolve({ ok: true, data: {} });
  });
  apiMock.mockImplementation((path: string) => {
    if (typeof path === "string" && path.startsWith("/api/creation/threads")) {
      return Promise.resolve({ items: [THREAD], nextCursor: null });
    }
    if (path === "/api/projects") return Promise.resolve({ projects: [] });
    // ConnectionStatusLight 挂在 shell 的状态槽里；缺 `connections` 映射会让整棵树
    // 崩掉，量到的就不是上传行为了。
    if (typeof path === "string" && path.startsWith("/api/status/connections")) {
      return Promise.resolve({ connections: {} });
    }
    if (typeof path === "string" && path.endsWith("/tasks")) {
      return Promise.resolve({ tasks: [] });
    }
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

describe("CreationHomeShell scope-aware upload (F-015)", () => {
  it("posts the picked files with the private draft scope and appends the stored version as a reference", async () => {
    uploadCreationAssets.mockResolvedValue([
      {
        id: "mv_up_1",
        name: "poster.png",
        size: 3,
        type: "image/png",
        mediaKind: "image",
        reused: false,
      },
    ]);
    const { container } = renderShell();
    // 目录先把草稿模型落到本地 H3 家族；等模型触发器读出目录（不再是空态占位）再选文件。
    await waitFor(() =>
      expect(
        container.querySelector('[data-composer-trigger="model"]')?.textContent ?? "",
      ).not.toContain("No models yet"),
    );

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    const file = new File([new Uint8Array([1, 2, 3])], "poster.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(uploadCreationAssets).toHaveBeenCalledTimes(1));
    expect(uploadCreationAssets.mock.calls[0]?.[0]).toEqual({
      scope: { kind: "private" },
      files: [file],
    });
    // 物化后的版本成为草稿参考图（去重与角色由 picker 规则决定）；
    // 20260925：选中文件的文件名就是素材标签——参考图缩略图把它放进 alt/title，
    // @ 提及菜单放进选项文案。
    await waitFor(() =>
      expect(container.querySelector('[data-reference-tray="true"]')).not.toBeNull(),
    );
    const thumb = container.querySelector('[data-reference-thumb="true"] img');
    expect(thumb).not.toBeNull();
    expect(thumb?.getAttribute("alt")).toContain("poster.png");
    // 文生路线加一张图会自动切到首帧路线（规则由 `creationCatalogModel.test.ts` 守着），
    // 所以这里的角色是 `first_frame`，不是参考池的 `reference_image`。
    expect(container.querySelector('[data-reference-role="first_frame"]')).not.toBeNull();
    // 上传顺利时不产生错误反馈。
    expect(useFeedbackStore.getState().visible).toHaveLength(0);
  });

  it("reports a per-file rejection through the Feedback owner and keeps the draft", async () => {
    uploadCreationAssets.mockResolvedValue([{ error: "file_too_large", name: "huge.mp4" }]);
    const { container } = renderShell();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "huge.mp4", { type: "video/mp4" })] },
    });

    await waitFor(() => expect(useFeedbackStore.getState().visible).toHaveLength(1));
    // 拒绝原因来自服务端的稳定错误码（file_too_large），经字典翻译进提示，不再只报文件名。
    expect(useFeedbackStore.getState().visible[0]).toMatchObject({
      tone: "error",
      message: "huge.mp4 was rejected: file is too large.",
      mergeKey: "creation-upload",
    });
    expect(container.querySelector('[data-reference-tray="true"]')).toBeNull();
  });

  it("reports a whole-request failure through the Feedback owner", async () => {
    uploadCreationAssets.mockRejectedValue(new Error("upload_failed_413"));
    const { container } = renderShell();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("upload input missing");
    fireEvent.change(input, {
      target: { files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] },
    });

    await waitFor(() => expect(useFeedbackStore.getState().visible).toHaveLength(1));
    expect(useFeedbackStore.getState().visible[0]).toMatchObject({
      tone: "error",
      mergeKey: "creation-upload",
    });
  });
});

/**
 * F-017：首页接上共享的下载命令；详情弹层里没有实际接线的动作（归档）由候选卡
 * 自己说明去处。2026-10-03 起动作随详情弹层下钻：先点角标开弹层，再点动作。
 */
describe("CreationHomeShell candidate download (F-017)", () => {
  it("downloads a ready candidate through the authorized media entry", async () => {
    const { container } = renderShell("thr_1");

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-detail="open"]')).not.toBeNull(),
    );
    // 视频候选的画面点击是播放/暂停，详情入口是画框右上角标。
    fireEvent.click(container.querySelector('[data-candidate-detail="open"]')!);

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-action="download"]')).not.toBeNull(),
    );
    const download = container.querySelector<HTMLButtonElement>(
      '[data-candidate-action="download"]',
    );
    if (!download) throw new Error("download action missing");
    expect(download.disabled).toBe(false);
    expect(download).toHaveAttribute("data-candidate-action-wired", "true");
    fireEvent.click(download);

    expect(triggerMediaVersionDownload).toHaveBeenCalledWith("mv_1", "video-1-mv_1");
  });

  it("wires the archive action to open the asset inspector on that version", async () => {
    const { container } = renderShell("thr_1");

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-detail="open"]')).not.toBeNull(),
    );
    fireEvent.click(container.querySelector('[data-candidate-detail="open"]')!);

    await waitFor(() =>
      expect(container.querySelector('[data-candidate-action="archive"]')).not.toBeNull(),
    );
    const archive = container.querySelector<HTMLButtonElement>('[data-candidate-action="archive"]');
    if (!archive) throw new Error("archive action missing");
    expect(archive.disabled).toBe(false);
    expect(archive).toHaveAttribute("data-candidate-action-wired", "true");
    fireEvent.click(archive);

    // 候选卡自己的归档快捷动作会打开资产检查器抽屉，并聚焦到这个版本（T037）。
    await waitFor(() =>
      expect(container.querySelector('aside[aria-label="Asset inspector"]')).toHaveAttribute(
        "aria-hidden",
        "false",
      ),
    );
  });
});
