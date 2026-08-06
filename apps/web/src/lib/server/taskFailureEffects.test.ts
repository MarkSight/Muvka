import { join } from "node:path";
import {
  assets,
  createDb,
  eq,
  projects,
  runMigrations,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { applyTaskFailureEffects } from "./taskFailureEffects";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function failedTask(overrides: Partial<TaskRow>): TaskRow {
  const timestamp = now();
  return {
    id: "tsk_1",
    projectId: "p1",
    type: "asset_image_generation",
    relatedObject: { kind: "asset", id: "ast_1" },
    model: null,
    description: "",
    state: "failed",
    startTime: timestamp,
    endTime: timestamp,
    failureReason: "Target has no image prompt yet",
    retryCount: 0,
    maxRetries: 0,
    payload: {},
    createdAt: timestamp,
    ...overrides,
  } as TaskRow;
}

function insertProject(db: ReturnType<typeof makeDb>, timestamp: number) {
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: timestamp })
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
}

/**
 * Regression pin for the silent "stuck at queued" failure: workers throw during
 * preflight (missing row, empty prompt, unresolvable provider) BEFORE they take
 * the object from `queued` to `generating`, so nothing in the worker's own catch
 * block runs. Without this reconciler the card renders as queued forever while
 * the task center shows failed.
 */
describe("applyTaskFailureEffects", () => {
  it("fails an asset still stuck at queued when its worker threw during preflight", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "p1",
        type: "character",
        name: "Hero",
        generationState: "queued",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    applyTaskFailureEffects(db, failedTask({}));

    const asset = db.select().from(assets).where(eq(assets.id, "ast_1")).get();
    expect(asset?.generationState).toBe("failed");
    expect(asset?.errorReason).toBe("Target has no image prompt yet");
  });

  it("fails a video track still stuck at queued", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "p1",
        order: 0,
        state: "queued",
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    applyTaskFailureEffects(
      db,
      failedTask({
        type: "video_generation",
        relatedObject: { kind: "video_track", id: "trk_1" },
        failureReason: "Track has no video prompt — generate the prompt first",
      }),
    );

    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(track?.state).toBe("failed");
    expect(track?.failureReason).toBe("Track has no video prompt — generate the prompt first");
  });

  it("leaves an object the worker already failed untouched", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(storyboards)
      .values({
        id: "sbd_1",
        projectId: "p1",
        order: 0,
        generationState: "failed",
        failureReason: "provider rejected the request",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    applyTaskFailureEffects(
      db,
      failedTask({
        type: "storyboard_image_generation",
        relatedObject: { kind: "storyboard", id: "sbd_1" },
        failureReason: "provider rejected the request",
      }),
    );

    const board = db.select().from(storyboards).where(eq(storyboards.id, "sbd_1")).get();
    expect(board?.generationState).toBe("failed");
    expect(board?.failureReason).toBe("provider rejected the request");
  });

  it("ignores tasks that did not end in failed", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "p1",
        type: "character",
        name: "Hero",
        generationState: "queued",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();

    applyTaskFailureEffects(db, failedTask({ state: "pending" }));

    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generationState).toBe(
      "queued",
    );
  });
});
