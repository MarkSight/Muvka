import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(),
  getDeliveryTimeline: vi.fn(),
  buildEditingProject: vi.fn(),
  createLocalMediaResolver: vi.fn(() => vi.fn()),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/deliveryTimeline", () => ({
  getDeliveryTimeline: mocks.getDeliveryTimeline,
}));
vi.mock("@/lib/server/editingProjectExport", () => ({
  buildEditingProject: mocks.buildEditingProject,
  createLocalMediaResolver: mocks.createLocalMediaResolver,
  assertEditingProjectWritable: (result: { missing: unknown[] }) => {
    if (result.missing.length > 0) throw new Error("editing_project_export_missing_media");
  },
}));

import { GET } from "./route";

const snapshot = {
  timeline: { id: "tl_1", projectId: "p", timelineKey: "main" },
  items: [],
  effectiveStatus: "succeeded" as const,
  stale: false,
  staleReason: null,
};

function req() {
  return new Request("http://localhost");
}

describe("delivery timeline editing-project export route (D-017)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "p" });
  });

  it("正常导出: returns xml, unmapped, and a filename on success", async () => {
    mocks.getDeliveryTimeline.mockReturnValue({ ok: true, value: snapshot });
    mocks.buildEditingProject.mockReturnValue({
      xml: "<fcpxml/>",
      missing: [],
      unmapped: [{ itemId: "a", field: "overlay" }],
    });

    const response = await GET(req(), {
      params: Promise.resolve({ projectId: "p", timelineId: "tl_1" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      xml: "<fcpxml/>",
      unmapped: [{ itemId: "a", field: "overlay" }],
      filename: "main.fcpxml",
    });
  });

  it("缺失媒体被拒: returns 422 with the missing list and produces no xml", async () => {
    mocks.getDeliveryTimeline.mockReturnValue({ ok: true, value: snapshot });
    mocks.buildEditingProject.mockReturnValue({
      xml: "",
      missing: [{ itemId: "b", reason: "media_file_missing" }],
      unmapped: [],
    });

    const response = await GET(req(), {
      params: Promise.resolve({ projectId: "p", timelineId: "tl_1" }),
    });
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toBe("editing_project_missing_media");
    expect(body.missing).toEqual([{ itemId: "b", reason: "media_file_missing" }]);
    expect(body.xml).toBeUndefined();
  });

  it("跨项目访问被拒: a timeline that doesn't belong to this project resolves not_found", async () => {
    mocks.getDeliveryTimeline.mockReturnValue({
      ok: false,
      code: "not_found",
      message: "Delivery timeline not found",
      retryable: false,
    });

    const response = await GET(req(), {
      params: Promise.resolve({ projectId: "p", timelineId: "tl_other_project" }),
    });
    expect(response.status).toBe(404);
    expect(mocks.buildEditingProject).not.toHaveBeenCalled();
  });

  it("rejects when the caller doesn't own the project at all", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(req(), {
      params: Promise.resolve({ projectId: "other", timelineId: "tl_1" }),
    });
    expect(response.status).toBe(404);
    expect(mocks.getDeliveryTimeline).not.toHaveBeenCalled();
  });
});
