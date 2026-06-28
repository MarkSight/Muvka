import { describe, expect, it } from "vitest";
import {
  assertSkillInvocable,
  resolveWorkflowIntent,
  visibleSkillsForRoute,
  visibleTasksForRoute,
} from "../workflowPolicy.js";

describe("workflow policy", () => {
  it("routes explicit media task creation to the matching executable stage", () => {
    expect(
      resolveWorkflowIntent({
        text: "给这个角色生成图片",
        surface: "assets",
        target: { kind: "asset", id: "asset_1" },
        taskType: "asset_image_generation",
      }),
    ).toMatchObject({
      stage: "asset",
      role: "executor",
      completionContract: "task_enqueue",
      taskCreatableByAgent: true,
      missingPrerequisites: [],
    });
  });

  it("keeps prompt generation out of direct agent task creation", () => {
    expect(
      resolveWorkflowIntent({
        text: "重新生成这条视频提示词",
        surface: "production",
        target: { kind: "video_track", id: "trk_1" },
        taskType: "prompt_generation",
      }),
    ).toMatchObject({
      stage: "video",
      completionContract: "task_enqueue",
      taskCreatableByAgent: false,
    });
  });

  it("reports missing targets instead of guessing a production episode", () => {
    expect(
      resolveWorkflowIntent({
        text: "给这一集生成分镜",
        surface: "production",
      }),
    ).toMatchObject({
      stage: "production",
      missingPrerequisites: ["scriptEpisodeId"],
    });
  });

  it("routes review wording to supervisor output instead of task creation", () => {
    expect(
      resolveWorkflowIntent({
        text: "检查这一集分镜和资产是否一致",
        surface: "production",
        target: { kind: "script_episode", id: "ep_1" },
      }),
    ).toMatchObject({
      stage: "production",
      role: "supervisor",
      completionContract: "review_report",
      taskCreatableByAgent: false,
    });
  });

  it("filters visible skills by explicit workflow metadata", () => {
    const route = resolveWorkflowIntent({
      text: "缁欒繖闆嗗仛鐢熶骇瑙勫垝",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });
    const visible = visibleSkillsForRoute(route, [
      {
        name: "production-plan",
        description: "Plan production",
        execution: "inject",
        instructions: "",
        markartland: { stage: "production", roles: ["planner"], skillKind: "planner" },
        enabled: true,
        version: 1,
      },
      {
        name: "script-write",
        description: "Write script",
        execution: "inject",
        instructions: "",
        markartland: { stage: "script", roles: ["executor"], skillKind: "executor" },
        allowedTools: ["write_project_state"],
        enabled: true,
        version: 1,
      },
    ]);

    expect(visible).toEqual([{ name: "production-plan", description: "Plan production" }]);
  });

  it("keeps internal task types out of the route-visible agent task catalog", () => {
    const route = resolveWorkflowIntent({
      text: "给这个角色生成图像",
      surface: "assets",
      target: { kind: "asset", id: "asset_1" },
    });

    expect(visibleTasksForRoute(route)).toContain("asset_image_generation");
    expect(visibleTasksForRoute(route)).not.toContain("prompt_generation");
    expect(visibleTasksForRoute(route)).not.toContain("export");
  });

  it("returns recoverable skill policy errors for wrong-stage model invocations", () => {
    const route = resolveWorkflowIntent({
      text: "缁欒繖闆嗗仛鐢熶骇瑙勫垝",
      surface: "production",
      target: { kind: "script_episode", id: "ep_1" },
    });

    expect(
      assertSkillInvocable(route, {
        name: "script-write",
        description: "Write script",
        execution: "inject",
        instructions: "",
        markartland: { stage: "script", roles: ["executor"], skillKind: "executor" },
        allowedTools: ["write_project_state"],
        enabled: true,
        version: 1,
      }),
    ).toEqual({
      ok: false,
      error: { code: "wrong_stage", skillName: "script-write" },
    });
  });
});
