import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(async () => ({ id: "p" })),
  deriveThreeViewPoses: vi.fn(),
  defaultModelRefForKind: vi.fn<
    (db: unknown, projectId: string, kind: string) => { providerId: string; model: string } | null
  >(() => ({ providerId: "provider", model: "model" })),
  assertTaskEntrypoint: vi.fn(),
  transitionAssetGeneration: vi.fn(),
  serverContext: vi.fn(() => ({
    db: {},
    taskCenter: { createOrReuseActive: mocks.createOrReuseActive },
  })),
  createOrReuseActive: vi.fn(),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/dataObjects/assetCommands", () => ({
  deriveThreeViewPoses: mocks.deriveThreeViewPoses,
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: mocks.defaultModelRefForKind,
}));
vi.mock("@/lib/server/taskCreationPolicy", () => ({
  assertTaskEntrypoint: mocks.assertTaskEntrypoint,
}));
vi.mock("@/lib/server/dataObjects/generationStateTransitions", () => ({
  transitionAssetGeneration: mocks.transitionAssetGeneration,
}));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));

import { POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "p", assetId: "asset_three_view" }) };

const poseRows = [
  { id: "pose_1", kind: "pose", name: "正面全身" },
  { id: "pose_2", kind: "pose", name: "半身近景" },
  { id: "pose_3", kind: "pose", name: "战斗姿态" },
];

describe("three-view derivation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deriveThreeViewPoses.mockReturnValue({ ok: true, value: poseRows, reused: false });
    mocks.createOrReuseActive.mockReturnValue({ task: { id: "task_1" }, reused: true });
  });

  it("creates the three canonical rows, resolves a model, and submits one task per row", async () => {
    mocks.createOrReuseActive.mockReturnValue({ task: { id: "task_1" }, reused: false });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      derivedAssets: poseRows,
      taskSubmission: {
        taskIds: ["task_1", "task_1", "task_1"],
        createdTaskIds: ["task_1", "task_1", "task_1"],
        deduped: false,
      },
    });
    expect(mocks.deriveThreeViewPoses).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ projectId: "p", actor: "user", source: "api" }),
      "asset_three_view",
    );
    expect(mocks.defaultModelRefForKind).toHaveBeenCalledWith({}, "p", "image");
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(3);
    expect(mocks.transitionAssetGeneration).toHaveBeenCalledTimes(3);
  });

  it("reuses an active task without re-queueing the transition", async () => {
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      derivedAssets: poseRows,
      reused: false,
      taskSubmission: { taskIds: ["task_1", "task_1", "task_1"], deduped: true },
    });
    expect(mocks.createOrReuseActive).toHaveBeenCalledTimes(3);
    expect(mocks.transitionAssetGeneration).not.toHaveBeenCalled();
  });

  it("returns 409 when no image model is configured", async () => {
    mocks.defaultModelRefForKind.mockReturnValue(null);
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "model_not_configured" });
    expect(mocks.createOrReuseActive).not.toHaveBeenCalled();
  });

  it("maps a non-three-view asset to a client error", async () => {
    mocks.deriveThreeViewPoses.mockReturnValue({
      ok: false,
      code: "invalid_transition",
      message: "Only a character asset marked three_view can derive poses",
    });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_transition" });
  });
});
