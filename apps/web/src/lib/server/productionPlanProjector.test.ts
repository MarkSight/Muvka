import { join } from "node:path";
import {
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
  videoCandidates,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  adSeriesPlan,
  comicDramaPlan,
} from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { createOperationContext } from "./dataObjects/contracts";
import { computeInvalidation, projectPlan } from "./productionPlanProjector";

function fixtureDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "EP1",
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function planWithTwoShots(revision = 1) {
  const base = comicDramaPlan();
  const first = { ...base.shots[0], id: "shot_1", timing: { startMs: 0, durationMs: 2500 } };
  const second = {
    ...base.shots[0],
    id: "shot_2",
    action: "姐姐回避目光",
    lineIds: [],
    timing: { startMs: 2500, durationMs: 4500 },
  };
  return {
    ...base,
    projectId: "prj_1",
    planId: "plan_projection_1",
    revision,
    brief: { ...base.brief, source: { kind: "idea" } },
    anchors: [],
    shots: [first, second],
    groups: [
      {
        ...base.groups[0],
        id: "group_1",
        shotIds: ["shot_1", "shot_2"],
        targetDurationMs: 7000,
        anchorIds: [],
      },
    ],
    deliverables: [{ ...base.deliverables[0], requiredShotIds: ["shot_1", "shot_2"] }],
  };
}

function context(expectedVersion?: number) {
  return createOperationContext({
    projectId: "prj_1",
    actor: "agent",
    source: "agent_tool",
    operationId: "op_projection",
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
}

describe("production plan projection", () => {
  it("projects a multi-shot generation group into one stable track", () => {
    const db = fixtureDb();
    const result = projectPlan(db, context(), {
      plan: planWithTwoShots(),
      episodeId: "sep_1",
      mode: "initial",
    });

    expect(result).toMatchObject({ ok: true, reused: false });
    expect(db.select().from(videoTracks).all()).toHaveLength(1);
    expect(db.select().from(storyboards).all()).toHaveLength(2);
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(2);
    expect(db.select().from(videoTracks).get()?.durationSec).toBe(7);
    expect(
      db
        .select()
        .from(storyboards)
        .orderBy(storyboards.order)
        .all()
        .map((row) => row.durationSec),
    ).toEqual([2.5, 4.5]);

    const replay = projectPlan(db, context(), {
      plan: planWithTwoShots(),
      episodeId: "sep_1",
      mode: "initial",
    });
    expect(replay).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(videoTracks).all()).toHaveLength(1);
    expect(db.select().from(storyboards).all()).toHaveLength(2);
  });

  it("patches one shot while preserving the other shot and track identity", () => {
    const db = fixtureDb();
    const before = planWithTwoShots();
    const first = projectPlan(db, context(), { plan: before, episodeId: "sep_1", mode: "initial" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldStoryboardIds = db
      .select()
      .from(storyboards)
      .orderBy(storyboards.order)
      .all()
      .map((row) => row.id);
    const after = {
      ...before,
      revision: 2,
      shots: [
        { ...before.shots[0], action: "妹妹转身确认", timing: { startMs: 0, durationMs: 2500 } },
        before.shots[1],
      ],
    };
    const patched = projectPlan(db, context(first.value.episodeRevision), {
      plan: after,
      previousPlan: before,
      episodeId: "sep_1",
      mode: "patch",
    });

    expect(patched).toMatchObject({
      ok: true,
      reused: false,
      value: { storyboardIds: oldStoryboardIds },
    });
    const rows = db.select().from(storyboards).orderBy(storyboards.order).all();
    expect(rows[0]?.visualPrompt).toContain("妹妹转身确认");
    expect(rows[1]?.visualPrompt).toContain("姐姐回避目光");
    expect(db.select().from(videoTracks).all()).toHaveLength(1);
  });

  it("marks CTA-only edits as composition-layer invalidation", () => {
    const before = adSeriesPlan({ projectId: "prj_1", planId: "plan_ad_1" });
    const after = adSeriesPlan({
      projectId: "prj_1",
      planId: "plan_ad_1",
      story: { ...before.story, cta: { text: "立即购买" } },
    });
    const invalidated = computeInvalidation(before, after);
    expect(invalidated.shots).toEqual([]);
    expect(invalidated.groups).toEqual([]);
    expect(invalidated.layers).toEqual(["cta_overlay"]);
    expect(invalidated.composition).toBe(true);
  });

  it("enforces episode CAS before a patch can mutate authored rows", () => {
    const db = fixtureDb();
    const before = planWithTwoShots();
    const first = projectPlan(db, context(), { plan: before, episodeId: "sep_1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const after = {
      ...before,
      revision: 2,
      shots: [{ ...before.shots[0], action: "晚到修改" }, before.shots[1]],
    };
    const stale = projectPlan(db, context(0), {
      plan: after,
      previousPlan: before,
      episodeId: "sep_1",
      mode: "patch",
    });
    expect(stale).toMatchObject({ ok: false, code: "version_conflict" });
    expect(
      db
        .select()
        .from(storyboards)
        .all()
        .every((row) => !row.visualPrompt.includes("晚到修改")),
    ).toBe(true);
  });

  it("retires removed memberships without purging existing video candidates", () => {
    const db = fixtureDb();
    const before = planWithTwoShots();
    const first = projectPlan(db, context(), { plan: before, episodeId: "sep_1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    db.insert(videoCandidates)
      .values({
        id: "vc_existing",
        trackId: first.value.trackIds[0]!,
        projectId: "prj_1",
        filePath: "data/existing.mp4",
        state: "succeeded",
        durationSec: 7,
        origin: "generated",
        createdAt: 1,
      })
      .run();
    const after = {
      ...before,
      revision: 2,
      shots: [],
      groups: [],
      deliverables: [{ ...before.deliverables[0], requiredShotIds: [] }],
    };
    const patched = projectPlan(db, context(first.value.episodeRevision), {
      plan: after,
      previousPlan: before,
      episodeId: "sep_1",
      mode: "patch",
    });
    expect(patched).toMatchObject({ ok: true });
    expect(db.select().from(videoCandidates).get()?.filePath).toBe("data/existing.mp4");
    expect(db.select().from(videoTrackStoryboards).all()).toHaveLength(0);
  });
});
