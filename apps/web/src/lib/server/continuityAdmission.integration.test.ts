import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rows: [] as Array<{
    id: string;
    order: number;
    model: string | null;
    scriptEpisodeId: string | null;
    legacyScriptEpisodeId: string | null;
  }>,
  admitEpisodeContinuity: vi.fn(),
  createOrReuseActive: vi.fn(),
}));

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: () => ({ all: () => mocks.rows }),
          }),
        }),
      }),
    },
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  }),
}));
vi.mock("@/lib/server/guard", () => ({ requireProject: async () => true }));
vi.mock("@/lib/server/continuityAdmission", () => ({
  admitEpisodeContinuity: mocks.admitEpisodeContinuity,
}));
vi.mock("@/lib/server/defaultModels", () => ({ defaultModelRefForKind: () => "model_1" }));
vi.mock("@/lib/server/taskCreationPolicy", () => ({
  assertTaskEntrypoint: vi.fn(),
  resolveProjectTaskBinding: () => ({}),
}));
vi.mock("@/lib/server/dataObjects/generationStateTransitions", () => ({
  transitionTrackGeneration: vi.fn(),
}));

import { POST } from "@/app/api/projects/[projectId]/tracks/generate/route";

function request(trackIds: string[], confirmed = false): Request {
  return new Request("http://local.test/api/projects/prj_1/tracks/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ trackIds, confirmed }),
  });
}

const context = { params: Promise.resolve({ projectId: "prj_1" }) };

describe("continuity admission entrypoint runtime guards", () => {
  beforeEach(() => {
    mocks.rows = [];
    mocks.admitEpisodeContinuity.mockReset().mockReturnValue({
      ok: true,
      value: {
        decision: "ready",
        requiresConfirmation: false,
        errorCode: null,
        audit: { status: "pass", issues: [], remediation: [] },
      },
    });
    mocks.createOrReuseActive.mockReset().mockImplementation((input) => ({
      task: { id: `task_${input.relatedObject.id}`, state: "pending" },
      reused: false,
    }));
  });

  it("audits one episode once and projects the result to every selected track", async () => {
    mocks.rows = [
      {
        id: "track_1",
        order: 0,
        model: null,
        scriptEpisodeId: "episode_1",
        legacyScriptEpisodeId: null,
      },
      {
        id: "track_2",
        order: 1,
        model: null,
        scriptEpisodeId: "episode_1",
        legacyScriptEpisodeId: null,
      },
    ];

    const response = await POST(request(["track_1", "track_2"]), context);

    expect(response.status).toBe(200);
    expect(mocks.admitEpisodeContinuity).toHaveBeenCalledTimes(1);
    expect(mocks.admitEpisodeContinuity).toHaveBeenCalledWith(expect.anything(), {
      projectId: "prj_1",
      episodeId: "episode_1",
      confirmed: false,
    });
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(2);
  });

  it("reports a track without an episode and never queues it", async () => {
    mocks.rows = [
      {
        id: "track_orphan",
        order: 0,
        model: null,
        scriptEpisodeId: null,
        legacyScriptEpisodeId: null,
      },
    ];

    const response = await POST(request(["track_orphan"]), context);
    const body = await response.json();

    expect(body.failures).toEqual([
      {
        trackId: "track_orphan",
        code: "continuity_unavailable",
        message: "continuity_unavailable",
      },
    ]);
    expect(mocks.admitEpisodeContinuity).not.toHaveBeenCalled();
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it.each([
    ["confirm", "continuity_confirmation_required", false],
    ["blocked", "continuity_blocked", false],
    ["ready", null, true],
  ] as const)("投影 %s 决策且不绕过 admission", async (decision, code, queues) => {
    mocks.rows = [
      {
        id: "track_1",
        order: 0,
        model: null,
        scriptEpisodeId: "episode_1",
        legacyScriptEpisodeId: null,
      },
    ];
    mocks.admitEpisodeContinuity.mockReturnValue({
      ok: true,
      value: {
        decision,
        requiresConfirmation: decision === "confirm",
        errorCode: code,
        audit: { status: decision === "ready" ? "pass" : "fail", issues: [], remediation: [] },
      },
    });

    const response = await POST(request(["track_1"], true), context);
    const body = await response.json();

    expect(mocks.admitEpisodeContinuity).toHaveBeenCalledWith(expect.anything(), {
      projectId: "prj_1",
      episodeId: "episode_1",
      confirmed: true,
    });
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(queues ? 1 : 0);
    expect(body.failures).toHaveLength(queues ? 0 : 1);
    if (!queues) expect(body.failures[0]).toMatchObject({ trackId: "track_1", code });
  });
});
