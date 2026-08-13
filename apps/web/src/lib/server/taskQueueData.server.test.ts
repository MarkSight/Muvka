import { beforeEach, describe, expect, it, vi } from "vitest";

type MockTask = {
  id: string;
  projectId: string;
  type: string;
  relatedObject: { kind: string; id: string } | null;
  model: string | null;
  description: string;
  state: string;
  startTime: number;
  endTime: number;
  failureReason: string | null;
  retryCount: number;
  maxRetries: number;
  payload: Record<string, unknown>;
  createdAt: number;
};

const mocks = vi.hoisted(() => {
  const taskCenter = {
    list: vi.fn<() => MockTask[]>(() => []),
    cancelAll: vi.fn<() => { cancelled: number }>(() => ({ cancelled: 2 })),
  };
  return {
    requireProject: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: "project-1" })),
    readJsonBodyOrNull: vi.fn(),
    resolveTaskThumbnails: vi.fn<() => Map<string, string | null>>(
      () => new Map<string, string | null>(),
    ),
    withDisplayTaskModels: vi.fn((_db: unknown, _projectId: string, rows: MockTask[]) => rows),
    retryFailedBatch: vi.fn<
      (
        db: unknown,
        taskCenter: unknown,
        ids: string[],
        projectId: string,
      ) => {
        retried: unknown[];
        skipped: { id: string; reason: string }[];
      }
    >(() => ({ retried: [], skipped: [] })),
    taskCenter,
    context: { db: {}, taskCenter },
  };
});

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/requestSecurity", () => ({
  readJsonBodyOrNull: mocks.readJsonBodyOrNull,
}));
vi.mock("@/lib/server/taskThumbnail", () => ({
  resolveTaskThumbnails: mocks.resolveTaskThumbnails,
}));
vi.mock("@/lib/server/taskPresentation", () => ({
  withDisplayTaskModels: mocks.withDisplayTaskModels,
}));
vi.mock("@/lib/server/taskRetry", () => ({ retryFailedBatch: mocks.retryFailedBatch }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => mocks.context }));

import { GET, POST } from "../../app/api/projects/[projectId]/tasks/route";

const ctx = { params: Promise.resolve({ projectId: "project-1" }) };

describe("tasks queue data route contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "project-1" });
    mocks.readJsonBodyOrNull.mockReturnValue({ action: "cancel_unfinished" });
    mocks.taskCenter.list.mockReturnValue([
      {
        id: "task-1",
        projectId: "project-1",
        type: "export",
        relatedObject: { kind: "asset", id: "asset-1" },
        model: null,
        description: "Export",
        state: "failed",
        startTime: 1,
        endTime: 2,
        failureReason: null,
        retryCount: 0,
        maxRetries: 2,
        payload: {},
        createdAt: 1,
      },
    ]);
    mocks.withDisplayTaskModels.mockImplementation((_db, _projectId, rows) => rows);
    mocks.resolveTaskThumbnails.mockReturnValue(new Map([["task-1", "asset.png"]]));
    mocks.retryFailedBatch.mockReturnValue({ retried: [], skipped: [] });
  });

  it("preserves the existing project task query and decorates thumbnails", async () => {
    const response = await GET(new Request("http://localhost"), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      tasks: [{ id: "task-1", model: null, thumbnailPath: "asset.png" }],
    });
    expect(mocks.taskCenter.list).toHaveBeenCalledWith("project-1");
    expect(mocks.resolveTaskThumbnails).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing cancel_unfinished action", async () => {
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ cancelled: 2 });
    expect(mocks.taskCenter.cancelAll).toHaveBeenCalledWith("project-1");
  });

  it.each([
    { action: "retry_batch", taskIds: [] },
    { action: "retry_batch", taskIds: ["task-1", 42] },
    { action: "retry_batch", taskIds: Array.from({ length: 51 }, (_, index) => `task-${index}`) },
  ])("rejects structurally invalid retry batches: %j", async (body) => {
    mocks.readJsonBodyOrNull.mockReturnValue(body);
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_input" });
    expect(mocks.retryFailedBatch).not.toHaveBeenCalled();
  });

  it("delegates a valid retry batch and returns the structured result", async () => {
    const result = {
      retried: [{ id: "task-1" }],
      skipped: [{ id: "task-2", reason: "not_found" }],
    };
    mocks.readJsonBodyOrNull.mockReturnValue({
      action: "retry_batch",
      taskIds: ["task-1", "task-2"],
    });
    mocks.retryFailedBatch.mockReturnValue(result);
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(result);
    expect(mocks.retryFailedBatch).toHaveBeenCalledWith(
      mocks.context.db,
      mocks.taskCenter,
      ["task-1", "task-2"],
      "project-1",
    );
  });

  it("does not cross the project guard", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost"), ctx);
    expect(response.status).toBe(404);
    expect(mocks.taskCenter.list).not.toHaveBeenCalled();
  });

  it("maps missing thumbnails to null for every task row", async () => {
    mocks.taskCenter.list.mockReturnValueOnce([
      { ...mocks.taskCenter.list.mock.results[0]?.value?.[0], id: "task-2" },
    ]);
    mocks.resolveTaskThumbnails.mockReturnValueOnce(new Map());
    const response = await GET(new Request("http://localhost"), ctx);
    await expect(response.json()).resolves.toMatchObject({
      tasks: [{ id: "task-2", thumbnailPath: null }],
    });
  });

  it("rejects an unsupported POST action", async () => {
    mocks.readJsonBodyOrNull.mockReturnValueOnce({ action: "unknown" });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "unsupported_action" });
  });

  it("rejects a blank task id in a retry batch", async () => {
    mocks.readJsonBodyOrNull.mockReturnValueOnce({ action: "retry_batch", taskIds: [" "] });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_input" });
  });

  it("accepts the maximum retry batch size", async () => {
    const taskIds = Array.from({ length: 50 }, (_, index) => `task-${index}`);
    mocks.readJsonBodyOrNull.mockReturnValueOnce({ action: "retry_batch", taskIds });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(mocks.retryFailedBatch).toHaveBeenCalledWith(
      mocks.context.db,
      mocks.taskCenter,
      taskIds,
      "project-1",
    );
  });

  it("does not retry when the project is unavailable", async () => {
    mocks.requireProject.mockResolvedValueOnce(null);
    mocks.readJsonBodyOrNull.mockReturnValueOnce({ action: "retry_batch", taskIds: ["task-1"] });
    const response = await POST(new Request("http://localhost", { method: "POST" }), ctx);
    expect(response.status).toBe(404);
    expect(mocks.retryFailedBatch).not.toHaveBeenCalled();
  });

  it("passes all rows through the shared display-model owner", async () => {
    await GET(new Request("http://localhost"), ctx);
    expect(mocks.withDisplayTaskModels).toHaveBeenCalledWith(
      mocks.context.db,
      "project-1",
      expect.arrayContaining([expect.objectContaining({ id: "task-1" })]),
    );
  });
});
