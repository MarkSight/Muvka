import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { addTaskSubmission, emptyTaskSubmission } from "./taskSubmission";

const baseTask = {
  id: "tsk_1",
  projectId: "prj_1",
  scopeId: null,
  type: "asset_image_generation",
  relatedObject: { kind: "asset", id: "asset_1" },
  model: "image-model",
  description: "Generate image",
  state: "pending",
  startTime: null,
  endTime: null,
  workerOwner: null,
  workerHeartbeatAt: null,
  failureReason: null,
  retryCount: 0,
  maxRetries: 2,
  payload: {},
  createdAt: 1,
} satisfies TaskRow;

describe("taskSubmission", () => {
  it("keeps all submitted task ids while separating created and reused ids", () => {
    const response = emptyTaskSubmission();

    addTaskSubmission(response, { task: baseTask, reused: false });
    addTaskSubmission(response, { task: { ...baseTask, id: "tsk_2" }, reused: true });

    expect(response).toEqual({
      taskIds: ["tsk_1", "tsk_2"],
      createdTaskIds: ["tsk_1"],
      reusedTaskIds: ["tsk_2"],
      deduped: true,
    });
  });
});
