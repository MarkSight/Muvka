import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  eq,
  projects,
  providerConfigs,
  runMigrations,
  users,
  videoCandidates,
  videoTracks,
} from "@markartland/db";
import { now } from "@markartland/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recoverVideoRemoteResults, videoTrackInputFingerprint } from "./videoRemoteRecovery";

let storageRoot: string;
let originalDataDir: string | undefined;

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedProject(db: ReturnType<typeof makeDb>, timestamp: number) {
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
  db.insert(providerConfigs)
    .values({
      id: "cfg_1",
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
}

function seedTrack(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<typeof videoTracks.$inferInsert> = {},
) {
  const timestamp = now();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "p1",
      order: 0,
      prompt: "hero runs",
      durationSec: 5,
      model: "default",
      state: "failed",
      failureReason: "Generation timed out after 5 minutes",
      createdAt: timestamp,
      updatedAt: timestamp,
      ...overrides,
    })
    .run();
}

function seedRecoverableCandidate(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<typeof videoCandidates.$inferInsert> = {},
) {
  const timestamp = now();
  db.insert(videoCandidates)
    .values({
      id: "cnd_recover",
      projectId: "p1",
      trackId: "trk_1",
      state: "remote_pending",
      durationSec: 5,
      remoteJobId: "remote_1",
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
      ...overrides,
    })
    .run();
}

describe("video remote recovery", () => {
  beforeEach(() => {
    storageRoot = mkdtempSync(join(tmpdir(), "mal-video-recovery-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = storageRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    rmSync(storageRoot, { recursive: true, force: true });
  });

  it("regression: recovers a timed-out remote video and auto-selects when no newer candidate exists (2026-06-22)", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db);
    seedRecoverableCandidate(db);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/out.mp4" });
        }
        if (url === "https://cdn.test/out.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const result = await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(result.recovered).toBe(1);
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.recoveryState).toBe("recovered");
    expect(candidate?.filePath).toContain("storage/videos/");
    expect(track?.selectedCandidateId).toBe("cnd_recover");
    expect(track?.state).toBe("succeeded");
  });

  it("regression: keeps a late remote result as an unselected candidate when a newer video is already selected (2026-06-22)", async () => {
    const db = makeDb();
    const timestamp = now();
    seedProject(db, timestamp);
    seedTrack(db, { selectedCandidateId: "cnd_selected", state: "succeeded" });
    db.insert(videoCandidates)
      .values({
        id: "cnd_selected",
        projectId: "p1",
        trackId: "trk_1",
        state: "succeeded",
        filePath: "data:storage/videos/newer.mp4",
        durationSec: 5,
        createdAt: timestamp,
      })
      .run();
    seedRecoverableCandidate(db);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://video.test/v1/videos/tasks/remote_1") {
          return Response.json({ status: "succeeded", url: "https://cdn.test/late.mp4" });
        }
        if (url === "https://cdn.test/late.mp4") {
          return new Response(Buffer.from("mp4"), {
            headers: { "content-type": "video/mp4" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    await recoverVideoRemoteResults(db, { nowMs: timestamp });

    const candidate = db
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.id, "cnd_recover"))
      .get();
    const track = db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get();
    expect(candidate?.state).toBe("succeeded");
    expect(candidate?.filePath).toContain("storage/videos/");
    expect(track?.selectedCandidateId).toBe("cnd_selected");
  });
});
