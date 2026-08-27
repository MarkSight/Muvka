import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const queryState = vi.hoisted(() => ({
  current: {
    isLoading: false,
    data: undefined as unknown,
    error: null as Error | null,
  },
  queryFn: undefined as (() => Promise<unknown>) | undefined,
}));

const apiMock = vi.hoisted(() => vi.fn());
const mutationState = vi.hoisted(() => ({
  // Multiple components on this page each call useMutation once; render order
  // is deterministic (parent hooks before child components), so index 0 is
  // always DeliveryPage's own candidateSelection mutation.
  calls: [] as { mutationFn: (input: unknown) => Promise<unknown> }[],
  get options() {
    return this.calls[0] ?? null;
  },
}));

vi.mock("@/lib/api", () => ({ api: apiMock }));

vi.mock("@/components/StageLoadingShell", () => ({
  LoadingPanel: ({ label }: { label: string }) =>
    React.createElement("div", { "data-testid": "loading-panel" }, label),
}));

vi.mock("@/lib/i18n/provider", () => ({
  useI18n: () => ({
    t: {
      loading: "加载中…",
      retry: "重试",
      deliveryEditingProjectExportAction: "导出剪辑工程",
      deliveryEditingProjectExportPending: "导出中…",
      deliveryEditingProjectExportUnmapped: "以下内容未携带进工程文件：{fields}",
      deliveryEditingProjectExportMissing: "导出失败，缺失媒体：{items}",
    },
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryFn: () => Promise<unknown> }) => {
    queryState.queryFn = options.queryFn;
    return queryState.current;
  },
  useMutation: (options: { mutationFn: (input: unknown) => Promise<unknown> }) => {
    mutationState.calls.push(options);
    return { isPending: false, mutate: vi.fn(), variables: undefined };
  },
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "project-1" }),
}));

import DeliveryPage from "./page";

const deliveryData = {
  tracks: [
    {
      id: "track-wide-1",
      scriptEpisodeId: "episode-1",
      order: 0,
      aspectRatio: "16:9",
      durationSec: 15,
      state: "succeeded",
      failureReason: null,
      selectedCandidateId: "candidate-wide-1",
    },
    {
      id: "track-vertical-1",
      scriptEpisodeId: "episode-1",
      order: 1,
      aspectRatio: "9:16",
      durationSec: 15,
      state: "succeeded",
      failureReason: null,
      selectedCandidateId: "candidate-vertical-1",
    },
    {
      id: "track-wide-2",
      scriptEpisodeId: "episode-2",
      order: 0,
      aspectRatio: "16:9",
      durationSec: 30,
      state: "succeeded",
      failureReason: null,
      selectedCandidateId: "candidate-wide-2",
    },
    {
      id: "track-wide-3",
      scriptEpisodeId: "episode-3",
      order: 0,
      aspectRatio: "16:9",
      durationSec: 45,
      state: "failed",
      failureReason: "delivery_gate_failed",
      selectedCandidateId: null,
    },
  ],
  candidates: [
    {
      id: "candidate-wide-1",
      trackId: "track-wide-1",
      filePath: "/clips/one-wide.mp4",
      state: "succeeded",
    },
    {
      id: "candidate-wide-1-alt",
      trackId: "track-wide-1",
      filePath: "/clips/one-wide-alt.mp4",
      state: "succeeded",
    },
    {
      id: "candidate-vertical-1",
      trackId: "track-vertical-1",
      filePath: "/clips/one-vertical.mp4",
      state: "succeeded",
    },
    {
      id: "candidate-wide-2",
      trackId: "track-wide-2",
      filePath: "/clips/two-wide.mp4",
      state: "succeeded",
    },
  ],
  episodes: [
    {
      id: "episode-1",
      episode: 1,
      name: "EP01",
      structured: {
        clipBrief: {
          narrativeStyleId: "hero-reveal",
          sceneStyleId: "neon-city",
          castAssetIds: ["hero"],
          durationSec: 15,
          aspects: ["16:9", "9:16"],
        },
      },
    },
    {
      id: "episode-2",
      episode: 2,
      name: "EP02",
      structured: {
        clipBrief: {
          narrativeStyleId: "hero-reveal",
          sceneStyleId: "neon-city",
          castAssetIds: ["hero"],
          durationSec: 30,
          aspects: ["16:9", "9:16"],
        },
      },
    },
    {
      id: "episode-3",
      episode: 3,
      name: "EP03",
      structured: {
        clipBrief: {
          narrativeStyleId: "combat",
          sceneStyleId: "ruins",
          castAssetIds: ["rival"],
          durationSec: 45,
          aspects: ["16:9", "9:16"],
        },
      },
    },
  ],
};

