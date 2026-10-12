import { join } from "node:path";
import {
  createDb,
  deliveryCompilationMembers,
  deliveryCompilations,
  deliveryGateRuns,
  deliveryTimelines,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  users,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  addCompilationMember,
  cancelDeliveryCompilation,
  completeDeliveryCompilation,
  createDeliveryCompilation,
  deleteDeliveryCompilation,
  failDeliveryCompilation,
  getDeliveryCompilation,
  listDeliveryCompilations,
  markDeliveryCompilationRunning,
  removeCompilationMember,
  reorderCompilationMembers,
  retryDeliveryCompilation,
  startDeliveryCompilation,
} from "./deliveryCompilation";

type Db = ReturnType<typeof makeDb>;

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"])
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  return db;
}

const context = (projectId = "prj_1") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: `op_${projectId}`,
});

/** 一集已出厂成片：剧集 + 成功时间线（final）+ 输出候选 + pass 门禁运行。返回时间线 id。 */
function seedEpisode(
  db: Db,
  n: number,
  options: { projectId?: string; draft?: boolean; gate?: string; aspect?: string } = {},
) {
  const projectId = options.projectId ?? "prj_1";
  const id = `${projectId}_e${n}`;
  db.insert(scriptEpisodes)
    .values({ id, projectId, episode: n, name: `EP${n}`, createdAt: 1, updatedAt: 1 })
    .run();
  const timelineId = `tl_${id}`;
  const candidateId = `cand_${id}`;
  db.insert(mediaCandidates)
    .values({
      id: candidateId,
      projectId,
      targetKind: "delivery_timeline",
      targetId: timelineId,
      mediaKind: "video_composite",
      filePath: `final/${id}.mp4`,
      state: "succeeded",
      createdAt: 1,
    })
    .run();
  db.insert(deliveryTimelines)
    .values({
      id: timelineId,
      projectId,
      timelineKey: `ep:${id}:${options.aspect ?? "9:16"}:zh:${options.draft ? "draft" : "final"}:abc`,
      sourceFingerprint: `fp_${id}`,
      aspectRatio: options.aspect ?? "9:16",
      locale: "zh",
      status: "succeeded",
      outputCandidateId: candidateId,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(deliveryGateRuns)
    .values({
      id: `gate_${id}`,
      projectId,
      candidateKind: "media_candidate",
      candidateId,
      policyVersion: "2",
      sourceFingerprint: `fp_${id}`,
      status: options.gate ?? "pass",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return { id, timelineId, candidateId };
}

const base = { compilationKey: "series:9:16:zh", aspectRatio: "9:16", locale: "zh" };

function setup(count = 2) {
  const db = makeDb();
  const episodes = Array.from({ length: count }, (_, index) => seedEpisode(db, index + 1));
  const created = createDeliveryCompilation(db, context(), base);
  if (!created.ok) throw new Error(created.message);
  return { db, episodes, compilationId: created.value.compilation.id };
}

function addAll(db: Db, compilationId: string, episodes: { id: string; timelineId: string }[]) {
  for (const episode of episodes) {
    const result = addCompilationMember(db, context(), compilationId, {
      scriptEpisodeId: episode.id,
      timelineId: episode.timelineId,
    });
    if (!result.ok) throw new Error(result.message);
  }
}

describe("delivery compilation owner", () => {
  it("按 key 幂等建合集；key 相同但画幅或语言不同拒绝", () => {
    const db = makeDb();
    const first = createDeliveryCompilation(db, context(), base);
    const again = createDeliveryCompilation(db, context(), base);
    expect(first).toMatchObject({ ok: true, value: { compilation: { status: "preview" } } });
    expect(again.ok && again.reused).toBe(true);
    expect(
      createDeliveryCompilation(db, context(), { ...base, aspectRatio: "16:9" }),
    ).toMatchObject({
      ok: false,
      code: "already_exists",
    });
    expect(createDeliveryCompilation(db, context("prj_2"), base)).toMatchObject({ ok: true });
    expect(db.select().from(deliveryCompilations).all()).toHaveLength(2);
  });

  it("成员必须是已出厂的非草稿成片：成功、同画幅语言、输出候选一致、门禁 pass", () => {
    const { db, compilationId } = setup(0);
    const add = (ep: ReturnType<typeof seedEpisode>) =>
      addCompilationMember(db, context(), compilationId, {
        scriptEpisodeId: ep.id,
        timelineId: ep.timelineId,
      });
    expect(add(seedEpisode(db, 1, { draft: true }))).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(add(seedEpisode(db, 2, { gate: "fail" }))).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(add(seedEpisode(db, 3, { aspect: "16:9" }))).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    const notSucceeded = seedEpisode(db, 4);
    db.update(deliveryTimelines)
      .set({ status: "failed" })
      .where(eq(deliveryTimelines.id, notSucceeded.timelineId))
      .run();
    expect(add(notSucceeded)).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(add(seedEpisode(db, 5))).toMatchObject({ ok: true });
    expect(
      addCompilationMember(db, context(), compilationId, {
        scriptEpisodeId: "prj_1_e1",
        timelineId: "tl_missing",
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
  });

  it("一集只能进一次；增删成员与重排只在 preview，顺序连续", () => {
    const { db, episodes, compilationId } = setup(3);
    addAll(db, compilationId, episodes);
    expect(
      addCompilationMember(db, context(), compilationId, {
        scriptEpisodeId: episodes[0]!.id,
        timelineId: episodes[0]!.timelineId,
      }),
    ).toMatchObject({ ok: false, code: "already_exists" });

    const orders = () =>
      getDeliveryCompilation(db, context(), compilationId).ok
        ? (
            getDeliveryCompilation(db, context(), compilationId) as {
              value: { members: { scriptEpisodeId: string; ord: number }[] };
            }
          ).value.members.map((member) => `${member.ord}:${member.scriptEpisodeId}`)
        : [];
    expect(orders()).toEqual(["0:prj_1_e1", "1:prj_1_e2", "2:prj_1_e3"]);

    expect(removeCompilationMember(db, context(), compilationId, "prj_1_e2")).toMatchObject({
      ok: true,
    });
    expect(orders()).toEqual(["0:prj_1_e1", "1:prj_1_e3"]);

    expect(
      reorderCompilationMembers(db, context(), compilationId, ["prj_1_e3", "prj_1_e1"]),
    ).toMatchObject({ ok: true });
    expect(orders()).toEqual(["0:prj_1_e3", "1:prj_1_e1"]);
    expect(reorderCompilationMembers(db, context(), compilationId, ["prj_1_e3"])).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
  });

  it("start 要求每一集都在合集里，缺集给出缺失清单；成员齐全后 preview → queued", () => {
    const { db, episodes, compilationId } = setup(2);
    addAll(db, compilationId, [episodes[0]!]);
    const blocked = startDeliveryCompilation(db, context(), compilationId, "task_1");
    expect(blocked).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(!blocked.ok && blocked.details).toMatchObject({
      reason: "series_blocked",
      missingEpisodeIds: ["prj_1_e2"],
    });

    addAll(db, compilationId, [episodes[1]!]);
    const started = startDeliveryCompilation(db, context(), compilationId, "task_1");
    expect(started).toMatchObject({
      ok: true,
      value: { compilation: { status: "queued", taskId: "task_1" } },
    });
    expect(startDeliveryCompilation(db, context(), compilationId, "task_1")).toMatchObject({
      ok: true,
      reused: true,
    });
    expect(startDeliveryCompilation(db, context(), compilationId, "task_2")).toMatchObject({
      ok: false,
      code: "already_exists",
    });
    expect(
      addCompilationMember(db, context(), compilationId, {
        scriptEpisodeId: episodes[0]!.id,
        timelineId: episodes[0]!.timelineId,
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("某集重装、门禁变化或成片被换掉后，合集读时判过期，且不能再启动", () => {
    const { db, episodes, compilationId } = setup(2);
    addAll(db, compilationId, episodes);
    const read = () => {
      const result = getDeliveryCompilation(db, context(), compilationId);
      if (!result.ok) throw new Error(result.message);
      return result.value;
    };
    expect(read()).toMatchObject({ stale: false, effectiveStatus: "preview" });

    db.update(deliveryGateRuns)
      .set({ status: "fail" })
      .where(eq(deliveryGateRuns.id, "gate_prj_1_e1"))
      .run();
    expect(read()).toMatchObject({ stale: true, effectiveStatus: "stale" });
    expect(startDeliveryCompilation(db, context(), compilationId, "task_1")).toMatchObject({
      ok: false,
      code: "invalid_transition",
    });
    expect(read().compilation.status).toBe("stale");

    db.update(deliveryGateRuns)
      .set({ status: "pass" })
      .where(eq(deliveryGateRuns.id, "gate_prj_1_e1"))
      .run();
  });

  it("时间线换了新输出候选同样让合集过期", () => {
    const { db, episodes, compilationId } = setup(1);
    addAll(db, compilationId, episodes);
    db.insert(mediaCandidates)
      .values({
        id: "cand_new",
        projectId: "prj_1",
        targetKind: "delivery_timeline",
        targetId: episodes[0]!.timelineId,
        mediaKind: "video_composite",
        filePath: "final/new.mp4",
        state: "succeeded",
        createdAt: 2,
      })
      .run();
    db.update(deliveryTimelines)
      .set({ outputCandidateId: "cand_new" })
      .where(eq(deliveryTimelines.id, episodes[0]!.timelineId))
      .run();
    const read = getDeliveryCompilation(db, context(), compilationId);
    expect(read).toMatchObject({ ok: true, value: { stale: true } });
  });

  it("worker 状态机：running → succeeded 并写合集产物候选（delivery_compilation）", () => {
    const { db, episodes, compilationId } = setup(2);
    addAll(db, compilationId, episodes);
    startDeliveryCompilation(db, context(), compilationId, "task_1");
    expect(
      markDeliveryCompilationRunning(db, context(), compilationId, "task_other"),
    ).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(markDeliveryCompilationRunning(db, context(), compilationId, "task_1")).toMatchObject({
      ok: true,
      value: { compilation: { status: "running" } },
    });
    const done = completeDeliveryCompilation(
      db,
      context(),
      compilationId,
      "task_1",
      "final/prj_1/series/c.mp4",
    );
    expect(done).toMatchObject({ ok: true, value: { compilation: { status: "succeeded" } } });
    const candidate = db
      .select()
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.targetKind, "delivery_compilation"),
          eq(mediaCandidates.targetId, compilationId),
        ),
      )
      .get();
    expect(candidate).toMatchObject({
      mediaKind: "video_composite",
      state: "succeeded",
      filePath: "final/prj_1/series/c.mp4",
      projectId: "prj_1",
    });
    expect(done.ok && done.value.compilation.outputCandidateId).toBe(candidate?.id);
    expect(
      completeDeliveryCompilation(db, context(), compilationId, "task_1", "final/other.mp4"),
    ).toMatchObject({
      ok: true,
    });
    expect(
      db
        .select()
        .from(mediaCandidates)
        .where(eq(mediaCandidates.targetKind, "delivery_compilation"))
        .all(),
    ).toHaveLength(1);
    expect(deleteDeliveryCompilation(db, context(), compilationId)).toMatchObject({ ok: true });
  });

  it("失败、取消、重试", () => {
    const { db, episodes, compilationId } = setup(1);
    addAll(db, compilationId, episodes);
    startDeliveryCompilation(db, context(), compilationId, "task_1");
    markDeliveryCompilationRunning(db, context(), compilationId, "task_1");
    expect(
      failDeliveryCompilation(db, context(), compilationId, "task_1", "series_true_peak_exceeded"),
    ).toMatchObject({
      ok: true,
      value: { compilation: { status: "failed", errorCode: "series_true_peak_exceeded" } },
    });
    expect(retryDeliveryCompilation(db, context(), compilationId, "task_2")).toMatchObject({
      ok: true,
      value: { compilation: { status: "queued", taskId: "task_2", errorCode: null } },
    });
    expect(cancelDeliveryCompilation(db, context(), compilationId)).toMatchObject({
      ok: true,
      value: { compilation: { status: "cancelled", errorCode: "cancelled" } },
    });
    expect(retryDeliveryCompilation(db, context(), compilationId, "task_3")).toMatchObject({
      ok: true,
    });
  });

  it("清除：运行中不可删，其余删成员与合集", () => {
    const { db, episodes, compilationId } = setup(1);
    addAll(db, compilationId, episodes);
    startDeliveryCompilation(db, context(), compilationId, "task_1");
    expect(deleteDeliveryCompilation(db, context(), compilationId)).toMatchObject({
      ok: false,
      code: "invalid_transition",
    });
    cancelDeliveryCompilation(db, context(), compilationId);
    expect(deleteDeliveryCompilation(db, context(), compilationId)).toMatchObject({ ok: true });
    expect(db.select().from(deliveryCompilations).all()).toEqual([]);
    expect(db.select().from(deliveryCompilationMembers).all()).toEqual([]);
  });

  it("全部读写带项目隔离", () => {
    const { db, episodes, compilationId } = setup(1);
    addAll(db, compilationId, episodes);
    const other = context("prj_2");
    expect(getDeliveryCompilation(db, other, compilationId)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(listDeliveryCompilations(db, other)).toEqual([]);
    expect(listDeliveryCompilations(db, context())).toHaveLength(1);
    expect(startDeliveryCompilation(db, other, compilationId, "t")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(removeCompilationMember(db, other, compilationId, episodes[0]!.id)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(cancelDeliveryCompilation(db, other, compilationId)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(deleteDeliveryCompilation(db, other, compilationId)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    const foreign = seedEpisode(db, 1, { projectId: "prj_2" });
    expect(
      addCompilationMember(db, context(), compilationId, {
        scriptEpisodeId: foreign.id,
        timelineId: foreign.timelineId,
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
  });
});
