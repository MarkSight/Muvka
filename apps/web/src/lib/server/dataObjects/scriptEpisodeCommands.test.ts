import { join } from "node:path";
import {
  createDb,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  users,
  videoTracks,
} from "@markartland/db";
import type { ClipBrief } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  applyEpisodeContinuityDefaults,
  commitClipPlanRow,
  createProjectedScriptEpisode,
  deleteScriptEpisodes,
  isComicDramaScenario,
  resolveEpisodeContinuityDefaults,
} from "./scriptEpisodeCommands";

/** projectId → projects.projectType; prj_1 keeps the builtin comic-drama id. */
const PROJECT_TYPES: Array<[string, string]> = [
  ["prj_1", "comic_drama"],
  ["prj_2", "ad_series"],
  ["prj_ad", "ad_series"],
  ["prj_promo", "game_promo"],
  ["prj_hyphen", "comic-drama"],
];

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const [id, projectType] of PROJECT_TYPES) {
    db.insert(projects)
      .values({ id, userId: "usr_1", name: id, projectType, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(scriptEpisodes)
      .values({
        id: `sep_${id}`,
        projectId: id,
        episode: 1,
        name: "EP1",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  return db;
}

function projectNewEpisode(
  db: ReturnType<typeof makeDb>,
  projectId: string,
  continuity: {
    continuityPolicy?: "manual" | "none" | "inherit_previous_output";
    continuityEnforcement?: "off" | "warn" | "block_deterministic";
  } = {},
) {
  const id = `sep_new_${projectId}`;
  createProjectedScriptEpisode(db, {
    id,
    projectId,
    episode: 2,
    name: "EP2",
    content: "",
    structured: {},
    extractState: "idle",
    errorReason: null,
    version: 0,
    createdAt: 10,
    updatedAt: 10,
    ...continuity,
  });
  const row = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!row) throw new Error("episode was not created");
  return row;
}

const clipRow: ClipBrief = {
  id: "row-1",
  title: "The gate opens",
  narrativeStyleId: "teaser",
  sceneStyleId: "cinematic",
  hookType: "mystery",
  durationSec: 15,
  aspects: ["16:9"],
  castAssetIds: [],
  sceneAssetIds: [],
  newSettingNote: "",
  cta: "Play now",
  status: "draft",
};

const context = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_delete",
};

describe("script episode deletion owner", () => {
  it("deletes owned dependents and detaches durable production rows atomically", () => {
    const db = makeDb();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        kind: "shooting_plan",
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        assetId: "ast_1",
        createdAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "stb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_prj_1",
        order: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(deleteScriptEpisodes(db, context, ["sep_prj_1", "sep_prj_2"])).toMatchObject({
      ok: true,
      value: { count: 1, deletedIds: ["sep_prj_1"] },
    });
    expect(db.select().from(episodeProductionWorkspaces).all()).toHaveLength(0);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "stb_1")).get()?.scriptEpisodeId,
    ).toBeNull();
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.id, "trk_1")).get()?.scriptEpisodeId,
    ).toBeNull();
    expect(
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_prj_2")).get(),
    ).toBeTruthy();
  });

  it("is idempotent when the episode is already absent", () => {
    const db = makeDb();
    expect(deleteScriptEpisodes(db, context, ["missing"])).toMatchObject({
      ok: true,
      value: { count: 0, deletedIds: [] },
      changes: [],
    });
  });
});