const deliveryDataWithSucceededTimeline = {
  ...deliveryData,
  deliveryQuality: {
    timelines: [
      {
        id: "tl_succeeded",
        timelineKey: "main",
        aspectRatio: "16:9",
        locale: "zh",
        status: "succeeded",
        items: [],
      },
      {
        id: "tl_running",
        timelineKey: "draft",
        aspectRatio: "16:9",
        locale: "zh",
        status: "running",
        items: [],
      },
    ],
  },
};

function renderPage(state: typeof queryState.current) {
  queryState.current = state;
  mutationState.calls.length = 0;
  return renderToStaticMarkup(React.createElement(DeliveryPage));
}

describe("delivery page", () => {
  it("renders loading, empty, error, and permission-denied states", () => {
    expect(renderPage({ isLoading: true, data: undefined, error: null })).toContain("加载中…");
    expect(
      renderPage({
        isLoading: false,
        data: { tracks: [], candidates: [], episodes: [] },
        error: null,
      }),
    ).toContain("还没有可交付的成片");
    expect(
      renderPage({ isLoading: false, data: undefined, error: new Error("network_error") }),
    ).toContain("交付墙加载失败");
    expect(
      renderPage({ isLoading: false, data: undefined, error: new Error("request_failed_403") }),
    ).toContain("无法访问交付墙");
  });

  it("groups selected candidates by episode and places wide and vertical cells side by side", () => {
    const html = renderPage({ isLoading: false, data: deliveryData, error: null });

    expect(html).toContain('data-testid="delivery-grid"');
    expect(html).toContain('data-testid="delivery-episode-episode-1"');
    expect(html).toContain("横屏");
    expect(html).toContain("竖屏");
    expect(html).toContain("/clips/one-wide.mp4");
    expect(html).toContain("/clips/one-vertical.mp4");
    expect(html).toContain("完成");
    expect(html).toContain("缺竖屏");
    expect(html).toContain("阻塞");
    expect(html).not.toContain("待接入交付数据");
  });

  it("renders the five required filters and exposes the delivery status choices", () => {
    const html = renderPage({ isLoading: false, data: deliveryData, error: null });

    expect(html).toContain('aria-label="叙事风格"');
    expect(html).toContain('aria-label="画风包"');
    expect(html).toContain('aria-label="出场角色"');
    expect(html).toContain('aria-label="时长档"');
    expect(html).toContain('aria-label="完成状态"');
    expect(html).toContain("hero-reveal");
    expect(html).toContain("neon-city");
    expect(html).toContain("15s");
    expect(html).toContain("blocked");
  });

  it("loads full track data and episode metadata through existing read APIs", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/api/projects/project-1/tracks") {
        return Promise.resolve({
          tracks: deliveryData.tracks,
          candidates: deliveryData.candidates,
        });
      }
      if (path.startsWith("/api/projects/project-1/episodes/")) {
        const id = path.split("/").at(-1);
        return Promise.resolve({
          episode: deliveryData.episodes.find((episode) => episode.id === id),
        });
      }
      throw new Error(`unexpected_api_path:${path}`);
    });
    renderPage({ isLoading: false, data: deliveryData, error: null });

    await queryState.queryFn?.();
    expect(apiMock).toHaveBeenCalledWith("/api/projects/project-1/tracks");
    expect(apiMock).toHaveBeenCalledWith("/api/projects/project-1/episodes/episode-1");
    expect(apiMock).toHaveBeenCalledWith("/api/projects/project-1/episodes/episode-2");
    expect(apiMock).toHaveBeenCalledWith("/api/projects/project-1/episodes/episode-3");
  });

  it("offers adoption and abandonment through the existing selected-candidate relation", async () => {
    apiMock.mockClear();
    apiMock.mockResolvedValue({ track: deliveryData.tracks[0] });
    const html = renderPage({
      isLoading: false,
      data: {
        ...deliveryData,
        tracks: [
          ...deliveryData.tracks,
          {
            id: "track-vertical-2",
            scriptEpisodeId: "episode-2",
            order: 1,
            aspectRatio: "9:16",
            durationSec: 30,
            state: "succeeded",
            failureReason: null,
            selectedCandidateId: null,
          },
        ],
        candidates: [
          ...deliveryData.candidates,
          {
            id: "candidate-vertical-2",
            trackId: "track-vertical-2",
            filePath: "/clips/two-vertical.mp4",
            state: "succeeded",
          },
        ],
      },
      error: null,
    });

    expect(html).toContain('data-testid="delivery-candidate-candidate-wide-1-alt"');
    expect(html).toContain('data-testid="delivery-candidate-candidate-vertical-2"');
    expect(html).toContain("采用");
    expect(html).toContain("废弃");
    expect(mutationState.options).not.toBeNull();

    await mutationState.options?.mutationFn({
      trackId: "track-wide-1",
      candidateId: "candidate-wide-1-alt",
    });
    expect(apiMock).toHaveBeenCalledWith(
      "/api/projects/project-1/tracks/track-wide-1",
      expect.objectContaining({
        method: "PATCH",
        json: { selectedCandidateId: "candidate-wide-1-alt" },
      }),
    );

    await mutationState.options?.mutationFn({ trackId: "track-wide-1", candidateId: null });
    expect(apiMock).toHaveBeenCalledWith(
      "/api/projects/project-1/tracks/track-wide-1",
      expect.objectContaining({
        method: "PATCH",
        json: { selectedCandidateId: null },
      }),
    );
  });

  it("D-017: existing adoption/abandonment mutation (index 0) is untouched by adding the export mutation (B1)", () => {
    renderPage({ isLoading: false, data: deliveryDataWithSucceededTimeline, error: null });
    // candidateSelection must still be the FIRST useMutation call on this page.
    expect(mutationState.calls).toHaveLength(2);
    expect(mutationState.options).toBe(mutationState.calls[0]);
  });

  it("D-017: offers an export action only on a succeeded timeline, not on a running one", () => {
    const html = renderPage({
      isLoading: false,
      data: deliveryDataWithSucceededTimeline,
      error: null,
    });

    expect(html).toContain('data-testid="delivery-timeline-tl_succeeded"');
    expect(html).toContain('data-testid="delivery-timeline-tl_running"');
    const succeededArticle = html.slice(
      html.indexOf('data-testid="delivery-timeline-tl_succeeded"'),
      html.indexOf('data-testid="delivery-timeline-tl_running"'),
    );
    const runningArticle = html.slice(html.indexOf('data-testid="delivery-timeline-tl_running"'));
    expect(succeededArticle).toContain("导出剪辑工程");
    expect(runningArticle).not.toContain("导出剪辑工程");
  });

  it("导出成功/失败: the export mutationFn distinguishes a normal export from a missing-media rejection", async () => {
    renderPage({ isLoading: false, data: deliveryDataWithSucceededTimeline, error: null });
    const exportMutationFn = mutationState.calls[1]?.mutationFn as (
      timelineId: string,
    ) => Promise<{ timelineId: string; ok: boolean; body: Record<string, unknown> }>;
    expect(exportMutationFn).toBeTruthy();

    const originalFetch = global.fetch;
    try {
      global.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              xml: "<fcpxml/>",
              unmapped: [{ itemId: "a", field: "overlay" }],
              filename: "main.fcpxml",
            }),
            { status: 200 },
          ),
      ) as unknown as typeof fetch;
      const success = await exportMutationFn("tl_succeeded");
      expect(success.ok).toBe(true);
      expect(success.body.unmapped).toEqual([{ itemId: "a", field: "overlay" }]);

      global.fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "editing_project_missing_media",
              missing: [{ itemId: "b", reason: "media_file_missing" }],
            }),
            { status: 422 },
          ),
      ) as unknown as typeof fetch;
      const failure = await exportMutationFn("tl_succeeded");
      expect(failure.ok).toBe(false);
      expect(failure.body.missing).toEqual([{ itemId: "b", reason: "media_file_missing" }]);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
