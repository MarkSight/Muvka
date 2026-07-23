import { describe, expect, it } from "vitest";
import type { ScenarioWorkflowModel } from "../workflowObject.js";
import {
  extractScenarioNodeId,
  isScenarioNodeStageId,
  scenarioWorkflowStage,
  workflowStage,
} from "../workflowStage.js";

/**
 * Minimal video_course scenario model for testing scenarioWorkflowStage.
 * Mirrors the structure in apps/web/src/lib/scenarios/registry.ts.
 */
const VIDEO_COURSE_MODEL: ScenarioWorkflowModel = {
  objectGraph: {
    objects: ["project", "lesson", "slide", "instructor_avatar", "video_track"],
    relations: [
      { from: "project", to: "lesson", type: "owns" },
      { from: "lesson", to: "slide", type: "owns" },
    ],
  },
  stageGraph: {
    nodes: [
      {
        id: "course_outline",
        type: "input",
        label: "Course outline",
        inputObjects: [],
        outputObjects: ["lesson"],
        actions: ["edit"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "lesson_plan",
        type: "generate",
        label: "Lesson plan",
        inputObjects: ["lesson"],
        outputObjects: ["slide"],
        actions: ["generate_text"],
        reviewGateId: null,
        parallel: false,
        when: null,
      },
      {
        id: "course_review",
        type: "review",
        label: "Course review",
        inputObjects: ["video_track"],
        outputObjects: ["review_note"],
        actions: ["review"],
        reviewGateId: "course_review",
        parallel: false,
        when: null,
      },
    ],
    edges: [
      { from: "course_outline", to: "lesson_plan", condition: null },
      { from: "lesson_plan", to: "course_review", condition: null },
    ],
  },
  capabilityBindings: [
    {
      nodeId: "lesson_plan",
      skillSlots: ["workflow_skill"],
      taskTypes: ["creative_document_generation"],
      providerKinds: ["text"],
    },
  ],
  reviewGates: [
    {
      id: "course_review",
      label: "Course review",
      objectIds: ["lesson", "slide", "video_track"],
      requiredBefore: ["delivery_asset"],
      approvers: [],
      timeoutHours: null,
      autoApproveOnTimeout: false,
      conditions: [],
    },
  ],
};

describe("scenarioWorkflowStage", () => {
  it("derives a stage from a video_course input node", () => {
    const stage = scenarioWorkflowStage(VIDEO_COURSE_MODEL, "course_outline");
    expect(stage.id).toBe("scn:course_outline");
    expect(stage.roles).toContain("planner");
    expect(stage.roles).toContain("executor");
    expect(stage.requiredState).toEqual([]);
    expect(stage.allowedTaskTypes).toEqual([]);
  });

  it("derives a stage from a video_course generate node with bindings", () => {
    const stage = scenarioWorkflowStage(VIDEO_COURSE_MODEL, "lesson_plan");
    expect(stage.id).toBe("scn:lesson_plan");
    expect(stage.roles).toContain("planner");
    expect(stage.roles).toContain("executor");
    expect(stage.roles).toContain("supervisor");
    expect(stage.requiredState).toEqual(["lesson"]);
    expect(stage.allowedTaskTypes).toEqual(["creative_document_generation"]);
  });

  it("derives a stage from a review node with supervisor role", () => {
    const stage = scenarioWorkflowStage(VIDEO_COURSE_MODEL, "course_review");
    expect(stage.id).toBe("scn:course_review");
    expect(stage.roles).toContain("supervisor");
    expect(stage.requiredState).toEqual(["video_track"]);
  });

  it("throws for unknown node id", () => {
    expect(() => scenarioWorkflowStage(VIDEO_COURSE_MODEL, "nonexistent")).toThrow(
      "Unknown scenario stage node: nonexistent",
    );
  });
});

describe("isScenarioNodeStageId", () => {
  it("returns true for scn: prefixed ids", () => {
    expect(isScenarioNodeStageId("scn:lesson_plan")).toBe(true);
    expect(isScenarioNodeStageId("scn:course_outline")).toBe(true);
  });

  it("returns false for builtin stage ids", () => {
    expect(isScenarioNodeStageId("project")).toBe(false);
    expect(isScenarioNodeStageId("novel")).toBe(false);
    expect(isScenarioNodeStageId("delivery")).toBe(false);
  });
});

describe("extractScenarioNodeId", () => {
  it("extracts node id from scenario stage id", () => {
    expect(extractScenarioNodeId("scn:lesson_plan")).toBe("lesson_plan");
    expect(extractScenarioNodeId("scn:course_outline")).toBe("course_outline");
  });

  it("returns null for builtin stage ids", () => {
    expect(extractScenarioNodeId("project")).toBeNull();
    expect(extractScenarioNodeId("novel")).toBeNull();
  });
});

describe("builtin workflowStage unchanged", () => {
  it("still resolves builtin stages correctly", () => {
    const novel = workflowStage("novel");
    expect(novel.id).toBe("novel");
    expect(novel.allowedTaskTypes).toContain("chapter_writing");
  });

  it("throws for scn: ids (must use scenarioWorkflowStage)", () => {
    expect(() => workflowStage("scn:lesson_plan" as never)).toThrow("Unknown workflow stage");
  });
});
