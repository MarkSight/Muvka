import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  users,
} from "@markartland/db";
import { scenarioSourceKind } from "@markartland/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CreativeDocumentTaskError,
  enqueueCreativeDocumentGeneration,
} from "./creativeDocumentTasks";
import { buildProjectTurnContext } from "./projectContext";
import { resolveProjectScenario } from "./scenarios";
import { resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";

/**
 * Brief-sourced scenarios (video_course / ad_series / game_video) have no
 * source novel. This locks the two things that decide whether they are usable
 * at all rather than decorative:
 *
 *  1. the prerequisite for the first planning document is the project brief,
 *     not chapter events — otherwise nothing in the scenario can ever generate;
 *  2. the workflow_skill route resolves to that scenario's own planning skill,
 *     so a course project does not write a comic-drama story skeleton.
 */

const drizzlePath = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

const BRIEF_SCENARIOS = [
  {
    id: "video_course",
    skeleton: "course-outline",
    strategy: "course-teaching-strategy",
    episode: "lesson-script",
    planningNode: "series_plan",
    scriptNode: "script_adapt",
  },
  {
    id: "ad_series",
    skeleton: "ad-campaign-blueprint",
    strategy: "ad-channel-strategy",
    episode: "ad-spot-script",
    planningNode: undefined,
    scriptNode: "spot_script",
  },
  {
    id: "game_video",
    skeleton: "game-video-blueprint",
    strategy: "game-content-strategy",
    episode: "gameplay-beat-script",
    planningNode: "series_plan",
    scriptNode: "script_adapt",
  },
] as const;

let db: MarkArtLandDb;

function makeProject(projectType: string, intro: string): string {
  const id = `prj_${projectType}`;
  db.insert(projects)
    .values({
      id,
      userId: "usr_1",
      name: "Project",
      intro,
      projectType,
      artStyle: "2-d-flat-design",
      genre: "family-warmth",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return id;
}

/** Minimal task center double: only `createOrReuseActive`/`list` are reached. */
function fakeTaskCenter() {
  const created: Array<Record<string, unknown>> = [];
  return {
    created,
    center: {
      list: () => [],
      createOrReuseActive: (input: Record<string, unknown>) => {
        created.push(input);
        return { task: { id: `tsk_${created.length}`, state: "pending", ...input }, reused: false };
      },
    } as any,
  };
}

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db, drizzlePath);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
});

