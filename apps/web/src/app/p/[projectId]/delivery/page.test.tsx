import { cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const i18nState = vi.hoisted(() => ({ locale: "en" as "en" | "zh" | "ja" }));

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
  // 本页每个组件各调一次 useMutation；渲染顺序是确定的（父组件 hook 先于子组件），
  // 所以索引 0 永远是 DeliveryPage 自己的 candidateSelection 变更。
  calls: [] as { mutationFn: (input: unknown) => Promise<unknown> }[],
  get options() {
    return this.calls[0] ?? null;
  },
}));

vi.mock("@/lib/api", () => ({ api: apiMock }));

const confirmMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ConfirmDialog", () => ({
  useConfirm: () => ({ confirm: confirmMock, dialog: null }),
}));

vi.mock("@/components/StageLoadingShell", () => ({
  LoadingPanel: ({ label }: { label: string }) =>
    React.createElement("div", { "data-testid": "loading-panel" }, label),
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return {
    useI18n: () => ({ t: DICTIONARIES[i18nState.locale], locale: i18nState.locale }),
  };
});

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
    expect(renderPage({ isLoading: true, data: undefined, error: null })).toContain("Loading…");
    expect(
      renderPage({
        isLoading: false,
        data: { tracks: [], candidates: [], episodes: [] },
        error: null,
      }),
    ).toContain("No deliverable clips yet");
    expect(
      renderPage({ isLoading: false, data: undefined, error: new Error("network_error") }),
    ).toContain("Failed to load the delivery wall");
    expect(
      renderPage({ isLoading: false, data: undefined, error: new Error("request_failed_403") }),
    ).toContain("Cannot access the delivery wall");
  });

  it("groups selected candidates by episode and places wide and vertical cells side by side", () => {
    const html = renderPage({ isLoading: false, data: deliveryData, error: null });

    expect(html).toContain('data-testid="delivery-grid"');
    expect(html).toContain('data-testid="delivery-episode-episode-1"');
    expect(html).toContain("Landscape 16:9");
    expect(html).toContain("Portrait 9:16");
    expect(html).toContain("media?path=%2Fclips%2Fone-wide.mp4");
    expect(html).toContain("media?path=%2Fclips%2Fone-vertical.mp4");
    expect(html).toContain("Complete");
    expect(html).toContain("Missing portrait");
    expect(html).toContain("Blocked");
  });

  it("F-122: 9:16 项目轨道已采用时竖屏为已交付、横屏为可选", () => {
    // 真实形态：轨道 aspectRatio 为 null（沿用项目画幅），简介没写 aspects
    const nativeData = {
      projectAspectRatio: "9:16",
      tracks: [
        {
          id: "track-native-1",
          scriptEpisodeId: "episode-n",
          order: 0,
          aspectRatio: null,
          durationSec: 5,
          state: "succeeded",
          failureReason: null,
          selectedCandidateId: "candidate-native-1",
        },
      ],
      candidates: [
        {
          id: "candidate-native-1",
          trackId: "track-native-1",
          filePath: "/clips/native.mp4",
          state: "succeeded",
        },
      ],
      episodes: [{ id: "episode-n", episode: 1, name: "EPN", structured: {} }],
    };
    const html = renderPage({ isLoading: false, data: nativeData, error: null });

    expect(html).toContain('data-delivery-status="complete"');
    expect(html).toContain("media?path=%2Fclips%2Fnative.mp4");
    expect(html).not.toContain("Missing portrait");
    expect(html).not.toContain("Missing landscape");
    expect(html).toMatch(
      /data-testid="delivery-cell-9:16"[^>]*data-delivery-cell-status="selected"/,
    );
    expect(html).toMatch(
      /data-testid="delivery-cell-16:9"[^>]*data-delivery-cell-status="missing"/,
    );
    expect(html).toContain("Optional");
  });

  it("F-122: 加载交付数据时读取项目画幅，读取失败时按未知处理", async () => {
    apiMock.mockImplementation((path: string) => {
      if (path === "/api/projects/project-1") {
        return Promise.resolve({ project: { videoRatio: "9:16" } });
      }
      if (path === "/api/projects/project-1/tracks") {
        return Promise.resolve({ tracks: [], candidates: [] });
      }
      throw new Error(`unexpected_api_path:${path}`);
    });
    renderPage({ isLoading: false, data: deliveryData, error: null });
    const loaded = (await queryState.queryFn?.()) as { projectAspectRatio?: string | null };
    expect(loaded.projectAspectRatio).toBe("9:16");

    apiMock.mockImplementation((path: string) => {
      if (path === "/api/projects/project-1/tracks") {
        return Promise.resolve({ tracks: [], candidates: [] });
      }
      throw new Error(`unexpected_api_path:${path}`);
    });
    const failed = (await queryState.queryFn?.()) as { projectAspectRatio?: string | null };
    expect(failed.projectAspectRatio ?? null).toBeNull();
  });

  it("renders the five required filters and exposes the delivery status choices", () => {
    const html = renderPage({ isLoading: false, data: deliveryData, error: null });

    expect(html).toContain('aria-label="Narrative style"');
    expect(html).toContain('aria-label="Style pack"');
    expect(html).toContain('aria-label="Characters"');
    expect(html).toContain('aria-label="Duration tier"');
    expect(html).toContain('aria-label="Completion status"');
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
    expect(html).toContain("Adopt");
    expect(html).toContain("Discard");
    expect(mutationState.options).not.toBeNull();

    // 采用走候选选择路由；PATCH tracks 对人工换选中候选会回 400 invalid_transition（F-127）
    await mutationState.options?.mutationFn({
      trackId: "track-wide-1",
      candidateId: "candidate-wide-1-alt",
    });
    expect(apiMock).toHaveBeenCalledWith(
      "/api/projects/project-1/tracks/track-wide-1/candidates/candidate-wide-1-alt/select",
      expect.objectContaining({ method: "POST", json: {} }),
    );
    expect(apiMock).not.toHaveBeenCalledWith(
      "/api/projects/project-1/tracks/track-wide-1",
      expect.objectContaining({ json: { selectedCandidateId: "candidate-wide-1-alt" } }),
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

  it("F-127: 采用遇到视觉门 409 时先确认，确认后带 confirmed 重提；取消则不再请求", async () => {
    const path = "/api/projects/project-1/tracks/track-wide-1/candidates/cand-x/select";
    renderPage({ isLoading: false, data: deliveryData, error: null });
    const mutate = mutationState.options?.mutationFn;

    apiMock.mockReset();
    apiMock.mockRejectedValueOnce(new Error("visual_gate_confirmation_required"));
    apiMock.mockResolvedValueOnce({});
    confirmMock.mockResolvedValueOnce(true);
    await mutate?.({ trackId: "track-wide-1", candidateId: "cand-x" });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(apiMock).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({
        method: "POST",
        json: expect.objectContaining({ confirmed: true }),
      }),
    );

    apiMock.mockReset();
    confirmMock.mockClear();
    apiMock.mockRejectedValueOnce(new Error("visual_gate_confirmation_required"));
    confirmMock.mockResolvedValueOnce(false);
    await mutate?.({ trackId: "track-wide-1", candidateId: "cand-x" });
    expect(apiMock).toHaveBeenCalledTimes(1);
  });

  it("D-017: existing adoption/abandonment mutation (index 0) is untouched by adding the export mutation (B1)", () => {
    renderPage({ isLoading: false, data: deliveryDataWithSucceededTimeline, error: null });
    // candidateSelection 必须仍是本页第一个 useMutation 调用。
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
    expect(succeededArticle).toContain("Export editing project");
    expect(runningArticle).not.toContain("Export editing project");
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

const qualityProfiles = {
  profiles: [
    {
      id: "delivery-landscape-hd",
      aspectRatio: "16:9",
      resolution: { width: 1920, height: 1080 },
      mode: "native_generate",
    },
  ],
};

describe("delivery page: empty wall and enum localization (D-028)", () => {
  it("shows only the EmptyState when no clip video exists and no delivery profile", () => {
    const html = renderPage({
      isLoading: false,
      data: { ...deliveryData, candidates: [], deliveryQuality: undefined },
      error: null,
    });

    expect(html).toContain("empty-state");
    expect(html).toContain("No deliverable clips yet");
    expect(html).not.toContain("delivery-quality-heading");
    expect(html).not.toContain('data-testid="delivery-grid"');
  });

  it("keeps delivery profile cards under a compact guide when tracks exist but no video does", () => {
    const html = renderPage({
      isLoading: false,
      data: { ...deliveryData, candidates: [], deliveryQuality: qualityProfiles },
      error: null,
    });

    expect(html).toContain('data-testid="delivery-empty-guide"');
    expect(html).toContain("delivery-profile-list");
    expect(html).toContain("/p/project-1/production");
    expect(html).not.toContain("No deliverable clips yet");
    expect(html).not.toContain("delivery-quality-heading");
    expect(html).not.toContain('data-testid="delivery-grid"');
  });

  it("does not render raw delivery enums or English eyebrows in the quality wall", () => {
    const html = renderPage({
      isLoading: false,
      data: { ...deliveryData, deliveryQuality: qualityProfiles },
      error: null,
    });

    expect(html).toContain("delivery-quality-heading");
    expect(html).not.toContain("native_generate");
    expect(html).not.toContain("master_reframe");
    expect(html).not.toContain("quality lifecycle");
  });
});

describe("delivery page: R6 选片口径与证据折叠", () => {
  const baseEpisode = [{ id: "episode-s", episode: 1, name: "EPS", structured: {} }];
  const trackOf = (selectedCandidateId: string | null) => ({
    id: "track-s",
    scriptEpisodeId: "episode-s",
    order: 0,
    aspectRatio: null,
    durationSec: 5,
    state: "succeeded",
    failureReason: null,
    selectedCandidateId,
  });
  const candidate = (id: string, state = "succeeded") => ({
    id,
    trackId: "track-s",
    filePath: `/clips/${id}.mp4`,
    state,
  });

  it("单个成功候选未采用时按批量 ZIP 口径视为已交付", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        projectAspectRatio: "9:16",
        tracks: [trackOf(null)],
        candidates: [candidate("only-one"), candidate("broken", "failed")],
        episodes: baseEpisode,
      },
      error: null,
    });

    expect(html).toContain('data-delivery-status="complete"');
    expect(html).toContain("media?path=%2Fclips%2Fonly-one.mp4");
    expect(html).toContain("Delivered · only successful candidate");
    expect(html).not.toContain("Missing portrait");
    expect(html).not.toContain('data-testid="delivery-needs-adoption"');
  });

  it("预览走项目媒体路由：真实形态的项目相对路径不能原样当作站点 URL", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        projectAspectRatio: "9:16",
        tracks: [trackOf(null)],
        candidates: [{ ...candidate("real"), filePath: "storage/videos/obj_real.mp4" }],
        episodes: baseEpisode,
      },
      error: null,
    });

    expect(html).toContain("/api/projects/project-1/media?path=storage%2Fvideos%2Fobj_real.mp4");
    expect(html).not.toContain('src="storage/videos/obj_real.mp4"');
  });

  it("多个成功候选都未采用时不猜，提示去制作页采用", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        projectAspectRatio: "9:16",
        tracks: [trackOf(null)],
        candidates: [candidate("one"), candidate("two")],
        episodes: baseEpisode,
      },
      error: null,
    });

    expect(html).toContain('data-delivery-status="missing"');
    expect(html).toContain('data-testid="delivery-needs-adoption"');
    expect(html).toContain("Adopt one in Production");
    expect(html).toContain("/p/project-1/production");
    expect(html).not.toContain("/clips/one.mp4");
  });

  it("F-128: 候选标签是「候选 N · 时间 · 状态」，id 只进 data-*，序号按创建时间", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        projectAspectRatio: "9:16",
        tracks: [trackOf("cnd_late")],
        candidates: [
          { ...candidate("cnd_late"), createdAt: 1_700_000_200_000 },
          { ...candidate("cnd_early"), createdAt: 1_700_000_100_000 },
          { ...candidate("cnd_bad", "failed"), createdAt: 1_700_000_300_000 },
        ],
        episodes: baseEpisode,
      },
      error: null,
    });

    const row = (id: string) =>
      html.match(new RegExp(`data-testid="delivery-candidate-${id}"[^>]*>(.*?)</div>`))?.[1] ?? "";
    expect(row("cnd_early")).toContain("Candidate 1");
    expect(row("cnd_late")).toContain("Candidate 2");
    expect(row("cnd_bad")).toContain("Candidate 3");
    expect(row("cnd_bad")).toContain("Failed");
    expect(row("cnd_early")).toContain("Succeeded");
    // 文本节点与 title 里都不得出现内部 id
    expect(html).not.toMatch(/>[^<]*cnd_/);
    expect(html).not.toContain('title="cnd_');
    expect(html).toContain('data-candidate-id="cnd_early"');
  });

  describe("F-129: 每集按轨汇总交付进度", () => {
    const multiTrack = (index: number, selectedCandidateId: string | null = null) => ({
      id: `track-m${index}`,
      scriptEpisodeId: "episode-s",
      order: index,
      aspectRatio: null,
      durationSec: 5,
      state: "succeeded",
      failureReason: null,
      selectedCandidateId,
    });
    const clip = (index: number, extra: Record<string, unknown> = {}) => ({
      id: `cand-m${index}`,
      trackId: `track-m${index}`,
      filePath: `storage/videos/obj_m${index}.mp4`,
      state: "succeeded",
      ...extra,
    });

    it("3 轨 2 已交付显示 2 / 3 且非 Complete，列出缺失轨并链接制作页", () => {
      const html = renderPage({
        isLoading: false,
        data: {
          projectAspectRatio: "9:16",
          tracks: [multiTrack(0, "cand-m0"), multiTrack(1), multiTrack(2)],
          // 第 2 条轨只有失败候选；第 3 条轨没采用但有唯一成功候选，按 ZIP 口径算已交付
          candidates: [clip(0), clip(1, { state: "failed", filePath: null }), clip(2)],
          episodes: baseEpisode,
        },
        error: null,
      });

      expect(html).toContain("2 / 3 tracks delivered");
      expect(html).toContain('data-delivery-status="missing"');
      expect(html).not.toContain('data-delivery-status="complete"');
      expect(html).toContain('data-testid="delivery-undelivered"');
      expect(html).toContain("Track 2");
      expect(html).not.toMatch(/>Track [13]</);
      expect(html).toContain(
        "/p/project-1/production?scriptEpisodeId=episode-s&amp;focus=videoTrack%3Atrack-m1",
      );
    });

    it("全部轨已交付才 Complete，且不列未交付", () => {
      const html = renderPage({
        isLoading: false,
        data: {
          projectAspectRatio: "9:16",
          tracks: [multiTrack(0, "cand-m0"), multiTrack(1)],
          candidates: [clip(0), clip(1)],
          episodes: baseEpisode,
        },
        error: null,
      });

      expect(html).toContain("2 / 2 tracks delivered");
      expect(html).toContain('data-delivery-status="complete"');
      expect(html).not.toContain('data-testid="delivery-undelivered"');
    });
  });

  it("门禁证据默认折叠成一行摘要，且不显示内部 id 与原始码", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        ...deliveryData,
        deliveryQuality: {
          gates: [
            {
              id: "dgr_1",
              candidateId: "mcd_b1759b47bffa4e29a730",
              status: "manual",
              applicability: "current",
              manualDecision: {
                reviewer: "usr_0bc120debd7a4c3d9f77",
                reason: "candidate_strip_manual_keyframe_approval",
              },
              checks: [
                {
                  id: "dgc_fdb4ed5c61c24a3a84e5",
                  source: "visual",
                  status: "unchecked",
                  detail: "vision_model_unavailable",
                },
              ],
            },
            {
              id: "dgr_2",
              candidateId: "cnd_f5cde76483594eb2b327",
              status: "unchecked",
              applicability: "current",
              checks: [
                {
                  id: "dgc_ed4657405aa2453085ce",
                  source: "visual",
                  status: "unchecked",
                  detail: "frame_extraction_unavailable",
                },
              ],
            },
          ],
        },
      },
      error: null,
    });

    expect(html).toContain("1 manually approved");
    expect(html).toContain("1 unchecked");
    expect(html).not.toContain('data-testid="delivery-gate-list"');
    for (const raw of [
      "cnd_",
      "mcd_",
      "dgc_",
      "usr_",
      "frame_extraction_unavailable",
      "vision_model_unavailable",
      "candidate_strip_manual_keyframe_approval",
    ]) {
      expect(html, raw).not.toContain(raw);
    }
  });
});

