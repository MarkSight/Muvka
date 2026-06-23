import { join } from "node:path";
import {
  assets,
  chapters,
  createDb,
  eq,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { taskProjectChanges } from "./taskProjectChanges";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function task(overrides: Partial<TaskRow>): TaskRow {
  return {
    id: "tsk_1",
    projectId: "p1",
    type: "export",
    relatedObject: null,
    model: null,
    description: "",
    state: "succeeded",
    startTime: now(),
    endTime: now(),
    failureReason: null,
    retryCount: 0,
    maxRetries: 0,
    payload: {},
    createdAt: now(),
    ...overrides,
  } as TaskRow;
}

describe("taskProjectChanges", () => {
  it("maps creative document terminal tasks to their real page owners", () => {
    const db = makeDb();

    expect(
      taskProjectChanges(
        db,
        task({
          type: "creative_document_generation",
          relatedObject: { kind: "storyboard_table", id: "ep_1" },
          payload: { target: "storyboard_table", episodeId: "ep_1" },
        }),
      ),
    ).toEqual([
      { domain: "tasks", projectId: "p1" },
      { domain: "storyboards", projectId: "p1", scriptEpisodeId: "ep_1" },
      {
        domain: "episode_workspace",
        projectId: "p1",
        scriptEpisodeId: "ep_1",
        workspaceKind: "storyboard_table",
      },
    ]);
  });

  it("maps completed text tasks to novel page changes", () => {
    const db = makeDb();

    expect(
      taskProjectChanges(
        db,
        task({
          type: "chapter_writing",
          relatedObject: { kind: "chapter", id: "chp_1" },
        }),
      ),
    ).toEqual([
      { domain: "tasks", projectId: "p1" },
      { domain: "chapters", projectId: "p1", objectId: "chp_1" },
      { domain: "novel_memory", projectId: "p1" },
      { domain: "novels", projectId: "p1" },
    ]);
  });

  it("maps media tasks to episode-scoped production changes", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(users)
      .values({
        id: "usr_1",
        name: "User",
        passwordHash: "hash",
        locale: "en",
        createdAt: timestamp,
      })
      .run();
    db.insert(projects)
      .values({
        id: "p1",
        userId: "usr_1",
        name: "Project",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(scriptEpisodes)
      .values({
        id: "ep_1",
        projectId: "p1",
        episode: 1,
        name: "EP 1",
        content: "",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "p1",
        type: "character",
        name: "A",
        description: "",
        prompt: "",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: newId("sea"),
        projectId: "p1",
        scriptEpisodeId: "ep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: timestamp,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "p1",
        scriptEpisodeId: "ep_1",
        order: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "p1",
        scriptEpisodeId: "ep_1",
        order: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    expect(
      taskProjectChanges(
        db,
        task({
          type: "asset_image_generation",
          relatedObject: { kind: "asset", id: "ast_1" },
        }),
      ),
    ).toEqual([
      { domain: "tasks", projectId: "p1" },
      { domain: "assets", projectId: "p1", objectId: "ast_1" },
      { domain: "assets", projectId: "p1", scriptEpisodeId: "ep_1", objectId: "ast_1" },
    ]);

    expect(
      taskProjectChanges(
        db,
        task({
          type: "storyboard_image_generation",
          relatedObject: { kind: "storyboard", id: "sb_1" },
        }),
      ),
    ).toContainEqual({
      domain: "storyboards",
      projectId: "p1",
      scriptEpisodeId: "ep_1",
      objectId: "sb_1",
    });

    expect(
      taskProjectChanges(
        db,
        task({
          type: "video_generation",
          relatedObject: { kind: "video_track", id: "trk_1" },
        }),
      ),
    ).toContainEqual({
      domain: "video_tracks",
      projectId: "p1",
      scriptEpisodeId: "ep_1",
      objectId: "trk_1",
    });

    expect(
      taskProjectChanges(
        db,
        task({
          type: "prompt_generation",
          relatedObject: { kind: "storyboard", id: "sb_1" },
        }),
      ),
    ).toContainEqual({
      domain: "storyboards",
      projectId: "p1",
      scriptEpisodeId: "ep_1",
      objectId: "sb_1",
    });

    expect(
      taskProjectChanges(
        db,
        task({
          type: "prompt_generation",
          relatedObject: { kind: "video_track", id: "trk_1" },
        }),
      ),
    ).toContainEqual({
      domain: "video_tracks",
      projectId: "p1",
      scriptEpisodeId: "ep_1",
      objectId: "trk_1",
    });
  });
});
