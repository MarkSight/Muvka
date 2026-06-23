import { join } from "node:path";
import {
  createDb,
  eq,
  projects,
  runMigrations,
  storyboards,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import { TaskCenter, type TaskRow } from "@markartland/tasks";
import { describe, expect, it } from "vitest";
import { applyTaskCancellationEffects } from "./taskCancellationEffects";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function cancelledTask(overrides: Partial<TaskRow>): TaskRow {
  const timestamp = now();
  return {
    id: "tsk_1",
    projectId: "p1",
    type: "video_generation",
    relatedObject: { kind: "video_track", id: "trk_1" },
    model: null,
    description: "",
    state: "cancelled",
    startTime: null,
    endTime: timestamp,
    failureReason: null,
    retryCount: 0,
    maxRetries: 0,
    payload: {},
    createdAt: timestamp,
    ...overrides,
  } as TaskRow;
}

describe("applyTaskCancellationEffects", () => {
  function insertProject(db: ReturnType<typeof makeDb>, timestamp: number) {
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
  }

  it("resets a cancelled video task owner so generate buttons stop showing busy", () => {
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
    db.insert(videoCandidates)
      .values({
        id: "cnd_1",
        trackId: "trk_1",
        projectId: "p1",
        state: "generating",
        durationSec: 5,
        createdAt: timestamp,
      })
      .run();

    applyTaskCancellationEffects(db, cancelledTask({}));

    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(track?.state).toBe("idle");
    expect(track?.failureReason).toBeNull();
    expect(
      db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd_1")).get(),
    ).toBeUndefined();
  });

  it("keeps a remote-submitted cancelled video candidate recoverable", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "p1",
        order: 0,
        state: "generating",
        failureReason: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(videoCandidates)
      .values({
        id: "cnd_1",
        trackId: "trk_1",
        projectId: "p1",
        state: "generating",
        durationSec: 5,
        remoteJobId: "remote_1",
        remoteProviderId: "generic-video",
        remoteModel: "default",
        recoveryState: "none",
        createdAt: timestamp,
      })
      .run();

    applyTaskCancellationEffects(db, cancelledTask({}));

    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_1"))
      .get();
    expect(track?.state).toBe("idle");
    expect(candidate?.state).toBe("abandoned_pending");
    expect(candidate?.recoveryState).toBe("pending");
    expect(candidate?.remoteJobId).toBe("remote_1");
  });

  it("resets a cancelled storyboard image task owner through the task-change path", () => {
    const db = makeDb();
    const timestamp = now();
    insertProject(db, timestamp);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "p1",
        scriptEpisodeId: "ep_1",
        order: 0,
        generationState: "generating",
        failureReason: "old",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    const center = new TaskCenter(db, {
      pollMs: 100000,
      onTaskChange: (event) => applyTaskCancellationEffects(db, event.task),
    });
    const task = center.create({
      projectId: "p1",
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: "sb_1" },
    });

    center.cancel(task.id);

    const storyboard = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(storyboard?.generationState).toBe("idle");
    expect(storyboard?.failureReason).toBe("old");
  });
});
