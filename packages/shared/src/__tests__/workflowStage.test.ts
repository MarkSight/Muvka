import { describe, expect, it } from "vitest";
import { TaskType } from "../enums.js";
import { WORKFLOW_STAGES, workflowStage } from "../workflowStage.js";

describe("workflow stages", () => {
  it("defines the complete AI comic-drama production stage set", () => {
    expect(WORKFLOW_STAGES.map((stage) => stage.id)).toEqual([
      "project",
      "novel",
      "script",
      "production",
      "asset",
      "storyboard",
      "canvas",
      "video",
      "audio",
      "review",
      "delivery",
    ]);
  });

  it("only references valid TaskType values", () => {
    const valid = new Set(TaskType.options);

    for (const stage of WORKFLOW_STAGES) {
      for (const type of stage.allowedTaskTypes) {
        expect(valid.has(type), `${stage.id}:${type}`).toBe(true);
      }
    }
  });

  it("keeps disabled delivery export visible as delivery-stage intent but not public creation", () => {
    expect(workflowStage("delivery")).toMatchObject({
      id: "delivery",
      allowedTaskTypes: ["export"],
    });
  });

  it("storyboard 阶段允许参考片拉片任务（页面路由入口，Agent 不可直接创建）", () => {
    expect(workflowStage("storyboard")?.allowedTaskTypes).toContain("reference_breakdown");
  });
});
