import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertTaskEntrypoint } from "./taskCreationPolicy";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("task creation policy", () => {
  it("allows supported page and standard prompt entrypoints", () => {
    expect(() => assertTaskEntrypoint("video_generation", "page_route")).not.toThrow();
    expect(() =>
      assertTaskEntrypoint("prompt_generation", "standard_prompt_service"),
    ).not.toThrow();
    expect(() => assertTaskEntrypoint("chapter_writing", "worker_internal")).not.toThrow();
  });

  it("rejects disabled, legacy, and wrong-entrypoint task creation before TaskCenter", () => {
    expect(() => assertTaskEntrypoint("export", "page_route")).toThrow("disabled_task_type");
    expect(() => assertTaskEntrypoint("video_prompt_generation", "page_route")).toThrow(
      "legacy_task_type",
    );
    expect(() => assertTaskEntrypoint("prompt_generation", "page_route")).toThrow(
      "wrong_entrypoint",
    );
  });

  it("keeps web task creation owners wired to the shared entrypoint guard", () => {
    const owners = [
      "src/lib/server/agent.ts",
      "src/lib/server/creativeDocumentTasks.ts",
      "src/lib/server/novelTasks.ts",
      "src/lib/server/promptGeneration.ts",
      "src/lib/server/workers.ts",
      "src/app/api/projects/[projectId]/assets/generate/route.ts",
      "src/app/api/projects/[projectId]/tracks/generate/route.ts",
      "src/app/api/projects/[projectId]/episodes/[episodeId]/extract/route.ts",
      "src/app/api/projects/[projectId]/canvas/edit/route.ts",
      "src/app/api/projects/[projectId]/storyboards/tts/route.ts",
      "src/app/api/projects/[projectId]/chapters/extract/route.ts",
      "src/app/api/projects/[projectId]/storyboards/generate/route.ts",
    ];

    for (const owner of owners) {
      const source = read(owner);
      expect(source, owner).toContain("createOrReuseActive");
      expect(source, owner).toMatch(/assertTask(Creatable|Entrypoint)/);
    }
  });
});
