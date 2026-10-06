import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: "project-1" })),
  get: vi.fn<(id: string) => unknown>(),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: {}, taskCenter: { get: mocks.get } }),
}));
vi.mock("@/lib/server/taskPresentation", () => ({
  withDisplayTaskModels: (_db: unknown, _projectId: string, rows: unknown[]) => rows,
}));
vi.mock("@/lib/server/taskThumbnail", () => ({
  resolveTaskThumbnails: () => new Map(),
}));

import { GET } from "./route";

const ctx = (taskId: string) => ({ params: Promise.resolve({ projectId: "project-1", taskId }) });
const req = new Request("http://localhost/api/projects/project-1/tasks/t1");

describe("single task GET route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the decorated task row", async () => {
    mocks.get.mockReturnValue({ id: "t1", projectId: "project-1", payload: { a: 1 } });
    const response = await GET(req, ctx("t1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.task).toMatchObject({ id: "t1", payload: { a: 1 }, thumbnailPath: null });
  });

  it("answers 404 for a task of another project", async () => {
    mocks.get.mockReturnValue({ id: "t1", projectId: "project-2", payload: {} });
    expect((await GET(req, ctx("t1"))).status).toBe(404);
  });

  it("answers 404 for a missing task and for an invisible project", async () => {
    mocks.get.mockReturnValue(undefined);
    expect((await GET(req, ctx("nope"))).status).toBe(404);
    mocks.requireProject.mockResolvedValueOnce(null);
    expect((await GET(req, ctx("t1"))).status).toBe(404);
  });
});