describe("delivery page: F-130 门禁证据分页与白话", () => {
  afterEach(() => {
    cleanup();
    i18nState.locale = "en";
  });
  const manyGates = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `dgr_${index}`,
      candidateId: `mcd_${index}`,
      status: "unchecked",
      applicability: "current",
      checks: [],
    }));
  const gateData = (gates: unknown[]) => ({
    projectAspectRatio: "9:16",
    tracks: [
      {
        id: "track-g",
        scriptEpisodeId: "episode-g",
        order: 0,
        aspectRatio: null,
        durationSec: 5,
        state: "succeeded",
        failureReason: null,
        selectedCandidateId: null,
      },
    ],
    candidates: [
      {
        id: "cand-g",
        trackId: "track-g",
        filePath: "storage/videos/obj_g.mp4",
        state: "succeeded",
      },
    ],
    episodes: [{ id: "episode-g", episode: 1, name: "EPG", structured: {} }],
    deliveryQuality: { gates },
  });
  const rows = (container: HTMLElement) =>
    container.querySelectorAll('article[data-testid^="delivery-gate-"]');
  const click = (container: HTMLElement, label: RegExp | string) => {
    const button = [...container.querySelectorAll("button")].find((node) =>
      typeof label === "string" ? node.textContent === label : label.test(node.textContent ?? ""),
    );
    expect(button, String(label)).toBeTruthy();
    fireEvent.click(button as HTMLElement);
  };

  it("展开只渲染 20 条，显示更多再 20 条，直到全部", () => {
    queryState.current = { isLoading: false, data: gateData(manyGates(45)), error: null };
    const { container } = render(React.createElement(DeliveryPage));
    expect(rows(container)).toHaveLength(0);
    click(container, "Show gate details");
    expect(rows(container)).toHaveLength(20);
    click(container, /Show more/);
    expect(rows(container)).toHaveLength(40);
    click(container, /Show more/);
    expect(rows(container)).toHaveLength(45);
    expect(container.textContent).not.toMatch(/Show more/);
  });

  it("zh 下状态词与理由码是白话，英文自由文本只在「原文」展开后出现", () => {
    i18nState.locale = "zh";
    queryState.current = {
      isLoading: false,
      data: gateData([
        {
          id: "dgr_a",
          candidateId: "mcd_a",
          status: "manual",
          applicability: "current",
          manualDecision: { reviewer: "usr_x", reason: "page_visual_gate_confirmation" },
          checks: [
            {
              id: "dgc_1",
              source: "visual",
              status: "unchecked",
              detail: "Looks fine to me, ship it",
            },
          ],
        },
        { id: "dgr_b", candidateId: "mcd_b", status: "fail", applicability: "stale", checks: [] },
        { id: "dgr_c", candidateId: "mcd_c", status: "unchecked", applicability: "current" },
      ]),
      error: null,
    };
    const { container } = render(React.createElement(DeliveryPage));
    const section = container.querySelector(
      'section[aria-labelledby="delivery-gate-heading"]',
    ) as HTMLElement;
    click(section, /./);
    expect(rows(section)).toHaveLength(3);
    const text = section.textContent ?? "";
    expect(text).not.toMatch(/(^|[^a-z])(current|stale|unchecked|manual|fail)([^a-z]|$)/i);
    expect(text).not.toContain("page_visual_gate_confirmation");
    expect(text).not.toContain("Looks fine");
    expect(text).not.toMatch(/dgr_|mcd_|dgc_|usr_/);
    click(section, "原文");
    expect(section.textContent).toContain("Looks fine to me, ship it");
  });
});

