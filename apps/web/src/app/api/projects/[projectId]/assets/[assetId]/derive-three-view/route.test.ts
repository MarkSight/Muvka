import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(async () => ({ id: "p" })),
  deriveThreeViewPoses: vi.fn(),
  serverContext: vi.fn(() => ({ db: {} })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/dataObjects/assetCommands", () => ({
  deriveThreeViewPoses: mocks.deriveThreeViewPoses,
}));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));

import { POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "p", assetId: "asset_three_view" }) };

describe("three-view derivation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deriveThreeViewPoses.mockReturnValue({
      ok: true,
      value: [
        { id: "pose_1", kind: "pose", name: "正面全身" },
        { id: "pose_2", kind: "pose", name: "半身近景" },
        { id: "pose_3", kind: "pose", name: "战斗姿态" },
      ],
      reused: false,
    });
  });

  it("creates the three canonical rows and returns their ids", async () => {
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      derivedAssets: [
        { id: "pose_1", name: "正面全身" },
        { id: "pose_2", name: "半身近景" },
        { id: "pose_3", name: "战斗姿态" },
      ],
    });
    expect(mocks.deriveThreeViewPoses).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ projectId: "p", actor: "user", source: "api" }),
      "asset_three_view",
    );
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
