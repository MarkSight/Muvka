import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeBatchTask = { id: string; payload?: { batchId?: string } };

const mocks = vi.hoisted(() => ({
  requestPromoBatchStop: vi.fn(),
  replayPromoBatchHandoffs: vi.fn(() => [] as string[]),
  requireProject: vi.fn(async () => ({ id: "p" })),
  serverContext: vi.fn(),
  batchRow: {
    id: "batch_1",
    projectId: "p",
    name: "Batch",
    params: {},
    state: "pending",
    stopRequested: false,
    createdAt: 1,
    updatedAt: 1,
  },
  updateCalls: 0,
  taskCenter: {
    list: vi.fn(() => [] as FakeBatchTask[]),
    cancel: vi.fn(),
    retry: vi.fn(),
  },
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));
vi.mock("@/lib/server/dataObjects/promoBatchCommands", () => ({
  requestPromoBatchStop: mocks.requestPromoBatchStop,
}));
vi.mock("@/lib/server/promoBatchOrchestrator", () => ({
  replayPromoBatchHandoffs: mocks.replayPromoBatchHandoffs,
}));

import { POST as resume } from "./resume/route";
import { POST as retryFailed } from "./retry-failed/route";
import { POST as stop } from "./stop/route";

const params = { params: Promise.resolve({ projectId: "p", batchId: "batch_1" }) };
const request = () =>
  new Request("http://localhost/api/projects/p/batches/batch_1/action", { method: "POST" });

describe("promo batch actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(mocks.batchRow, {
      state: "pending",
      stopRequested: false,
      updatedAt: 1,
    });
    mocks.updateCalls = 0;
    mocks.requestPromoBatchStop.mockReturnValue({
      ok: true,
      value: { id: "batch_1", projectId: "p", state: "stopping", stopRequested: true },
      reused: false,
    });
    mocks.replayPromoBatchHandoffs.mockReturnValue([]);
    const db = {
      select: () => ({
        from: () => ({ where: () => ({ get: () => ({ ...mocks.batchRow }) }) }),
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: () => ({
            run: () => {
              mocks.updateCalls += 1;
              Object.assign(mocks.batchRow, patch);
            },
          }),
        }),
      }),
      $client: {
        transaction: (fn: () => void) => ({ immediate: () => fn() }),
      },
    };
    mocks.serverContext.mockReturnValue({
      db,
      taskCenter: mocks.taskCenter,
    });
  });

  it("makes stop idempotent across two calls", async () => {
    mocks.requestPromoBatchStop
      .mockReturnValueOnce({
        ok: true,
        value: { id: "batch_1", projectId: "p", state: "stopping", stopRequested: true },
        reused: false,
      })
      .mockReturnValueOnce({
        ok: true,
        value: { id: "batch_1", projectId: "p", state: "stopping", stopRequested: true },
        reused: true,
      });
    mocks.taskCenter.list
      .mockReturnValueOnce([{ id: "task_1", payload: { batchId: "batch_1" } }])
      .mockReturnValueOnce([]);
    const first = await stop(request(), params);
    const second = await stop(request(), params);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(await second.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(mocks.requestPromoBatchStop).toHaveBeenCalledTimes(2);
    expect(mocks.taskCenter.cancel).toHaveBeenCalledTimes(1);
  });

  it("makes resume idempotent across two calls", async () => {
    Object.assign(mocks.batchRow, { state: "stopping", stopRequested: true });
    const first = await resume(request(), params);
    const second = await resume(request(), params);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(await second.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(mocks.updateCalls).toBe(1);
  });

  it("makes retry-failed idempotent across two calls", async () => {
    mocks.taskCenter.list
      .mockReturnValueOnce([{ id: "task_failed", payload: { batchId: "batch_1" } }])
      .mockReturnValueOnce([]);
    mocks.taskCenter.retry.mockReturnValue({ id: "task_failed", state: "pending" });
    const first = await retryFailed(request(), params);
    const second = await retryFailed(request(), params);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(await second.json()).toMatchObject({ batch: { id: "batch_1" } });
    expect(mocks.taskCenter.retry).toHaveBeenCalledTimes(1);
    expect(mocks.updateCalls).toBe(1);
  });

  it("replays successful phase-2 handoffs for a completed batch with failures", async () => {
    Object.assign(mocks.batchRow, { state: "completed_with_failures" });
    mocks.replayPromoBatchHandoffs.mockReturnValue(["task_keyframe"]);

    const response = await retryFailed(request(), params);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      batch: { id: "batch_1" },
      replayedTaskIds: ["task_keyframe"],
      reused: false,
    });
    expect(mocks.replayPromoBatchHandoffs).toHaveBeenCalledTimes(1);
    expect(mocks.updateCalls).toBe(1);
  });
});