describe("delivery page: F-129 部分交付的组头状态", () => {
  it("部分交付显示「Partially delivered」而不是「Missing aspect」，筛选值仍是 missing", () => {
    const html = renderPage({
      isLoading: false,
      data: {
        projectAspectRatio: "9:16",
        tracks: [0, 1].map((order) => ({
          id: `track-p${order}`,
          scriptEpisodeId: "episode-p",
          order,
          aspectRatio: null,
          durationSec: 5,
          state: "succeeded",
          failureReason: null,
          selectedCandidateId: order === 0 ? "cand-p0" : null,
        })),
        candidates: [
          {
            id: "cand-p0",
            trackId: "track-p0",
            filePath: "storage/videos/obj_p0.mp4",
            state: "succeeded",
          },
        ],
        episodes: [{ id: "episode-p", episode: 1, name: "EPP", structured: {} }],
      },
      error: null,
    });
    expect(html).toContain('data-delivery-status="missing"');
    expect(html).toMatch(/data-testid="delivery-status"[^>]*>Partially delivered</);
    expect(html).not.toContain("Missing aspect</span>");
  });
});

describe("delivery page: F-132 / F-135 / F-136 / F-137 第 8 轮", () => {
  afterEach(() => {
    cleanup();
    i18nState.locale = "en";
  });
  // 真实形态：轨道 aspectRatio 为 null、候选 filePath 是项目相对路径、集数据故意乱序
  const track = (id: string, episodeId: string, order: number, selected: string | null = null) => ({
    id,
    scriptEpisodeId: episodeId,
    order,
    aspectRatio: null,
    durationSec: 5,
    state: "succeeded",
    failureReason: null,
    selectedCandidateId: selected,
  });
  const clip = (id: string, trackId: string, createdAt: number) => ({
    id,
    trackId,
    filePath: `storage/videos/obj_${id}.mp4`,
    state: "succeeded",
    createdAt,
  });
  const episodeOf = (id: string, episode: number) => ({
    id,
    episode,
    name: `EP${episode}`,
    structured: {},
  });
  const disorderedData = (gates: unknown[] = []) => ({
    projectAspectRatio: "9:16",
    tracks: [
      track("trk_e10", "sep_10", 0, "cnd_e10"),
      track("trk_e2", "sep_2", 0, "cnd_e2"),
      track("trk_e5a", "sep_5", 0, "cnd_e5a"),
      track("trk_e5b", "sep_5", 1),
      track("trk_e5c", "sep_5", 2),
    ],
    candidates: [
      clip("cnd_e10", "trk_e10", 10),
      clip("cnd_e2", "trk_e2", 10),
      clip("cnd_e5a", "trk_e5a", 10),
      clip("cnd_e5c_old", "trk_e5c", 100),
      clip("cnd_e5c_new", "trk_e5c", 200),
    ],
    episodes: [episodeOf("sep_10", 10), episodeOf("sep_2", 2), episodeOf("sep_5", 5)],
    deliveryQuality: { gates },
  });

  it("F-135: 集卡片按集号升序，即使数据乱序输入", () => {
    const html = renderPage({ isLoading: false, data: disorderedData(), error: null });
    const order = [...html.matchAll(/data-testid="delivery-episode-(sep_\d+)"/g)].map(
      (match) => match[1],
    );
    expect(order).toEqual(["sep_2", "sep_5", "sep_10"]);
  });

  it("F-132: 长片时间线提示是白话，不含状态链箭头与英文 stale（三语）", () => {
    for (const locale of ["en", "zh", "ja"] as const) {
      i18nState.locale = locale;
      const html = renderPage({ isLoading: false, data: disorderedData(), error: null });
      const hint = html.match(
        /id="delivery-timeline-heading"[^>]*>[^<]*<\/h3><p[^>]*>([^<]*)<\/p>/,
      )?.[1];
      expect(hint, locale).toBeTruthy();
      expect(hint, locale).not.toContain("→");
      expect(hint, locale).not.toMatch(/stale|queued|running/i);
    }
  });

  it("F-136: 部分交付的集卡片标明展示的是第几条轨", () => {
    const html = renderPage({ isLoading: false, data: disorderedData(), error: null });
    const ep5 = html.slice(html.indexOf('data-testid="delivery-episode-sep_5"'));
    const ep5Card = ep5.slice(0, ep5.indexOf('data-testid="delivery-episode-sep_10"'));
    expect(ep5Card).toContain("Showing track 1 of 3");
    expect(ep5Card).toContain('data-testid="delivery-cell-track"');
  });

  it("F-137: 门禁标题含集与轨，候选序号可得时附候选，找不到视频候选映射的是关键帧 / 图片检查", () => {
    queryState.current = {
      isLoading: false,
      data: disorderedData([
        { id: "dgr_1", candidateId: "cnd_e5c_new", status: "unchecked", applicability: "current" },
        { id: "dgr_2", candidateId: "cnd_e2", status: "unchecked", applicability: "current" },
        { id: "dgr_3", candidateId: "mcd_unknown", status: "unchecked", applicability: "current" },
      ]),
      error: null,
    };
    const { container } = render(React.createElement(DeliveryPage));
    const button = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Show gate details",
    );
    fireEvent.click(button as HTMLElement);
    const titles = [...container.querySelectorAll('article[data-testid^="delivery-gate-"]')].map(
      (node) => node.querySelector("p")?.textContent,
    );
    expect(titles).toEqual([
      "Episode 5 · Track 3 · Candidate 2",
      "Episode 2 · Track 1 · Candidate 1",
      "Keyframe / image check 3",
    ]);
  });
});
