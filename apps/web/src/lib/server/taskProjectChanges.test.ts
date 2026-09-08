import { describe, expect, it } from "vitest";
import { taskProjectChanges } from "./taskProjectChanges";

describe("taskProjectChanges", () => {
  it("regression: emits one task change without duplicating project invalidation policy", () => {
    expect(taskProjectChanges("p1")).toEqual([{ domain: "tasks", projectId: "p1" }]);
  });

  it("is deterministic and does not require task type, state, object, or database context", () => {
    expect(taskProjectChanges("project-with-any-task-type")).toEqual(
      taskProjectChanges("project-with-any-task-type"),
    );
  });
});