describe.each(BRIEF_SCENARIOS)("$id (brief-sourced)", (scenarioCase) => {
  it("is brief-sourced and keeps the novel stage out of its nav", () => {
    const scenario = resolveProjectScenario(db, scenarioCase.id);
    expect(scenario.id).toBe(scenarioCase.id);
    expect(scenarioSourceKind(scenario)).toBe("brief");
    expect(scenario.stages.map((stage) => stage.id)).not.toContain("novel");
  });

  it("routes its own planning skills through the workflow_skill slot", () => {
    for (const [target, expected] of [
      ["skeleton", scenarioCase.skeleton],
      ["strategy", scenarioCase.strategy],
      ["episode_script", scenarioCase.episode],
    ] as const) {
      const resolved = resolveSkillRoute(
        db,
        {
          slot: "workflow_skill",
          context: { targetKind: target, projectType: scenarioCase.id },
        },
        skillSource(),
      );
      expect(resolved?.skillName, `${scenarioCase.id}/${target}`).toBe(expected);
    }
  });

  it("falls back to the shared production skills for targets it does not override", () => {
    for (const [target, expected] of [
      ["shooting_plan", "director-plan"],
      ["storyboard_table", "storyboard-table"],
      ["derived_assets", "derive-assets"],
    ] as const) {
      const resolved = resolveSkillRoute(
        db,
        {
          slot: "workflow_skill",
          context: { targetKind: target, projectType: scenarioCase.id },
        },
        skillSource(),
      );
      expect(resolved?.skillName, `${scenarioCase.id}/${target}`).toBe(expected);
    }
  });

  it("refuses the first planning document when the project brief is empty", () => {
    const projectId = makeProject(scenarioCase.id, "   ");
    const { center } = fakeTaskCenter();
    expect(() =>
      enqueueCreativeDocumentGeneration(db, center, projectId, { target: "skeleton" }),
    ).toThrow(CreativeDocumentTaskError);
    try {
      enqueueCreativeDocumentGeneration(db, center, projectId, { target: "skeleton" });
    } catch (error) {
      expect((error as CreativeDocumentTaskError).code).toBe("project_brief_required");
    }
  });

  it("enqueues the whole planning chain from a brief alone, with no chapter events", () => {
    const projectId = makeProject(scenarioCase.id, "A brief describing what to produce.");
    const { center, created } = fakeTaskCenter();

    // 1. Planning document — the comic path would demand chapter events here.
    enqueueCreativeDocumentGeneration(db, center, projectId, { target: "skeleton" });
    expect(created.at(-1)?.payload).toMatchObject({
      target: "skeleton",
      skill: scenarioCase.skeleton,
    });
    expect((created.at(-1)?.payload as Record<string, unknown> | undefined)?.workflowNodeId).toBe(
      scenarioCase.planningNode,
    );

    // 2. Strategy, once the planning document exists.
    db.insert(scriptWorkspaces)
      .values({
        id: "sw_1",
        projectId,
        kind: "skeleton",
        content: "planned",
        structured: {},
        version: 1,
        updatedAt: 1,
      })
      .run();
    enqueueCreativeDocumentGeneration(db, center, projectId, { target: "strategy" });
    expect(created.at(-1)?.payload).toMatchObject({
      target: "strategy",
      skill: scenarioCase.strategy,
    });
    expect((created.at(-1)?.payload as Record<string, unknown> | undefined)?.workflowNodeId).toBe(
      scenarioCase.planningNode,
    );

    // 3. First unit script.
    db.insert(scriptWorkspaces)
      .values({
        id: "sw_2",
        projectId,
        kind: "strategy",
        content: "strategy",
        structured: {},
        version: 1,
        updatedAt: 1,
      })
      .run();
    enqueueCreativeDocumentGeneration(db, center, projectId, { target: "episode_script" });
    expect(created.at(-1)?.payload).toMatchObject({
      target: "episode_script",
      skill: scenarioCase.episode,
      workflowNodeId: scenarioCase.scriptNode,
    });

    // 4. Per-unit production plan — reuses the shared production skill and the
    //    same per-episode workspace rows comic_drama uses.
    db.insert(scriptEpisodes)
      .values({
        id: "ep_1",
        projectId,
        episode: 1,
        name: "EP1",
        content: "written",
        structured: {},
        extractState: "idle",
        version: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    enqueueCreativeDocumentGeneration(db, center, projectId, {
      target: "shooting_plan",
      episodeId: "ep_1",
    });
    expect(created.at(-1)?.payload).toMatchObject({
      target: "shooting_plan",
      skill: "director-plan",
      workflowNodeId: "production_plan",
    });
  });

  it("tells the model there is no source novel", () => {
    const projectId = makeProject(scenarioCase.id, "A brief.");
    const context = buildProjectTurnContext(db, projectId);
    expect(context).toContain("No source novel");
    expect(context).not.toContain("comic-drama package");
    expect(context).not.toContain("source novels:");
    expect(context).toContain("- intro: A brief.");
  });
});

describe("comic_drama stays novel-sourced", () => {
  it("still requires chapter events for the story skeleton", () => {
    const projectId = makeProject("comic_drama", "An intro that is not source material.");
    const { center } = fakeTaskCenter();
    try {
      enqueueCreativeDocumentGeneration(db, center, projectId, { target: "skeleton" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as CreativeDocumentTaskError).code).toBe("chapter_events_required");
    }
  });

  it("keeps its own workflow skills and its novel-shaped project context", () => {
    const projectId = makeProject("comic_drama", "An intro.");
    expect(
      resolveSkillRoute(
        db,
        {
          slot: "workflow_skill",
          context: { targetKind: "skeleton", projectType: "comic_drama" },
        },
        skillSource(),
      )?.skillName,
    ).toBe("story-skeleton");
    const context = buildProjectTurnContext(db, projectId);
    expect(context).toContain("Project 1:1 SourceNovel.");
    expect(context).toContain("source novels:");
  });
});
