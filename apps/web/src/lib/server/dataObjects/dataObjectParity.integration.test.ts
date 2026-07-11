import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  runMigrations,
  scriptWorkspaces,
  storyboards,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import { createAsset } from "./assetCommands";
import type { OperationContext } from "./contracts";
import { saveScriptWorkspace } from "./documentCommands";
import {
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./generationStateTransitions";
import { createNovel } from "./narrativeCommands";
import { createStoryboard } from "./storyboardCommands";
import { createTrack, replaceTrackStoryboards } from "./trackCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "u", name: "User", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function execute(source: "api" | "agent_tool") {
  const db = makeDb();
  const context: OperationContext = {
    projectId: "p",
    actor: source === "api" ? "user" : "agent",
    source,
    operationId: `op-${source}`,
  };
  const results = [
    saveScriptWorkspace(db, context, {
      kind: "skeleton",
      content: "Outline",
      structured: { acts: 3 },
    }),
    createNovel(db, context, { id: "nov", title: "Novel", createdAt: 2 }),
    createAsset(db, context, {
      id: "ast",
      type: "character",
      name: "Hero",
      createdAt: 2,
      updatedAt: 2,
    }),
    createStoryboard(db, context, {
      id: "sb",
      order: 0,
      generationState: "queued",
      createdAt: 2,
      updatedAt: 2,
    }),
    createTrack(db, context, { id: "trk", order: 0, state: "queued", createdAt: 2, updatedAt: 2 }),
    replaceTrackStoryboards(db, context, "trk", ["sb", "sb"]),
    transitionStoryboardGeneration(db, context, "sb", "start"),
    transitionTrackGeneration(db, context, "trk", "start"),
  ];
  const invalid = replaceTrackStoryboards(db, context, "trk", ["missing"]);
  return {
    outcomes: results.map((result) => ({
      ok: result.ok,
      changes: result.ok ? result.changes : [],
      code: result.ok ? null : result.code,
    })),
    invalid: invalid.ok ? null : invalid.code,
    snapshot: {
      workspace: db
        .select()
        .from(scriptWorkspaces)
        .all()
        .map(({ id: _, updatedAt: _updatedAt, ...row }) => row),
      assets: db
        .select()
        .from(assets)
        .all()
        .map(({ updatedAt: _, ...row }) => row),
      storyboards: db
        .select()
        .from(storyboards)
        .all()
        .map(({ updatedAt: _, ...row }) => row),
      tracks: db
        .select()
        .from(videoTracks)
        .all()
        .map(({ updatedAt: _, ...row }) => row),
      membership: db
        .select()
        .from(videoTrackStoryboards)
        .all()
        .map(({ id: _, ...row }) => row),
    },
  };
}

describe("data object API and Agent parity", () => {
  it("produces equivalent success, error, changes and final state", () => {
    expect(execute("agent_tool")).toEqual(execute("api"));
  });
});
