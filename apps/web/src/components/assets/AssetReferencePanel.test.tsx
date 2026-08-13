import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AssetReferenceItem, AssetReferencePanel } from "./AssetReferencePanel";

const en = DICTIONARIES.en;

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: mocks.useQuery,
  useMutation: mocks.useMutation,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));

function item(overrides: Partial<AssetReferenceItem>): AssetReferenceItem {
  return {
    joinId: "j1",
    source: "storyboard",
    status: "active",
    targetId: "A1",
    targetKind: "asset",
    scriptEpisodeId: "sep_e1",
    episodeNumber: 1,
    storyboardId: "SB1",
    videoTrackId: null,
    targetProjectId: "prj_1",
    order: 0,
    ...overrides,
  };
}

function renderPanel() {
  return renderToStaticMarkup(
    <AssetReferencePanel projectId="prj_1" assetId="A1" assetKind="asset" onClose={() => {}} />,
  );
}

describe("AssetReferencePanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useMutation.mockReturnValue({ isPending: false, isError: false, mutate: vi.fn() });
  });

  it("loading: shows the loading label, nothing else", () => {
    mocks.useQuery.mockReturnValue({ isLoading: true, data: undefined, isError: false });
    const html = renderPanel();
    expect(html).toContain(en.loading);
    expect(html).not.toContain(en.assetRefFailed);
  });

  it("found:false → distinct not-found hint (not an empty list)", () => {
    mocks.useQuery.mockReturnValue({ isLoading: false, isError: false, data: { found: false } });
    const html = renderPanel();
    expect(html).toContain(en.assetRefNotFound);
    expect(html).not.toContain(en.assetRefEmpty);
  });

  it("resolved_empty → confirmed-zero-references hint, visually separate from failure", () => {
    mocks.useQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { found: true, byEpisode: [] },
    });
    const html = renderPanel();
    expect(html).toContain(en.assetRefEmpty);
    expect(html).not.toContain(en.assetRefFailed);
  });

  it("failed → failure panel with retry button", () => {
    mocks.useQuery.mockReturnValue({ isLoading: false, isError: true, refetch: vi.fn() });
    const html = renderPanel();
    expect(html).toContain("load references");
    expect(html).toContain(en.retry);
  });

  it("resolved → groups by episode and renders all four statuses + sources", () => {
    mocks.useQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: {
        found: true,
        byEpisode: [
          {
            scriptEpisodeId: "sep_e1",
            episodeNumber: 1,
            items: [
              item({ joinId: "j1", source: "storyboard", status: "active" }),
              item({
                joinId: "j2",
                source: "video_track",
                status: "cross_project",
                videoTrackId: "VT1",
                targetProjectId: "prj_2",
              }),
              item({ joinId: "j3", source: "episode", status: "dangling", storyboardId: null }),
              item({
                joinId: "j4",
                source: "video_track",
                status: "unlinked_episode",
                videoTrackId: "VT2",
                scriptEpisodeId: null,
                episodeNumber: null,
              }),
            ],
          },
        ],
      },
    });
    const html = renderPanel();
    expect(html).toContain(`${en.assetRefSourceEpisode} 1`);
    expect(html).toContain(en.assetRefSourceStoryboard);
    expect(html).toContain(en.assetRefSourceTrack);
    expect(html).toContain(en.assetRefStatusActive);
    expect(html).toContain(en.assetRefStatusCrossProject);
    expect(html).toContain(en.assetRefStatusDangling);
    expect(html).toContain(en.assetRefStatusUnlinked);
    // active and unlinked items offer jump buttons; cross_project shows the hint.
    expect(html).toContain(en.assetRefJumpToProduction);
    expect(html).toContain(en.assetRefJumpToOrphan);
    expect(html).toContain(en.assetRefCrossProjectHint.replace("{project}", "prj_2"));
  });

  it("cross_project without a target project id renders no hint text", () => {
    mocks.useQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: {
        found: true,
        byEpisode: [
          {
            scriptEpisodeId: "sep_e1",
            episodeNumber: 1,
            items: [
              item({
                source: "video_track",
                status: "cross_project",
                videoTrackId: "VT1",
                targetProjectId: null,
              }),
            ],
          },
        ],
      },
    });
    const html = renderPanel();
    expect(html).not.toContain(en.assetRefCrossProjectHint.replace("{project}", "prj_2"));
  });
});
