import { join } from "node:path";
import { createDb, projects, runMigrations, users } from "@markartland/db";
import type { CreativePlan } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { comicDramaPlan } from "../../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { createOperationContext } from "./contracts";
import {
  applyPlanPatchOps,
  commitPlanPatch,
  previewPlanPatch,
  readCreativePlan,
  saveCreativePlan,
} from "./creativePlanCommands";

const migrationsFolder = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsFolder);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  return db;
}

function planFor(projectId: string, overrides?: Record<string, unknown>): CreativePlan {
  const result = comicDramaPlan({ projectId, ...(overrides ?? {}) });
  return result as CreativePlan;
}

const userCtx = (projectId: string, expectedVersion?: number) =>
  createOperationContext({
    projectId,
    actor: "user",
    source: "api",
    operationId: "op_save_plan",
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });

describe("creative plan commands", () => {
  it("saves, reads, and re-reads a plan without state changes on GET", () => {
    const db = fixture();
    const plan = planFor("prj_1");

    const saved = saveCreativePlan(db, userCtx("prj_1"), {
      plan,
      requestId: "req_1",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.value.revision).toBe(plan.revision);
    expect(saved.reused).toBeUndefined();

    const read = readCreativePlan(db, "prj_1");
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.plan.brief.idea).toBe(plan.brief.idea);
      expect(read.value.scenario).toBe("comic_drama");
      expect(read.value.snapshotRefs).toEqual([]);
    }
  });

  it("reuses the same requestId+content and conflicts on same requestId+different content", () => {
    const db = fixture();
    const plan = planFor("prj_1");
    const first = saveCreativePlan(db, userCtx("prj_1"), { plan, requestId: "req_dup" });
    expect(first.ok).toBe(true);

    const replay = saveCreativePlan(db, userCtx("prj_1"), { plan, requestId: "req_dup" });
    expect(replay.ok).toBe(true);
    expect(replay.ok && replay.reused).toBe(true);

    const mutated = { ...plan, brief: { ...plan.brief, goal: "换一个目标" } };
    const conflict = saveCreativePlan(db, userCtx("prj_1"), {
      plan: mutated as CreativePlan,
      requestId: "req_dup",
    });
    expect(conflict).toMatchObject({ ok: false, code: "version_conflict" });
  });

  it("keeps an older save request idempotent after a later revision", () => {
    const db = fixture();
    const plan = planFor("prj_1");
    expect(saveCreativePlan(db, userCtx("prj_1"), { plan, requestId: "req_old" }).ok).toBe(true);
    const later = {
      ...plan,
      revision: plan.revision + 1,
      brief: { ...plan.brief, goal: "后续修订" },
    };
    expect(
      saveCreativePlan(db, userCtx("prj_1", 0), { plan: later, requestId: "req_new" }).ok,
    ).toBe(true);

    const replay = saveCreativePlan(db, userCtx("prj_1", 1), { plan, requestId: "req_old" });
    expect(replay).toMatchObject({ ok: true, reused: true });
    const different = saveCreativePlan(db, userCtx("prj_1", 1), {
      plan: { ...plan, brief: { ...plan.brief, goal: "同 key 不同内容" } },
      requestId: "req_old",
    });
    expect(different).toMatchObject({ ok: false, code: "version_conflict" });
  });

  it("rejects cross-project plans and unvalidated schemas", () => {
    const db = fixture();
    const crossProject = saveCreativePlan(db, userCtx("prj_1"), {
      plan: planFor("prj_2"),
      requestId: "req_x",
    });
    expect(crossProject).toMatchObject({ ok: false, code: "invalid_input" });

    const badSchema = saveCreativePlan(db, userCtx("prj_1"), {
      plan: { format: "creative_plan_v0", projectId: "prj_1" } as unknown as CreativePlan,
      requestId: "req_y",
    });
    expect(badSchema).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("previews patches purely and flags stale base revisions without mutating", () => {
    const db = fixture();
    const plan = planFor("prj_1");
    saveCreativePlan(db, userCtx("prj_1"), { plan, requestId: "req_1" });

    const preview = previewPlanPatch(db, "prj_1", {
      patch: {
        patchId: "patch_p1",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "换掉第二镜",
        ops: [
          { op: "remove_shots", ids: ["shot_1"] },
          {
            op: "upsert_shots",
            shots: [
              {
                id: "shot_1",
                sceneId: "scene_1",
                action: "妹妹转头看向窗外",
                goal: "",
                lineIds: [],
                cameraIntent: "",
                timing: { durationMs: 3500 },
              },
            ],
          },
        ],
      },
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.value.stale).toBe(false);
      // remove + upsert both target shot_1
      expect(preview.value.affectedIds.shots).toEqual(["shot_1", "shot_1"]);
    }

    const stalePreview = previewPlanPatch(db, "prj_1", {
      patch: {
        patchId: "patch_p2",
        planId: plan.planId,
        baseRevision: plan.revision + 5,
        summary: "过期补丁",
        ops: [{ op: "remove_shots", ids: ["shot_1"] }],
      },
    });
    expect(stalePreview.ok).toBe(true);
    if (stalePreview.ok) expect(stalePreview.value.stale).toBe(true);
  });

  it("commits a patch with CAS: stale revisions are rejected and content stays", () => {
    const db = fixture();
    const plan = planFor("prj_1");
    saveCreativePlan(db, userCtx("prj_1"), { plan, requestId: "req_1" });

    const staleCommit = commitPlanPatch(db, userCtx("prj_1", 0), {
      patch: {
        patchId: "patch_stale",
        planId: plan.planId,
        baseRevision: plan.revision + 3,
        summary: "过期",
        ops: [{ op: "remove_shots", ids: ["shot_1"] }],
      },
      requestId: "req_stale",
    });
    expect(staleCommit).toMatchObject({ ok: false, code: "version_conflict" });

    const commit = commitPlanPatch(db, userCtx("prj_1", 0), {
      patch: {
        patchId: "patch_ok",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "补一个镜头",
        ops: [
          {
            op: "upsert_shots",
            shots: [
              {
                id: "shot_2",
                sceneId: "scene_1",
                action: "姐姐转身离开",
                goal: "",
                lineIds: [],
                cameraIntent: "",
                timing: { durationMs: 3000 },
              },
            ],
          },
        ],
      },
      requestId: "req_commit_1",
    });
    expect(commit.ok).toBe(true);
    if (commit.ok) {
      expect(commit.value.revision).toBe(plan.revision + 1);
      expect(commit.value.plan.shots.some((shot) => shot.id === "shot_2")).toBe(true);
    }

    // a replay of the same commit requestId is idempotent
    const replay = commitPlanPatch(db, userCtx("prj_1", 1), {
      patch: {
        patchId: "patch_ok",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "补一个镜头",
        ops: [
          {
            op: "upsert_shots",
            shots: [
              {
                id: "shot_2",
                sceneId: "scene_1",
                action: "姐姐转身离开",
                goal: "",
                lineIds: [],
                cameraIntent: "",
                timing: { durationMs: 3000 },
              },
            ],
          },
        ],
      },
      requestId: "req_commit_1",
    });
    expect(replay.ok).toBe(true);
    expect(replay.ok && replay.reused).toBe(true);

    const differentSameKey = commitPlanPatch(db, userCtx("prj_1", 1), {
      patch: {
        patchId: "patch_ok_other",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "同 key 不同内容",
        ops: [{ op: "remove_shots", ids: ["shot_1"] }],
      },
      requestId: "req_commit_1",
    });
    expect(differentSameKey).toMatchObject({ ok: false, code: "version_conflict" });

    const invalidSameKey = commitPlanPatch(db, userCtx("prj_1", 1), {
      patch: { invalid: true } as never,
      requestId: "req_commit_1",
    });
    expect(invalidSameKey).toMatchObject({ ok: false, code: "invalid_input" });

    const later = commitPlanPatch(db, userCtx("prj_1", 1), {
      patch: {
        patchId: "patch_later",
        planId: plan.planId,
        baseRevision: plan.revision + 1,
        summary: "再补一个事实",
        ops: [
          {
            op: "upsert_facts",
            facts: [
              { id: "fact_later", value: "later", source: "user", status: "provided_unverified" },
            ],
          },
        ],
      },
      requestId: "req_commit_2",
    });
    expect(later.ok).toBe(true);
    const oldReplay = commitPlanPatch(db, userCtx("prj_1", 2), {
      patch: {
        patchId: "patch_ok",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "补一个镜头",
        ops: [
          {
            op: "upsert_shots",
            shots: [
              {
                id: "shot_2",
                sceneId: "scene_1",
                action: "姐姐转身离开",
                goal: "",
                lineIds: [],
                cameraIntent: "",
                timing: { durationMs: 3000 },
              },
            ],
          },
        ],
      },
      requestId: "req_commit_1",
    });
    expect(oldReplay).toMatchObject({ ok: true, reused: true });
  });

  it("keeps manual edits from overwriting approved snapshots (snapshotRefs preserved)", () => {
    const db = fixture();
    const plan = planFor("prj_1");
    const saved = saveCreativePlan(db, userCtx("prj_1"), {
      plan,
      requestId: "req_1",
      snapshotRefs: ["ver_approved_1"],
    });
    expect(saved.ok).toBe(true);

    const commit = commitPlanPatch(db, userCtx("prj_1", 0), {
      patch: {
        patchId: "patch_manual",
        planId: plan.planId,
        baseRevision: plan.revision,
        summary: "手工微调",
        ops: [
          {
            op: "upsert_facts",
            facts: [
              {
                id: "fact_9",
                value: "手工补充",
                source: "用户输入",
                status: "provided_unverified",
              },
            ],
          },
        ],
      },
      requestId: "req_manual",
    });
    expect(commit.ok).toBe(true);

    const read = readCreativePlan(db, "prj_1");
    expect(read.ok).toBe(true);
    if (read.ok) {
      // the approved snapshot reference survives later revisions
      expect(read.value.snapshotRefs).toContain("ver_approved_1");
      expect(read.value.revision).toBe(plan.revision + 1);
    }
  });

  it("applies patch ops purely and deterministically", () => {
    const plan = planFor("prj_1");
    const patched = applyPlanPatchOps(plan, {
      patchId: "patch_x",
      planId: plan.planId,
      baseRevision: plan.revision,
      summary: "移除组",
      ops: [{ op: "remove_groups", ids: ["grp_1"] }],
    });
    expect(patched.revision).toBe(plan.revision + 1);
    expect(patched.groups).toEqual([]);
    // the original plan is untouched
    expect(plan.groups).toHaveLength(1);
  });
});
