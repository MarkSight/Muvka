import {
  assets,
  chapterEvents,
  chapters,
  createDb,
  eq,
  novels,
  projects,
  runMigrations,
  scriptEpisodes,
  settings,
  storyboards,
  tasks,
  users,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  computeWorkflowTodo,
  readWorkflowSession,
  searchWorkflowObjects,
  workflowAnchorTargetExists,
  workflowSessionKey,
  writeWorkflowSession,
} from "./workflowGuide";

const PROJECT_ID = "workflow-project";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db);
  const now = Date.now();
  db.insert(users)
    .values({ id: "user-1", name: "workflow-user", passwordHash: "hash", createdAt: now })
    .run();
  db.insert(projects)
    .values({
      id: PROJECT_ID,
      userId: "user-1",
      name: "Workflow project",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(novels)
    .values({ id: "novel-1", projectId: PROJECT_ID, title: "Novel", createdAt: now })
    .run();
  db.insert(chapters)
    .values(
      Array.from({ length: 21 }, (_, index) => ({
        id: `chapter-${index}`,
        novelId: "novel-1",
        projectId: PROJECT_ID,
        index,
        title: `Need chapter ${index}`,
        content: "",
      })),
    )
    .run();
  db.insert(chapterEvents)
    .values({
      id: "event-0",
      projectId: PROJECT_ID,
      chapterId: "chapter-0",
      order: 0,
      chapterTitle: "Need chapter 0",
      coreEvent: "A beginning",
    })
    .run();
  db.insert(scriptEpisodes)
    .values(
      Array.from({ length: 21 }, (_, index) => ({
        id: `episode-${index}`,
        projectId: PROJECT_ID,
        episode: index + 1,
        name: `Need episode ${index}`,
        createdAt: now,
        updatedAt: now + index,
      })),
    )
    .run();
  db.insert(storyboards)
    .values([
      {
        id: "storyboard-missing-image",
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-0",
        order: 0,
        visualPrompt: "Need image",
        generationState: "idle",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "storyboard-failed",
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-1",
        order: 1,
        visualPrompt: "Need failed",
        imagePath: "failed.png",
        generationState: "failed",
        createdAt: now,
        updatedAt: now + 1,
      },
    ])
    .run();
  db.insert(videoTracks)
    .values([
      {
        id: "track-missing",
        projectId: PROJECT_ID,
        order: 0,
        prompt: "Need candidate",
        state: "idle",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "track-failed",
        projectId: PROJECT_ID,
        order: 1,
        prompt: "Need failed track",
        state: "failed",
        createdAt: now,
        updatedAt: now + 1,
      },
    ])
    .run();
  db.insert(assets)
    .values({
      id: "asset-need",
      projectId: PROJECT_ID,
      type: "scene",
      name: "Need asset",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(tasks)
    .values({
      id: "task-need",
      projectId: PROJECT_ID,
      type: "workflow",
      description: "Need task",
      createdAt: now,
    })
    .run();
  return db;
}

describe("workflow guide server contracts", () => {
  it("uses a safe default for missing or corrupt settings and persists monotonic anchors", () => {
    const db = fixture();
    expect(readWorkflowSession(db, PROJECT_ID)).toEqual({ anchor: null, trackModeByEpisode: {} });
    db.insert(settings)
      .values({ key: workflowSessionKey(PROJECT_ID), value: "not-json" })
      .run();
    expect(readWorkflowSession(db, PROJECT_ID)).toEqual({ anchor: null, trackModeByEpisode: {} });

    const saved = writeWorkflowSession(db, PROJECT_ID, {
      anchor: {
        version: 1,
        stageId: "production",
        objectKind: "storyboard",
        objectId: "storyboard-missing-image",
        scrollTop: 0,
        updatedAt: 20,
      },
      trackModeByEpisode: { "episode-0": "fast" },
    });
    expect(saved.trackModeByEpisode["episode-0"]).toBe("fast");
    const older = writeWorkflowSession(db, PROJECT_ID, {
      anchor: { ...saved.anchor!, updatedAt: 10 },
    });
    expect(older.anchor?.updatedAt).toBe(20);
  });

  it("returns all seven todo categories with real counts and bounded samples", () => {
    const db = fixture();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.kinds).toHaveLength(7);
    expect(result.kinds.find((item) => item.kind === "chapter_events_missing")).toMatchObject({
      count: 20,
    });
    expect(
      result.kinds.find((item) => item.kind === "chapter_events_missing")?.sample,
    ).toHaveLength(20);
    expect(
      result.kinds.find((item) => item.kind === "script_episode_storyboards_missing"),
    ).toMatchObject({ count: 19 });
    expect(result.kinds.find((item) => item.kind === "storyboard_image_missing")).toMatchObject({
      count: 1,
    });
    expect(result.kinds.find((item) => item.kind === "storyboard_generation_failed")).toMatchObject(
      { count: 1 },
    );
    expect(
      result.kinds.find((item) => item.kind === "video_track_candidate_missing"),
    ).toMatchObject({ count: 2 });
    expect(
      result.kinds.find((item) => item.kind === "video_track_generation_failed"),
    ).toMatchObject({ count: 1 });

    const fast = computeWorkflowTodo(db, PROJECT_ID, { "episode-2": "fast" });
    expect(
      fast.kinds.find((item) => item.kind === "script_episode_storyboards_missing"),
    ).toMatchObject({
      count: 19,
      suppressedByTrackMode: true,
      suppressedCount: 1,
    });
  });

  it("labels todo samples with readable names instead of raw ids", () => {
    const db = fixture();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    const byKind = (kind: string) => result.kinds.find((item) => item.kind === kind)!;

    expect(byKind("chapter_events_missing").sample[0]).toMatchObject({
      id: "chapter-1",
      label: "#2 Need chapter 1",
    });
    expect(byKind("script_episode_storyboards_missing").sample[0]).toMatchObject({
      label: "EP3 · Need episode 2",
    });
    expect(byKind("storyboard_image_missing").sample[0]).toMatchObject({
      id: "storyboard-missing-image",
      label: "EP1 · 0-1",
    });
    expect(byKind("video_track_candidate_missing").sample[0]).toMatchObject({
      id: "track-missing",
      label: "#1",
    });
  });

  it("searches existing project columns, groups by kind, and caps each group at twenty", () => {
    const db = fixture();
    expect(searchWorkflowObjects(db, PROJECT_ID, "N")).toEqual([]);
    const groups = searchWorkflowObjects(db, PROJECT_ID, "Need");
    const chaptersGroup = groups.find((group) => group.kind === "chapter");
    expect(chaptersGroup?.items).toHaveLength(20);
    expect(chaptersGroup?.truncated).toBe(true);
    expect(groups.map((group) => group.kind)).toEqual(
      expect.arrayContaining(["script_episode", "storyboard", "video_track", "asset", "task"]),
    );
  });

  it("degrades an anchor when its target is deleted", () => {
    const db = fixture();
    const anchor = {
      version: 1 as const,
      stageId: "production",
      objectKind: "storyboard" as const,
      objectId: "storyboard-missing-image",
      scrollTop: 0,
      updatedAt: 1,
    };
    expect(workflowAnchorTargetExists(db, PROJECT_ID, anchor)).toBe(true);
    db.delete(storyboards).where(eq(storyboards.id, anchor.objectId)).run();
    expect(workflowAnchorTargetExists(db, PROJECT_ID, anchor)).toBe(false);
  });
});
