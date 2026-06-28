import { describe, expect, it } from "vitest";
import { TaskType } from "../enums.js";
import {
  allTaskCapabilities,
  assertTaskCreatable,
  taskAvailability,
  taskCapability,
} from "../taskCapabilities.js";

describe("task capabilities", () => {
  it("defines one capability for every TaskType", () => {
    const capabilities = allTaskCapabilities();

    expect(capabilities.map((capability) => capability.type).sort()).toEqual(
      TaskType.options.slice().sort(),
    );
  });

  it("allows agent-created media and audio tasks that are real product actions", () => {
    for (const type of [
      "asset_image_generation",
      "derived_asset_generation",
      "storyboard_image_generation",
      "image_flow_generation",
      "video_generation",
      "voice_binding",
      "tts_generation",
    ] as const) {
      expect(assertTaskCreatable({ type, entrypoint: "agent_tool" })).toMatchObject({
        ok: true,
        capability: { type, agentCreatable: true },
      });
    }
  });

  it("allows chapter writing through its guarded page, agent, and worker-chain entrypoints", () => {
    for (const entrypoint of ["page_route", "agent_tool", "worker_internal"] as const) {
      expect(assertTaskCreatable({ type: "chapter_writing", entrypoint })).toMatchObject({
        ok: true,
        capability: { type: "chapter_writing" },
      });
    }
  });

  it("routes prompt_generation through the standard prompt service instead of the agent task tool", () => {
    expect(taskCapability("prompt_generation")).toMatchObject({
      availability: "internal",
      creatableEntrypoints: ["standard_prompt_service"],
      replacement: "generate_object_prompt",
    });
    expect(assertTaskCreatable({ type: "prompt_generation", entrypoint: "agent_tool" })).toEqual({
      ok: false,
      error: {
        code: "wrong_entrypoint",
        type: "prompt_generation",
        expected: ["standard_prompt_service"],
      },
    });
  });

  it("keeps video_prompt_generation as worker-only legacy drain and disables export creation", () => {
    expect(taskAvailability("video_prompt_generation")).toBe("legacy");
    expect(
      assertTaskCreatable({ type: "video_prompt_generation", entrypoint: "agent_tool" }),
    ).toEqual({
      ok: false,
      error: {
        code: "legacy_task_type",
        type: "video_prompt_generation",
        replacement: "generate_object_prompt",
      },
    });

    expect(taskAvailability("export")).toBe("disabled");
    expect(assertTaskCreatable({ type: "export", entrypoint: "agent_tool" })).toEqual({
      ok: false,
      error: {
        code: "disabled_task_type",
        type: "export",
        reason:
          "Export is not available in this build yet; use the video tracks workspace until delivery export is wired.",
      },
    });
  });
});
