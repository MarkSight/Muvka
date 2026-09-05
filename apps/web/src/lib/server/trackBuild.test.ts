import { join } from "node:path";
import {
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { writeEpisodeStoryboardRows } from "./storyboardWrite";
import { buildEpisodeTracks, hasEpisodeTracks } from "./trackBuild";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const EP = { id: "sep_1", episode: 1 };

function shotRows(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    sceneNo: i + 1,
    order: 0,
    visualPrompt: `${prefix}-${i + 1}`,
    videoDesc: { shotSize: "medium" as const },
  }));
}

function trackCount(db: ReturnType<typeof makeDb>) {
  return db.select().from(videoTracks).where(eq(videoTracks.scriptEpisodeId, EP.id)).all().length;
}

describe("buildEpisodeTracks", () => {
  it("projects one track per storyboard the moment rows are written — no manual build", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 3), { replace: true });
    // Tracks exist immediately, without anyone calling the build endpoint.
    expect(trackCount(db)).toBe(3);
    const links = db
      .select()
      .from(videoTrackStoryboards)
      .where(eq(videoTrackStoryboards.projectId, "prj_1"))
      .all();
    expect(links.length).toBe(3);
  });

  it("is idempotent — reconciling again creates no duplicate tracks", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 2), { replace: true });
    expect(trackCount(db)).toBe(2);
    // Re-running (as the tracks GET does on every read) is a no-op.
    expect(buildEpisodeTracks(db, "prj_1", EP.id)).toEqual([]);
    expect(hasEpisodeTracks(db, "prj_1", EP.id)).toBe(true);
    expect(trackCount(db)).toBe(2);
  });

  it("appends tracks only for newly added shots", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 2), { replace: true });
    expect(trackCount(db)).toBe(2);
    // Append one more shot via a targeted upsert; only the new shot gets a track.
    writeEpisodeStoryboardRows(
      db,
      "prj_1",
      EP,
      [{ sceneNo: 3, order: 0, visualPrompt: "new", videoDesc: {} }],
      { replace: false },
    );
    expect(trackCount(db)).toBe(3);
  });

  it("creates one track per storyboard row and configured promo aspect", () => {
    const db = makeDb();
    db.update(scriptEpisodes)
      .set({
        name: "Promo clip",
        structured: {
          clipBrief: {
            id: "brief_1",
            title: "Promo",
            narrativeStyleId: "worldbuild",
            sceneStyleId: "cinematic",
            hookType: "motion",
            durationSec: 15,
            aspects: ["16:9", "9:16"],
            cta: "Play now",
          },
        },
      })
      .where(eq(scriptEpisodes.id, EP.id))
      .run();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("promo", 5), { replace: true });

    expect(trackCount(db)).toBe(10);
    expect(
      db
        .select({ aspect: videoTracks.aspectRatio, resolution: videoTracks.resolution })
        .from(videoTracks)
        .where(eq(videoTracks.scriptEpisodeId, EP.id))
        .all()
        .map((track) => track.aspect)
        .sort(),
    ).toEqual([...Array(5).fill("16:9"), ...Array(5).fill("9:16")].sort());
  });
});
