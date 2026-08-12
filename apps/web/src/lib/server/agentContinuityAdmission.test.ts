import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  track: undefined as
    | { scriptEpisodeId: string | null; legacyScriptEpisodeId: string | null }
    | undefined,
  createOrReuseActive: vi.fn(),
}));

vi.mock("./context", () => ({
  serverContext: () => ({
    db: {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: () => ({ get: () => mocks.track }),
          }),
        }),
      }),
    },
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));

import { stateAccess } from "./agent";

describe("Agent continuity admission runtime guard", () => {
  beforeEach(() => {
    mocks.track = undefined;
    mocks.createOrReuseActive.mockReset();
  });

  it.each([
    ["missing track", undefined],
    ["track without episode", { scriptEpisodeId: null, legacyScriptEpisodeId: null }],
  ])("fails closed before queueing for %s", async (_label, track) => {
    mocks.track = track;

    const result = await stateAccess("prj_1").createTask({
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "track_missing_episode" },
      description: "Generate video",
    });

    expect(result).toEqual({ error: "continuity_unavailable" });
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });
});
