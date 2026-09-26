import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: "project-1" })),
  serverContext: vi.fn(() => ({
    db: { marker: "db" },
    taskCenter: { marker: "taskCenter" },
  })),
  retryFailedBatch: vi.fn(() => ({ retried: [], skipped: [] })),
  deleteTaskBatch: vi.fn(() => ({ deleted: [], skipped: [] })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));
vi.mock("@/lib/server/taskRetry", () => ({
  retryFailedBatch: mocks.retryFailedBatch,
  deleteTaskBatch: mocks.deleteTaskBatch,
}));

import { POST } from "./route";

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
      mocks.serverContext.mock.results[0]?.value.taskCenter,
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
      mocks.serverContext.mock.results[0]?.value.taskCenter,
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
