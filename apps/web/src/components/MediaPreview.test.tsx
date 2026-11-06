import { api } from "@/lib/api";
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaPreview } from "./MediaPreview";
import { useCompatPreview } from "./useCompatPreview";

vi.mock("@/lib/api", () => ({
  api: vi.fn(),
}));

describe("useCompatPreview hook (D-1118)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function TestHookComponent({
    url,
    state,
    onReady,
  }: {
    url: string | null;
    state?: string;
    onReady?: (compatUrl: string) => void;
  }) {
    const { status, compatUrl, isCompat, requestCompat } = useCompatPreview({ url, state });
    return (
      <div>
        <span data-testid="status">{status}</span>
        <span data-testid="compatUrl">{compatUrl ?? ""}</span>
        <span data-testid="isCompat">{isCompat ? "true" : "false"}</span>
        <button type="button" onClick={requestCompat}>
          Request
        </button>
      </div>
    );
  }

  it("does not request compat preview when state is failed", async () => {
    const view = render(
      <I18nProvider>
        <TestHookComponent url="/api/projects/p1/media?path=video.mp4" state="failed" />
      </I18nProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Request" }));
    expect(api).not.toHaveBeenCalled();
    expect(view.getByTestId("status").textContent).toBe("idle");
  });

  it("requests compat preview and transitions to ready when cached", async () => {
    vi.mocked(api).mockResolvedValueOnce({ status: "ready" });
    const view = render(
      <I18nProvider>
        <TestHookComponent url="/api/projects/p1/media?path=test%2Fvideo.mp4" />
      </I18nProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Request" }));
    await waitFor(() => {
      expect(api).toHaveBeenCalledWith("/api/projects/p1/media/compat", {
        method: "POST",
        json: { path: "test/video.mp4" },
      });
      expect(view.getByTestId("status").textContent).toBe("ready");
      expect(view.getByTestId("compatUrl").textContent).toContain(
        "/api/projects/p1/media/compat?path=",
      );
      expect(view.getByTestId("isCompat").textContent).toBe("true");
    });
  });

  it("handles queued status and polls until ready", async () => {
    vi.mocked(api)
      .mockResolvedValueOnce({ status: "queued", taskId: "tsk_1" })
      .mockResolvedValueOnce({ status: "ready" });

    const view = render(
      <I18nProvider>
        <TestHookComponent url="/api/media-versions/v_123" />
      </I18nProvider>,
    );
    fireEvent.click(view.getByRole("button", { name: "Request" }));

    await waitFor(() => {
      expect(view.getByTestId("status").textContent).toBe("queued");
    });

    await waitFor(
      () => {
        expect(view.getByTestId("status").textContent).toBe("ready");
        expect(view.getByTestId("compatUrl").textContent).toBe("/api/media-versions/v_123/compat");
      },
      { timeout: 3500 },
    );
  });
});

describe("MediaPreview compat preview integration (D-1118)", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows compat preview badge when compat is ready", async () => {
    vi.mocked(api).mockResolvedValueOnce({ status: "ready" });
    const view = render(
      <I18nProvider>
        <MediaPreview projectId="p1" src="video.mp4" kind="video" ratio="16:9" />
      </I18nProvider>,
    );

    const video = view.container.querySelector("video");
    expect(video).toBeTruthy();
    // 模拟解码错误（MEDIA_ERR_DECODE = 3）
    Object.defineProperty(video, "error", {
      value: { code: 3, message: "Decode error" },
      configurable: true,
    });
    fireEvent.error(video!);

    await waitFor(() => {
      expect(view.container.textContent).toContain("Compatible preview");
    });
  });

  it("shows preparing indicator while compat preview is queued", async () => {
    vi.mocked(api).mockResolvedValueOnce({ status: "queued", taskId: "tsk_1" });
    const view = render(
      <I18nProvider>
        <MediaPreview projectId="p1" src="video.mp4" kind="video" ratio="16:9" />
      </I18nProvider>,
    );

    const video = view.container.querySelector("video");
    expect(video).toBeTruthy();
    Object.defineProperty(video, "error", {
      value: { code: 4, message: "Format unsupported" },
      configurable: true,
    });
    fireEvent.error(video!);

    await waitFor(() => {
      expect(view.container.textContent).toContain("Preparing compatible preview…");
    });
  });

  it("synchronously shows failure placeholder when image triggers onError without compat fallback", () => {
    const view = render(
      <I18nProvider>
        <MediaPreview projectId="p1" src="invalid-image.png" kind="image" ratio="16:9" />
      </I18nProvider>,
    );

    const img = view.container.querySelector("img");
    expect(img).toBeTruthy();
    fireEvent.error(img!);

    // 图片加载失败且非兼容路由时，同步进入占位态展示失败标签，且媒体骨架与 img 均被卸载
    expect(view.container.textContent).toContain("Failed");
    expect(view.container.querySelector("img")).toBeNull();
  });
});
