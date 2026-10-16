import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockCreativeDocumentTaskError extends Error {
    constructor(
      readonly code: string,
      readonly status: number,
    ) {
      super(code);
    }
  }
  return {
    enqueueClipPlanGeneration: vi.fn(),
    CreativeDocumentTaskError: MockCreativeDocumentTaskError,
  };
});

vi.mock("@/lib/server/creativeDocumentTasks", () => ({
  enqueueClipPlanGeneration: mocks.enqueueClipPlanGeneration,
  CreativeDocumentTaskError: mocks.CreativeDocumentTaskError,
}));
vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => ({ id: "p" })) }));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: {}, taskCenter: {} })),
}));

import { POST } from "./route";

function request(body: unknown) {
  return new Request("http://localhost/api/projects/p/clip-plan/rows/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("clip plan generation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enqueueClipPlanGeneration.mockReturnValue({ task: { id: "task_clip_plan_1" } });
  });

  it("rejects counts outside the 1..50 append contract", async () => {
    const response = await POST(request({ count: 0 }), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(response.status).toBe(400);
    expect(mocks.enqueueClipPlanGeneration).not.toHaveBeenCalled();
  });

  it("returns 202 with the existing task center id", async () => {
    const response = await POST(request({ count: 3, hint: "focus on the relic" }), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ taskId: "task_clip_plan_1" });
    expect(mocks.enqueueClipPlanGeneration).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "p",
      { count: 3, hint: "focus on the relic" },
    );
  });

  it("maps a missing complete skeleton to the explicit 409 prerequisite", async () => {
    mocks.enqueueClipPlanGeneration.mockImplementationOnce(() => {
      throw new mocks.CreativeDocumentTaskError("clip_plan_skeleton_required", 409);
    });
    const response = await POST(request({ count: 1 }), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "clip_plan_skeleton_required" });
  });
});