describe("new episode continuity defaults (D-016)", () => {
  it("gives a new comic_drama episode manual policy with warn enforcement", () => {
    const db = makeDb();
    // The production-plan projection still passes the pre-D-016 pair; it is
    // indistinguishable from "unset" and must resolve to the scenario default.
    const row = projectNewEpisode(db, "prj_1", {
      continuityPolicy: "manual",
      continuityEnforcement: "off",
    });
    expect(row).toMatchObject({ continuityPolicy: "manual", continuityEnforcement: "warn" });
  });

  it("gives a new comic_drama episode manual/warn when no fields are passed", () => {
    const db = makeDb();
    expect(projectNewEpisode(db, "prj_1")).toMatchObject({
      continuityPolicy: "manual",
      continuityEnforcement: "warn",
    });
  });

  it("keeps the legacy manual/off default for every other scenario", () => {
    const db = makeDb();
    for (const projectId of ["prj_ad", "prj_promo"]) {
      expect(projectNewEpisode(db, projectId, { continuityPolicy: "manual" })).toMatchObject({
        continuityPolicy: "manual",
        continuityEnforcement: "off",
      });
    }
  });

  it("treats the hyphenated comic-drama spelling as comic drama", () => {
    const db = makeDb();
    expect(projectNewEpisode(db, "prj_hyphen")).toMatchObject({
      continuityPolicy: "manual",
      continuityEnforcement: "warn",
    });
  });

  it("preserves an explicit non-legacy policy and enforcement", () => {
    const db = makeDb();
    expect(
      projectNewEpisode(db, "prj_1", {
        continuityPolicy: "inherit_previous_output",
        continuityEnforcement: "block_deterministic",
      }),
    ).toMatchObject({
      continuityPolicy: "inherit_previous_output",
      continuityEnforcement: "block_deterministic",
    });
  });

  it("never rewrites an existing episode, including a legacy off row", () => {
    const db = makeDb();
    db.insert(scriptEpisodes)
      .values({
        id: "sep_legacy",
        projectId: "prj_1",
        episode: 3,
        name: "Legacy",
        continuityPolicy: "manual",
        continuityEnforcement: "off",
        version: 4,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    projectNewEpisode(db, "prj_1");
    expect(
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_legacy")).get(),
    ).toMatchObject({
      continuityPolicy: "manual",
      continuityEnforcement: "off",
      version: 4,
      updatedAt: 1,
    });
    expect(
      db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, "sep_prj_1")).get(),
    ).toMatchObject({ continuityPolicy: "manual", continuityEnforcement: "off", version: 0 });
  });

  it("applies the same defaults to clip-plan derived episodes", () => {
    const db = makeDb();
    for (const [projectId, enforcement] of [
      ["prj_1", "warn"],
      ["prj_ad", "off"],
    ] as const) {
      db.insert(scriptWorkspaces)
        .values({
          id: `sws_${projectId}`,
          projectId,
          kind: "clip_plan",
          structured: { rows: [clipRow] },
          updatedAt: 1,
        })
        .run();
      const result = commitClipPlanRow(db, projectId, "row-1");
      if (!result.ok) throw new Error("clip plan commit failed");
      expect(
        db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, result.episodeId)).get(),
      ).toMatchObject({ continuityPolicy: "manual", continuityEnforcement: enforcement });
    }
  });

  it("resolves the scenario from projects.projectType without touching the DB default", () => {
    const db = makeDb();
    expect(resolveEpisodeContinuityDefaults(db, "prj_1")).toEqual({
      scenario: "comic_drama",
      comicDrama: true,
      policy: "manual",
      enforcement: "warn",
    });
    expect(resolveEpisodeContinuityDefaults(db, "prj_ad")).toEqual({
      scenario: "ad_series",
      comicDrama: false,
      policy: "manual",
      enforcement: "off",
    });
    // An absent project row can never invent a comic-drama upgrade.
    expect(resolveEpisodeContinuityDefaults(db, "missing")).toEqual({
      scenario: null,
      comicDrama: false,
      policy: "manual",
      enforcement: "off",
    });
  });

  it("folds separator/case variants and applies per-field legacy placeholders", () => {
    expect(isComicDramaScenario("comic_drama")).toBe(true);
    expect(isComicDramaScenario("Comic-Drama")).toBe(true);
    expect(isComicDramaScenario(" comic drama ")).toBe(true);
    expect(isComicDramaScenario("comic_drama_v2")).toBe(false);
    expect(isComicDramaScenario(null)).toBe(false);
    expect(isComicDramaScenario(undefined)).toBe(false);

    const comic = { policy: "manual", enforcement: "warn" } as const;
    expect(applyEpisodeContinuityDefaults({}, comic)).toEqual({
      policy: "manual",
      enforcement: "warn",
    });
    expect(
      applyEpisodeContinuityDefaults(
        { continuityPolicy: "manual", continuityEnforcement: "off" },
        comic,
      ),
    ).toEqual({ policy: "manual", enforcement: "warn" });
    expect(
      applyEpisodeContinuityDefaults(
        { continuityPolicy: "none", continuityEnforcement: "block_deterministic" },
        comic,
      ),
    ).toEqual({ policy: "none", enforcement: "block_deterministic" });
    const legacy = { policy: "manual", enforcement: "off" } as const;
    expect(
      applyEpisodeContinuityDefaults(
        { continuityPolicy: "bogus", continuityEnforcement: "off" },
        legacy,
      ),
    ).toEqual({ policy: "manual", enforcement: "off" });
  });
});
