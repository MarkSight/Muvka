import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * D-011 end to end: a real SQLite database, real files on disk and the real
 * route handler; the resulting bytes are handed to the system `unzip`. Only
 * the auth guard is stubbed, because it needs a request scope this harness
 * cannot provide.
 */

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-archive-")));
const dataDir = join(scratch, "data");
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
process.env.MARKARTLAND_DATA_DIR = dataDir;

const mocks = vi.hoisted(() => ({ requireProject: vi.fn() }));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));

const { createDb, runMigrations, scriptEpisodes, videoCandidates, videoTracks } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");

function clip(name: string, bytes: string): string {
  const ref = `storage/videos/${name}`;
  writeFileSync(join(dataDir, "storage", "videos", name), bytes);
  return ref;
}

function unzipAvailable(): boolean {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  mkdirSync(join(dataDir, "storage", "videos"), { recursive: true });
  runMigrations(db);
  db.insert(scriptEpisodes)
    .values({ id: "ep_1", projectId: "prj_1", episode: 3, createdAt: 1, updatedAt: 1 })
    .run();
  const tracks = [
    { id: "t1", order: 0, selectedCandidateId: "c1", state: "succeeded" },
    { id: "t2", order: 1, selectedCandidateId: null, state: "failed" },
    { id: "t3", order: 2, selectedCandidateId: "c3", state: "succeeded" },
    { id: "t4", order: 3, selectedCandidateId: "c4", state: "succeeded" },
    { id: "t5", order: 4, selectedCandidateId: "c5", state: "succeeded" },
  ];
  for (const track of tracks) {
    db.insert(videoTracks)
      .values({
        ...track,
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        prompt: "shot",
        durationSec: 3,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  // t1/t3 are real local files; t2 only ever failed; t4 points at a remote URL
  // a provider left behind; t5 points at a file that no longer exists.
  const candidates = [
    { id: "c1", trackId: "t1", filePath: clip("one.mp4", "clip-one"), state: "succeeded" },
    { id: "c2", trackId: "t2", filePath: null, state: "failed" },
    { id: "c3", trackId: "t3", filePath: clip("three.mp4", "clip-three!"), state: "succeeded" },
    {
      id: "c4",
      trackId: "t4",
      filePath: "https://cdn.example.com/remote.mp4",
      state: "succeeded",
    },
    { id: "c5", trackId: "t5", filePath: "storage/videos/deleted.mp4", state: "succeeded" },
  ];
  for (const candidate of candidates) {
    db.insert(videoCandidates)
      .values({ ...candidate, projectId: "prj_1", createdAt: 1 })
      .run();
  }
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireProject.mockResolvedValue({ id: "prj_1" });
});

function call(query: string) {
  return GET(new Request(`http://localhost/api/projects/prj_1/tracks/archive${query}`), {
    params: Promise.resolve({ projectId: "prj_1" }),
  });
}

describe("video track archive route", () => {
  it("row 12/13/14: packs every finished local take of the episode and skips the rest", async () => {
    const response = await call("?scriptEpisodeId=ep_1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/zip");
    expect(response.headers.get("Content-Disposition")).toContain('filename="EP03-videos.zip"');
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("2");
    // t2 has no take, t4 is remote, t5 is gone
    expect(response.headers.get("X-Archive-Skipped")).toBe("3");

    const zipPath = join(scratch, "episode.zip");
    writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
    if (unzipAvailable()) {
      expect(execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" })).toContain(
        "No errors detected",
      );
      const out = join(scratch, "episode-out");
      execFileSync("unzip", ["-o", "-q", zipPath, "-d", out]);
      expect(readFileSync(join(out, "EP03-01.mp4"), "utf8")).toBe("clip-one");
      expect(readFileSync(join(out, "EP03-03.mp4"), "utf8")).toBe("clip-three!");
    }
  });

  it("row 11: narrows to the requested tracks", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t3,t4");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("1");
    const zipPath = join(scratch, "selected.zip");
    writeFileSync(zipPath, Buffer.from(await response.arrayBuffer()));
    if (unzipAvailable()) {
      const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
      expect(listing).toContain("EP03-03.mp4");
      expect(listing).not.toContain("EP03-01.mp4");
    }
  });

  it("row 15: refuses when nothing in scope has a downloadable take", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t2,t4,t5");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no_media" });
  });

  it("row 16: ids outside the project simply drop out", async () => {
    const response = await call("?scriptEpisodeId=ep_1&trackIds=t1,someone-elses-track");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Archive-Entry-Count")).toBe("1");
  });

  it("returns 404 for a project the caller does not own", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await call("?scriptEpisodeId=ep_1");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});
