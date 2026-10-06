import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const api = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({ api }));
vi.mock("next/navigation", () => ({ useParams: () => ({ projectId: "project-1" }) }));
vi.mock("@/components/MediaPreview", () => ({
  MediaPreview: () => null,
  useProjectRatio: () => "16:9",
}));
vi.mock("@/components/canvas/InfiniteCanvas", () => ({ InfiniteCanvas: () => null }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en, locale: "en" }) };
});

import CanvasPage from "./page";

function episodeRequests(): number {
  return api.mock.calls.filter(([url]) => String(url).endsWith("/episodes")).length;
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CanvasPage />
    </QueryClientProvider>,
  );
}

describe("canvas loading state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.mockReset();
    // 项目与剧集接口都挂起不返回：模拟剧集接口一直卡住
    api.mockImplementation(() => new Promise(() => undefined));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a skeleton first and a retry button once loading exceeds 10 seconds", async () => {
    renderPage();
    expect(screen.getByTestId("canvas-loading-skeleton")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText("Still loading…")).toBeInTheDocument();
  });

  it("sends a second /episodes request when Retry is clicked while the first is still pending", async () => {
    renderPage();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(episodeRequests()).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    expect(episodeRequests()).toBe(2);
  });
});
