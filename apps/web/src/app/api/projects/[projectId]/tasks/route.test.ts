import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: "project-1" })),
  taskList: vi.fn<(projectId: string) => unknown[]>(() => []),
  serverContext: vi.fn(() => ({
    db: { marker: "db" },
    taskCenter: { marker: "taskCenter", list: (projectId: string) => mocks.taskList(projectId) },
  })),
  retryFailedBatch: vi.fn(() => ({ retried: [], skipped: [] })),
  deleteTaskBatch: vi.fn(() => ({ deleted: [], skipped: [] })),
}));

vi.mock("@/lib/server/taskPresentation", () => ({
  withDisplayTaskModels: (_db: unknown, _projectId: string, rows: unknown[]) => rows,
}));
vi.mock("@/lib/server/taskThumbnail", () => ({
  resolveTaskThumbnails: () => new Map(),
}));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));
vi.mock("@/lib/server/taskRetry", () => ({
  retryFailedBatch: mocks.retryFailedBatch,
  deleteTaskBatch: mocks.deleteTaskBatch,
}));

import { GET, POST } from "./route";

const ctx = { params: Promise.resolve({ projectId: "project-1" }) };

function request(body: unknown): Request {
  return new Request("http://localhost/api/projects/project-1/tasks", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("task batch action route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("deletes the selected tasks through the batch action", async () => {
    const response = await POST(request({ action: "delete_batch", taskIds: ["t1", "t2"] }), ctx);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: [], skipped: [] });
    expect(mocks.deleteTaskBatch).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "taskCenter" }),
      ["t1", "t2"],
      "project-1",
    );
    expect(mocks.retryFailedBatch).not.toHaveBeenCalled();
  });

  it("still routes retry_batch through the retry path", async () => {
    const response = await POST(request({ action: "retry_batch", taskIds: ["t1"] }), ctx);
    expect(response.status).toBe(200);
    expect(mocks.retryFailedBatch).toHaveBeenCalledWith(
      mocks.serverContext.mock.results[0]?.value.db,
      expect.objectContaining({ marker: "taskCenter" }),
      ["t1"],
      "project-1",
    );
    expect(mocks.deleteTaskBatch).not.toHaveBeenCalled();
  });

  // Both batch actions share one id-list guard, so the rejection paths must stay
  // in lockstep: empty, oversized, malformed, and blank-id payloads never reach
  // the task center.
  it.each([
    ["an empty list", { action: "delete_batch", taskIds: [] }],
    ["a non-array list", { action: "delete_batch", taskIds: "t1" }],
    ["a blank id", { action: "delete_batch", taskIds: ["t1", "  "] }],
    [
      "an oversized list",
      { action: "delete_batch", taskIds: Array.from({ length: 51 }, (_, i) => `t${i}`) },
    ],
  ])("rejects %s for batch actions", async (_label, body) => {
    const response = await POST(request(body), ctx);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_input" });
    expect(mocks.deleteTaskBatch).not.toHaveBeenCalled();
    expect(mocks.retryFailedBatch).not.toHaveBeenCalled();
  });

  it("protects projects before reading the batch payload", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await POST(request({ action: "delete_batch", taskIds: ["t1"] }), ctx);
    expect(response.status).toBe(404);
    expect(mocks.serverContext).not.toHaveBeenCalled();
    expect(mocks.deleteTaskBatch).not.toHaveBeenCalled();
  });
});

function taskRow(id: string, state: string, createdAt: number) {
  return { id, state, createdAt, projectId: "project-1", type: "script_episode", payload: {} };
}

function listRequest(query = ""): Request {
  return new Request(`http://localhost/api/projects/project-1/tasks${query}`);
}

describe("task list route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "project-1" });
  });

  it("keeps old pending and running tasks even when 600 newer finished tasks exist", async () => {
    const rows = [
      taskRow("old-pending", "pending", 1),
      taskRow("old-running", "running", 2),
      ...Array.from({ length: 600 }, (_, i) => taskRow(`done-${i}`, "succeeded", 100 + i)),
    ];
    mocks.taskList.mockReturnValue(rows);
    const body = await (await GET(listRequest(), ctx)).json();
    const ids = body.tasks.map((task: { id: string }) => task.id);
    expect(ids).toContain("old-pending");
    expect(ids).toContain("old-running");
    expect(ids.length).toBe(202);
    expect(body.nextCursor).toEqual(expect.any(String));
  });

  it("pages finished tasks by limit and cursor without repeating active tasks", async () => {
    const rows = [
      taskRow("active", "running", 1),
      ...Array.from({ length: 5 }, (_, i) => taskRow(`done-${i}`, "failed", 10 + i)),
    ];
    mocks.taskList.mockReturnValue(rows);
    const first = await (await GET(listRequest("?limit=2"), ctx)).json();
    expect(first.tasks.map((t: { id: string }) => t.id)).toEqual(["done-4", "done-3", "active"]);
    const second = await (
      await GET(listRequest(`?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`), ctx)
    ).json();
    expect(second.tasks.map((t: { id: string }) => t.id)).toEqual(["done-2", "done-1"]);
    const third = await (
      await GET(listRequest(`?limit=2&cursor=${encodeURIComponent(second.nextCursor)}`), ctx)
    ).json();
    expect(third.tasks.map((t: { id: string }) => t.id)).toEqual(["done-0"]);
    expect(third.nextCursor).toBeNull();
  });

  it("rejects an unreadable cursor", async () => {
    const response = await GET(listRequest("?cursor=garbage"), ctx);
    expect(response.status).toBe(400);
  });
});
