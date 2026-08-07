import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  importAsset: vi.fn(),
  requireProject: vi.fn(),
  db: {
    select: vi.fn(),
  },
  sourceAsset: {
    id: "ast_source",
    projectId: "prj_source",
    type: "character",
    name: "Hero",
    filePath: "/data/game/hero.mp4",
    referenceImagePath: "/data/game/hero.png",
    generatedImagePath: null,
    structured: {
      provenance: "imported",
      featureCard: { imageSha256: "a".repeat(64), source: "vision" },
    },
  },
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.db }),
}));
vi.mock("@/lib/server/dataObjects/assetCommands", () => ({
  importAsset: mocks.importAsset,
}));
vi.mock("@markartland/shared", () => ({ newId: () => "op_import" }));

import { POST } from "./route";

const context = { params: Promise.resolve({ projectId: "prj_target" }) };

function request(body: unknown) {
  return new Request("http://localhost/api/projects/prj_target/assets/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("existing asset import route contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_target" });
    mocks.db.select.mockReturnValue({
      from: () => ({
        where: () => ({ get: () => mocks.sourceAsset }),
      }),
    });
    mocks.importAsset.mockReturnValue({
      ok: true,
      value: {
        ...mocks.sourceAsset,
        id: "ast_imported",
        projectId: "prj_target",
      },
    });
  });

  it("passes source media paths and feature-card sha to the existing import owner", async () => {
    const response = await POST(
      request({ sourceProjectId: "prj_source", sourceAssetId: "ast_source" }),
      context,
    );

    expect(response.status).toBe(200);
    expect(mocks.importAsset).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectId: "prj_target", actor: "user", source: "api" }),
      expect.objectContaining({
        filePath: mocks.sourceAsset.filePath,
        referenceImagePath: mocks.sourceAsset.referenceImagePath,
        structured: expect.objectContaining({
          featureCard: expect.objectContaining({ imageSha256: "a".repeat(64) }),
        }),
      }),
    );
    expect(mocks.importAsset.mock.calls[0]?.[2]).toBe(mocks.sourceAsset);
  });

  it("rejects a source asset that is not in the selected source project", async () => {
    mocks.db.select.mockReturnValue({
      from: () => ({
        where: () => ({ get: () => undefined }),
      }),
    });

    const response = await POST(
      request({ sourceProjectId: "prj_source", sourceAssetId: "ast_other" }),
      context,
    );

    expect(response.status).toBe(404);
    expect(mocks.importAsset).not.toHaveBeenCalled();
  });
});
