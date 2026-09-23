import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createOrReuseActive: vi.fn(),
  admitGenerationConsumer: vi.fn(),
}));

vi.mock("./context", () => ({
  serverContext: () => ({ db: {}, taskCenter: { createOrReuseActive: mocks.createOrReuseActive } }),
}));
vi.mock("./continuityGenerationConsumers", () => ({
  admitGenerationConsumer: mocks.admitGenerationConsumer,
}));
vi.mock("./taskCreationPolicy", () => ({
  resolveProjectTaskBinding: () => ({}),
}));
vi.mock("./defaultModels", () => ({
  defaultModelRefForTaskType: () => "video-model",
}));

import { stateAccess } from "./agent";

describe("Agent continuity admission runtime guard", () => {
  beforeEach(() => {
    mocks.createOrReuseActive.mockReset();
    mocks.admitGenerationConsumer.mockReset();
  });

  it("fails closed before queueing when shared admission cannot read the target", async () => {
    mocks.admitGenerationConsumer.mockReturnValue({ ok: false, code: "continuity_unavailable" });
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
  ] as const)("keeps the shared %s decision before queueing", async (decision, code, queues) => {
    const admission = {
      decision,
      requiresConfirmation: decision === "confirm",
      errorCode: code,
      audit: { status: decision === "ready" ? "pass" : "fail", items: [] },
    };
    mocks.admitGenerationConsumer.mockReturnValue({
      ok: true,
      value: admission,
    });
    mocks.createOrReuseActive.mockReturnValue({
      task: { id: "task_1", state: "pending" },
      reused: false,
    });

    const confirmation = {
      confirmed: true,
      actor: "usr_1",
      reason: "Accepted the visual warning.",
    };
    const result = await stateAccess("prj_1").createTask({
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "track_1" },
      description: "Generate video",
      payload: { confirmation },
    });

    expect(mocks.admitGenerationConsumer).toHaveBeenCalledWith(
      {},
      {
        projectId: "prj_1",
        target: { kind: "video_track", videoTrackId: "track_1" },
        confirmed: true,
        actor: "usr_1",
        reason: "Accepted the visual warning.",
      },
    );
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(queues ? 1 : 0);
    if (queues) expect(result).toMatchObject({ taskId: "task_1", state: "pending" });
    else expect(result).toMatchObject({ error: code, admission: { decision } });
  });

  it("does not let a bare boolean masquerade as confirmation provenance", async () => {
    mocks.admitGenerationConsumer.mockReturnValue({
      ok: true,
      value: {
        decision: "requires_confirmation",
        errorCode: "continuity_confirmation_required",
      },
    });
    const result = await stateAccess("prj_1").createTask({
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "track_1" },
      description: "Generate video",
      payload: { confirmed: true },
    });
    expect(mocks.admitGenerationConsumer).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ confirmed: undefined, actor: undefined, reason: undefined }),
    );
    expect(result).toMatchObject({ error: "continuity_confirmation_required" });
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });
});
