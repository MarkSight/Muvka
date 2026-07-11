import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  eq,
  projects,
  providerConfigs,
  runMigrations,
  storyboards,
  users,
  videoCandidates,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { describe, expect, it, vi } from "vitest";
import { applyTaskCancellationEffects } from "../taskCancellationEffects";
import { recoverVideoRemoteResults, videoTrackInputFingerprint } from "../videoRemoteRecovery";
import {
  transitionStoryboardGeneration,
  transitionTrackGeneration,
} from "./generationStateTransitions";
import { replaceTrackStoryboards } from "./trackCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  const timestamp = now();
  db.insert(users)
    .values({ id: "u1", name: "User", passwordHash: "hash", locale: "en", createdAt: timestamp })
    .run();
  db.insert(projects)
    .values({ id: "p1", userId: "u1", name: "Project", createdAt: timestamp, updatedAt: timestamp })
    .run();
  return db;
}

const context = {
  projectId: "p1",
  actor: "system" as const,
  source: "task" as const,
  operationId: "op_1",
};

describe("media lifecycle", () => {
  it("keeps a cancelled remote completion as an unselected candidate", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "mal-media-lifecycle-"));
    const originalDataRoot = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = dataRoot;
    const db = makeDb();
    const timestamp = now();
    db.insert(providerConfigs)
      .values({
        id: "cfg",
        providerId: "generic-video",
        enabled: true,
        inputValues: { baseUrl: "https://video.test", apiKey: "key" },
        enabledModels: ["default"],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk",
        projectId: "p1",
        order: 0,
        prompt: "hero runs",
        durationSec: 5,
        model: "default",
        state: "generating",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    db.insert(videoCandidates)
      .values({
        id: "cnd",
        projectId: "p1",
        trackId: "trk",
        state: "generating",
        durationSec: 5,
        remoteJobId: "remote",
        remoteProviderId: "generic-video",
        remoteModel: "default",
        remoteState: "running",
        recoveryState: "pending",
        recoverAfter: 1,
        inputFingerprint: videoTrackInputFingerprint({
          prompt: "hero runs",
          durationSec: 5,
          model: "default",
        }),
        createdAt: timestamp,
      })
      .run();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes("/tasks/remote")) {
          await gate;
          return Response.json({ status: "succeeded", url: "https://cdn.test/out.mp4" });
        }
        if (String(input) === "https://cdn.test/out.mp4")
          return new Response(Buffer.from("mp4"), { headers: { "content-type": "video/mp4" } });
        throw new Error(`unexpected fetch: ${String(input)}`);
      }),
    );
    const recovery = recoverVideoRemoteResults(db, { nowMs: timestamp });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    applyTaskCancellationEffects(db, {
      id: "task",
      projectId: "p1",
      type: "video_generation",
      relatedObject: { kind: "video_track", id: "trk" },
      state: "cancelled",
      model: null,
      description: "",
      startTime: null,
      endTime: timestamp,
      failureReason: null,
      retryCount: 0,
      maxRetries: 0,
      payload: {},
      createdAt: timestamp,
    } as TaskRow);
    release();
    await recovery;
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "trk")).get()?.state).toBe(
      "idle",
    );
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "trk")).get()?.selectedCandidateId,
    ).toBeNull();
    expect(
      db.select().from(videoCandidates).where(eq(videoCandidates.id, "cnd")).get()?.state,
    ).toBe("succeeded");
    vi.unstubAllGlobals();
    if (originalDataRoot === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataRoot;
    rmSync(dataRoot, { recursive: true, force: true });
  });

  it("makes retry and interruption deterministic", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(videoTracks)
      .values({
        id: "trk",
        projectId: "p1",
        order: 0,
        state: "failed",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    expect(transitionTrackGeneration(db, context, "trk", "retry").ok).toBe(true);
    expect(transitionTrackGeneration(db, context, "trk", "start").ok).toBe(true);
    expect(transitionTrackGeneration(db, context, "trk", "interrupt").ok).toBe(true);
    expect(db.select().from(videoTracks).where(eq(videoTracks.id, "trk")).get()?.state).toBe(
      "idle",
    );
  });

  it("rejects late completion after storyboard cancellation", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(storyboards)
      .values({
        id: "sb",
        projectId: "p1",
        order: 0,
        generationState: "generating",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    expect(transitionStoryboardGeneration(db, context, "sb", "cancel").ok).toBe(true);
    expect(
      transitionStoryboardGeneration(db, context, "sb", "succeed", { imagePath: "late.png" }).ok,
    ).toBe(false);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "sb")).get()?.imagePath,
    ).toBeNull();
  });

  it("reorders track membership through the owner", () => {
    const db = makeDb();
    const timestamp = now();
    db.insert(videoTracks)
      .values({ id: "trk", projectId: "p1", order: 0, createdAt: timestamp, updatedAt: timestamp })
      .run();
    for (const [order, id] of ["a", "b"].entries())
      db.insert(storyboards)
        .values({ id, projectId: "p1", order, createdAt: timestamp, updatedAt: timestamp })
        .run();
    expect(replaceTrackStoryboards(db, context, "trk", ["b", "a", "b"]).ok).toBe(true);
    expect(
      db
        .select()
        .from(videoTrackStoryboards)
        .orderBy(videoTrackStoryboards.order)
        .all()
        .map((row) => row.storyboardId),
    ).toEqual(["b", "a"]);
  });
});
