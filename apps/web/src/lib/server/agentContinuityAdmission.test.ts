import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  track: undefined as
    | { scriptEpisodeId: string | null; legacyScriptEpisodeId: string | null }
    | undefined,
  createOrReuseActive: vi.fn(),
  admitEpisodeContinuity: vi.fn(),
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
vi.mock("./continuityAdmission", () => ({
  admitEpisodeContinuity: mocks.admitEpisodeContinuity,
}));
vi.mock("./taskCreationPolicy", () => ({
  resolveProjectTaskBinding: () => ({}),
}));
vi.mock("./defaultModels", () => ({
  defaultModelRefForTaskType: () => "video-model",
  modelKindForTaskType: () => "video",
}));

import { stateAccess } from "./agent";

describe("Agent continuity admission runtime guard", () => {
  beforeEach(() => {
    mocks.track = undefined;
    mocks.createOrReuseActive.mockReset();
    mocks.admitEpisodeContinuity.mockReset();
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

  it.each([
    ["confirm", "continuity_confirmation_required", false],
    ["blocked", "continuity_blocked", false],
    ["ready", null, true],
  ] as const)("保持 %s 决策与页面入口一致", async (decision, code, queues) => {
    mocks.track = { scriptEpisodeId: "episode_1", legacyScriptEpisodeId: null };
    mocks.admitEpisodeContinuity.mockReturnValue({
      ok: true,
      value: {
        decision,
        requiresConfirmation: decision === "confirm",
        errorCode: code,
        audit: { status: decision === "ready" ? "pass" : "fail", issues: [], remediation: [] },
      },
    });
    mocks.createOrReuseActive.mockReturnValue({
      task: { id: "task_1", state: "pending" },
      reused: false,
    });

    const result = await stateAccess("prj_1").createTask({
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "track_1" },
      description: "Generate video",
      payload: { confirmed: true },
    });

    expect(mocks.admitEpisodeContinuity).toHaveBeenCalledWith(expect.anything(), {
      projectId: "prj_1",
      episodeId: "episode_1",
      confirmed: true,
    });
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(queues ? 1 : 0);
    if (queues) expect(result).toMatchObject({ taskId: "task_1", state: "pending" });
    else expect(result).toMatchObject({ error: code, admission: { decision } });
  });
});
