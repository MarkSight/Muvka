import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const refetch = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({ api: vi.fn() }));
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
vi.mock("@tanstack/react-query", () => ({
  // 项目与剧集两个查询都停在加载中：模拟剧集接口一直不返回
  useQuery: () => ({ isLoading: true, data: undefined, refetch }),
  useQueries: () => [],
}));

import CanvasPage from "./page";

describe("canvas loading state", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refetch.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows a skeleton first and a retry button once loading exceeds 10 seconds", () => {
    render(<CanvasPage />);
    expect(screen.getByTestId("canvas-loading-skeleton")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByText("Still loading…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
