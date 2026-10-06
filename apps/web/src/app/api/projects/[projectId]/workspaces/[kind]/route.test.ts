import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  saveScriptWorkspace: vi.fn(),
  row: { id: "sws_clip", projectId: "p", kind: "clip_plan", content: "rows", structured: {} },
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: vi.fn(async () => ({ id: "p" })) }));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ get: () => mocks.row }),
        }),
      }),
    },
  })),
}));
vi.mock("@/lib/server/dataObjects/documentCommands", () => ({
  saveScriptWorkspace: mocks.saveScriptWorkspace,
}));

import { GET, PUT } from "./route";

describe("project clip plan workspace route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saveScriptWorkspace.mockReturnValue({ ok: true, value: mocks.row, version: 1 });
  });

  it("reads and writes clip_plan through the existing workspace owner", async () => {
    const getResponse = await GET(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", kind: "clip_plan" }),
    });
    expect(getResponse.status).toBe(200);
    expect(await getResponse.json()).toEqual({ workspace: mocks.row });

    const putResponse = await PUT(
      new Request("http://localhost", {
        method: "PUT",
        body: JSON.stringify({ content: "rows", structured: { rows: [] }, expectedVersion: 0 }),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ projectId: "p", kind: "clip_plan" }) },
    );
    expect(putResponse.status).toBe(200);
    expect(mocks.saveScriptWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ kind: "clip_plan", structured: { rows: [] } }),
    );
  });

  it("reads and saves branch_graph through the same script workspace owner", async () => {
    const getResponse = await GET(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", kind: "branch_graph" }),
    });
    expect(getResponse.status).toBe(200);

    const putResponse = await PUT(
      new Request("http://localhost", {
        method: "PUT",
        body: JSON.stringify({ content: '{"nodes":[],"edges":[]}' }),
        headers: { "Content-Type": "application/json" },
      }),
      { params: Promise.resolve({ projectId: "p", kind: "branch_graph" }) },
    );
    expect(putResponse.status).toBe(200);
    expect(mocks.saveScriptWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ kind: "branch_graph" }),
    );
  });

  it("keeps unknown workspace kinds rejected", async () => {
    const response = await GET(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p", kind: "unknown" }),
    });
    expect(response.status).toBe(400);
  });
});
