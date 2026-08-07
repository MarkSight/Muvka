import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  commitClipPlanRow: vi.fn(),
}));

vi.mock("@/lib/server/dataObjects/scriptEpisodeCommands", () => ({
  commitClipPlanRow: mocks.commitClipPlanRow,
}));
vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => ({ id: "p" })) }));
vi.mock("@/lib/server/context", () => ({ serverContext: vi.fn(() => ({ db: {} })) }));

import { POST } from "./route";

describe("clip plan commit route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns missing referenced assets as a 409 with ids", async () => {
    mocks.commitClipPlanRow.mockReturnValue({
      ok: false,
      error: "missing_assets",
      ids: ["ast_missing"],
    });
    const response = await POST(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", rowId: "row-1" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "missing_assets", ids: ["ast_missing"] });
  });

  it("creates a snapshot episode on first commit", async () => {
    mocks.commitClipPlanRow.mockReturnValue({
      ok: true,
      reused: false,
      episodeId: "ep-1",
      episode: 3,
    });
    const response = await POST(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", rowId: "row-1" }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ episodeId: "ep-1", episode: 3 });
  });

  it("returns the same episode on a repeated commit", async () => {
    mocks.commitClipPlanRow.mockReturnValue({
      ok: true,
      reused: true,
      episodeId: "ep-1",
      episode: 3,
    });
    const response = await POST(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", rowId: "row-1" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ episodeId: "ep-1", episode: 3 });
  });
});
