/**
 * 拉片命令 owner 的契约回归（拉片设计 D-801、D-806）：创建范围、任务过期保护、级联删除与建议生命周期。
 *
 * 跨层：命令 → 真实 sqlite 迁移与真实表 → `applyStoryboardEdit`（采纳走分镜写入 owner）。
 * 替身：无 mock；Data Root 与临时目录都放在 `CALLIOPE_TEMP_ROOT` 或 R: 下的任务目录。
 * 时间控制：命令内部用真实时钟，用例只断言结构与状态，不断言具体时间戳。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  referenceBreakdownShots,
  referenceBreakdowns,
  runMigrations,
  storyboardReferenceSuggestions,
  storyboards,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  attachBreakdownTask,
  attachBreakdownTranscript,
  completeBreakdownPicture,
  createReferenceBreakdown,
  createStoryboardSuggestions,
  deleteReferenceBreakdown,
  markBreakdownRunning,
  materializeBreakdownShots,
  recordBreakdownSegmentScan,
  recordShotKeyframe,
  recordShotVision,
  recordTranscriptChunk,
  resolveStoryboardSuggestion,
  revertStoryboardSuggestion,
  settleBreakdownTask,
  suggestionValuesFromShot,
} from "./referenceBreakdownCommands";

const tempBase =
  process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E03-breakdown-commands";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "data-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const EPISODE_ID = "sep_1";
const ALL = ["shotSize", "cameraMovement", "durationSec"] as const;

function codeOf(result: { ok: boolean; details?: unknown }): unknown {
  return (result as { details?: { code?: string } }).details?.code;
}

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users).values({ id: "usr_1", name: "U", passwordHash: "h", createdAt: 1 }).run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(creationScopes)
      .values({
        id: `scope_${id}`,
        ownerUserId: "usr_1",
        projectId: id,
        kind: "project",
        createdAt: 1,
      })
      .run();
  }
  return db;
}

function addVersion(
  db: MuvkaDb,
  input: { id: string; mediaKind: "video" | "image"; projectId?: string },
): void {
  db.insert(mediaAssetVersions)
    .values({
      id: input.id,
      ownerUserId: "usr_1",
      dataRef: `storage/videos/${input.id}.mp4`,
      sha256: input.id,
      byteLength: 10,
      mediaKind: input.mediaKind,
      mediaType: input.mediaKind === "video" ? "video/mp4" : "image/png",
      displayName: `${input.id}.mp4`,
      createdAt: 1,
    })
    .run();
  if (input.projectId) {
    db.insert(mediaAssetMemberships)
      .values({
        id: `mem_${input.id}`,
        scopeId: `scope_${input.projectId}`,
        mediaVersionId: input.id,
        sourceKind: "upload",
        sourceId: input.id,
        createdAt: 1,
      })
      .run();
  }
}

function addStoryboard(db: MuvkaDb, id: string, order: number, episodeId = EPISODE_ID): void {
  db.insert(storyboards)
    .values({
      id,
      projectId: "prj_1",
      scriptEpisodeId: episodeId,
      order,
      durationSec: 3,
      visualPrompt: "原提示词",
      promptStatus: "authored",
      videoDesc: { shotSize: "wide", cameraMovement: "static" },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

/** 建一份已挂任务、有两个镜头的拉片。 */
function seedBreakdown(db: MuvkaDb) {
  addVersion(db, { id: "ver_video", mediaKind: "video", projectId: "prj_1" });
  const created = createReferenceBreakdown(db, {
    projectId: "prj_1",
    sourceMediaVersionId: "ver_video",
  });
  if (!created.ok) throw new Error("create failed");
  const breakdownId = created.value.breakdown.id;
  const attached = attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_1" });
  if (!attached.ok) throw new Error("attach failed");
  const shots = materializeBreakdownShots(db, {
    projectId: "prj_1",
    breakdownId,
    expectedTaskId: "tsk_1",
    shots: [
      { startMs: 0, endMs: 2_000, cutScore: null },
      { startMs: 2_000, endMs: 5_500, cutScore: 0.8 },
    ],
  });
  if (!shots.ok) throw new Error("materialize failed");
  const rows = db
    .select()
    .from(referenceBreakdownShots)
    .where(eq(referenceBreakdownShots.breakdownId, breakdownId))
    .orderBy(referenceBreakdownShots.ord)
    .all();
  return { breakdownId, shotIds: rows.map((row) => row.id) };
}

describe("D-801 创建与任务保护", () => {
  it("创建拒绝不在本项目范围的媒体版本与非视频版本，且不建行", () => {
    const db = makeDb();
    addVersion(db, { id: "ver_other", mediaKind: "video", projectId: "prj_2" });
    addVersion(db, { id: "ver_none", mediaKind: "video" });
    addVersion(db, { id: "ver_img", mediaKind: "image", projectId: "prj_1" });

    const other = createReferenceBreakdown(db, {
      projectId: "prj_1",
      sourceMediaVersionId: "ver_other",
    });
    const none = createReferenceBreakdown(db, {
      projectId: "prj_1",
      sourceMediaVersionId: "ver_none",
    });
    const image = createReferenceBreakdown(db, {
      projectId: "prj_1",
      sourceMediaVersionId: "ver_img",
    });

    expect(other.ok).toBe(false);
    expect(codeOf(other)).toBe("breakdown_source_not_found");
    expect(none.ok).toBe(false);
    expect(codeOf(none)).toBe("breakdown_source_not_found");
    expect(image.ok).toBe(false);
    expect(codeOf(image)).toBe("breakdown_source_not_video");
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
  });

  it("创建冻结参数并以媒体版本名作缺省标题", () => {
    const db = makeDb();
    addVersion(db, { id: "ver_video", mediaKind: "video", projectId: "prj_1" });
    const created = createReferenceBreakdown(db, {
      projectId: "prj_1",
      sourceMediaVersionId: "ver_video",
      params: { sceneThreshold: 0.4, minShotMs: 800 },
    });
    if (!created.ok) throw new Error("create failed");
    expect(created.value.breakdown).toMatchObject({
      title: "ver_video.mp4",
      state: "queued",
      taskId: null,
      params: { sceneThreshold: 0.4, minShotMs: 800, vision: true },
    });
    const invalid = createReferenceBreakdown(db, {
      projectId: "prj_1",
      sourceMediaVersionId: "ver_video",
      params: { sceneThreshold: 0.33 },
    });
    expect(codeOf(invalid)).toBe("breakdown_invalid_params");
  });

  it("带过期 taskId 的写返回 task_superseded 且不改行", () => {
    const db = makeDb();
    const { breakdownId, shotIds } = seedBreakdown(db);
    const before = db
      .select()
      .from(referenceBreakdowns)
      .where(eq(referenceBreakdowns.id, breakdownId))
      .get();

    const stale = { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_old" };
    const results = [
      markBreakdownRunning(db, stale),
      recordShotKeyframe(db, {
        ...stale,
        shotId: shotIds[0] as string,
        keyframeRef: "storage/images/x.jpg",
      }),
      recordShotVision(db, { ...stale, shotId: shotIds[0] as string, visionState: "failed" }),
      completeBreakdownPicture(db, stale),
      recordBreakdownSegmentScan(db, {
        ...stale,
        recipeVersion: "v1",
        planned: [{ index: 0, startMs: 0, endMs: 1000 }],
        segmentIndex: 0,
        candidates: [],
      }),
    ];

    for (const result of results) {
      expect(result.ok).toBe(false);
      expect(codeOf(result)).toBe("task_superseded");
    }
    const after = db
      .select()
      .from(referenceBreakdowns)
      .where(eq(referenceBreakdowns.id, breakdownId))
      .get();
    expect(after).toEqual(before);
    expect(
      db
        .select()
        .from(referenceBreakdownShots)
        .all()
        .every((shot) => shot.keyframeRef === null),
    ).toBe(true);
  });

  it("attachBreakdownTask 只接受新行或 failed / cancelled，并发继续只有一次生效", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    const running = markBreakdownRunning(db, {
      projectId: "prj_1",
      breakdownId,
      expectedTaskId: "tsk_1",
    });
    expect(running.ok).toBe(true);
    const whileRunning = attachBreakdownTask(db, {
      projectId: "prj_1",
      breakdownId,
      taskId: "tsk_2",
    });
    expect(codeOf(whileRunning)).toBe("breakdown_not_resumable");

    settleBreakdownTask(db, { id: "tsk_1", errorCode: "breakdown_source_missing" }, "failed");
    expect(db.select().from(referenceBreakdowns).get()).toMatchObject({
      state: "failed",
      failureCode: "breakdown_source_missing",
    });

    const first = attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_2" });
    const second = attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_3" });
    expect(first.ok).toBe(true);
    expect(codeOf(second)).toBe("breakdown_not_resumable");
    expect(db.select().from(referenceBreakdowns).get()).toMatchObject({
      state: "queued",
      taskId: "tsk_2",
      failureCode: null,
    });
  });

  it("旧任务迟到的终态不覆盖新任务；成功的拉片不被回退", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    markBreakdownRunning(db, { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_1" });
    settleBreakdownTask(db, { id: "tsk_1" }, "cancelled");
    attachBreakdownTask(db, { projectId: "prj_1", breakdownId, taskId: "tsk_2" });

    const late = settleBreakdownTask(db, { id: "tsk_1" }, "failed");
    expect(late.ok && late.value.settled).toBe(false);
    expect(db.select().from(referenceBreakdowns).get()).toMatchObject({
      state: "queued",
      taskId: "tsk_2",
    });

    markBreakdownRunning(db, { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_2" });
    completeBreakdownPicture(db, { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_2" });
    settleBreakdownTask(db, { id: "tsk_2" }, "failed");
    expect(db.select().from(referenceBreakdowns).get()).toMatchObject({
      state: "succeeded",
      phase: "done",
    });
  });

  it("段扫描 checkpoint：配方一致保留已完成段，不一致整表重建", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    const base = { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_1" };
    const planned = [
      { index: 0, startMs: 0, endMs: 120_000 },
      { index: 1, startMs: 120_000, endMs: 200_000 },
    ];
    recordBreakdownSegmentScan(db, {
      ...base,
      recipeVersion: "v1",
      planned,
      segmentIndex: 0,
      candidates: [{ ptsMs: 10, score: 0.9 }],
    });
    const second = recordBreakdownSegmentScan(db, {
      ...base,
      recipeVersion: "v1",
      planned,
      segmentIndex: 1,
      candidates: [],
    });
    expect(second.ok && second.value).toEqual({ segmentsDone: 2, segmentsTotal: 2 });

    const rebuilt = recordBreakdownSegmentScan(db, {
      ...base,
      recipeVersion: "v2",
      planned,
      segmentIndex: 0,
      candidates: [],
    });
    expect(rebuilt.ok && rebuilt.value).toEqual({ segmentsDone: 1, segmentsTotal: 2 });
  });

  it("物化镜头相同则复用、不同则整表替换", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    const base = { projectId: "prj_1", breakdownId, expectedTaskId: "tsk_1" };
    const same = materializeBreakdownShots(db, {
      ...base,
      shots: [
        { startMs: 0, endMs: 2_000, cutScore: null },
        { startMs: 2_000, endMs: 5_500, cutScore: 0.8 },
      ],
    });
    expect(same.ok && same.reused).toBe(true);
    const changed = materializeBreakdownShots(db, {
      ...base,
      shots: [{ startMs: 0, endMs: 5_500, cutScore: null }],
    });
    expect(changed.ok && changed.reused).toBeUndefined();
    expect(db.select().from(referenceBreakdownShots).all()).toHaveLength(1);
  });

  it("删除拉片级联删除镜头与建议，并删除中间产物目录", () => {
    const db = makeDb();
    const { breakdownId, shotIds } = seedBreakdown(db);
    addStoryboard(db, "sb_1", 0);
    createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: shotIds[0] as string, storyboardId: "sb_1" }],
      fields: ["durationSec"],
    });
    const dir = join(dataDir, "storage", "intermediate", "breakdowns", breakdownId, "work");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "frame.jpg"), "x");
    const cancelled: string[] = [];

    const result = deleteReferenceBreakdown(db, {
      projectId: "prj_1",
      breakdownId,
      cancelTask: (taskId) => cancelled.push(taskId),
    });

    expect(result.ok).toBe(true);
    expect(cancelled).toEqual(["tsk_1"]);
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(db.select().from(referenceBreakdownShots).all()).toHaveLength(0);
    expect(db.select().from(storyboardReferenceSuggestions).all()).toHaveLength(0);
    expect(existsSync(join(dataDir, "storage", "intermediate", "breakdowns", breakdownId))).toBe(
      false,
    );
    expect(db.select().from(storyboards).all()).toHaveLength(1);
  });

  it("删除拉片按项目隔离", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    const result = deleteReferenceBreakdown(db, { projectId: "prj_2", breakdownId });
    expect(codeOf(result)).toBe("breakdown_not_found");
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(1);
  });
});

describe("台词识别块", () => {
  it("识别块按与镜头区间重叠分配，过期识别任务被拒", () => {
    const db = makeDb();
    const { breakdownId } = seedBreakdown(db);
    const attached = attachBreakdownTranscript(db, {
      projectId: "prj_1",
      breakdownId,
      taskId: "tsk_tr1",
    });
    expect(attached.ok).toBe(true);
    const conflict = attachBreakdownTranscript(db, {
      projectId: "prj_1",
      breakdownId,
      taskId: "tsk_tr2",
    });
    expect(codeOf(conflict)).toBe("breakdown_dialogue_conflict");

    const stale = recordTranscriptChunk(db, {
      projectId: "prj_1",
      breakdownId,
      expectedTranscriptTaskId: "tsk_trX",
      chunk: { index: 0, startMs: 0, endMs: 5_500, done: true, lines: [] },
    });
    expect(codeOf(stale)).toBe("task_superseded");

    recordTranscriptChunk(db, {
      projectId: "prj_1",
      breakdownId,
      expectedTranscriptTaskId: "tsk_tr1",
      chunk: {
        index: 0,
        startMs: 0,
        endMs: 5_500,
        done: true,
        lines: [
          { startMs: 100, endMs: 900, text: "第一句" },
          { startMs: 1_800, endMs: 2_600, text: "跨镜的一句" },
          { startMs: 3_000, endMs: 4_000, text: "第三句" },
        ],
      },
    });
    const shots = db
      .select()
      .from(referenceBreakdownShots)
      .orderBy(referenceBreakdownShots.ord)
      .all();
    expect((shots[0]?.dialogueLines as { text: string }[]).map((l) => l.text)).toEqual([
      "第一句",
      "跨镜的一句",
    ]);
    expect((shots[1]?.dialogueLines as { text: string }[]).map((l) => l.text)).toEqual([
      "跨镜的一句",
      "第三句",
    ]);
  });
});

describe("D-806 分镜参考建议", () => {
  function seedWithVision(db: MuvkaDb) {
    const seeded = seedBreakdown(db);
    const base = { projectId: "prj_1", breakdownId: seeded.breakdownId, expectedTaskId: "tsk_1" };
    markBreakdownRunning(db, base);
    recordShotVision(db, {
      ...base,
      shotId: seeded.shotIds[0] as string,
      visionState: "done",
      vision: { shotSize: "close_up", cameraMovement: "push_in", action: "a", notes: "" },
    });
    recordShotVision(db, {
      ...base,
      shotId: seeded.shotIds[1] as string,
      visionState: "done",
      vision: { shotSize: "uncertain", cameraMovement: "static", action: "b", notes: "" },
    });
    addStoryboard(db, "sb_1", 0);
    addStoryboard(db, "sb_2", 1);
    return seeded;
  }

  function createOne(db: MuvkaDb) {
    const seeded = seedWithVision(db);
    const created = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId: seeded.breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: seeded.shotIds[0] as string, storyboardId: "sb_1" }],
      fields: [...ALL],
    });
    if (!created.ok) throw new Error("create failed");
    const suggestion = db.select().from(storyboardReferenceSuggestions).get();
    return { ...seeded, suggestionId: (suggestion as { id: string }).id };
  }

  it("建议值：时长恒有，景别与运镜只在视觉 done 且非 uncertain 时给出", () => {
    expect(
      suggestionValuesFromShot(
        {
          startMs: 0,
          endMs: 2_040,
          visionState: "done",
          vision: { shotSize: "close_up", cameraMovement: "uncertain" },
        },
        ALL,
      ),
    ).toEqual({ shotSize: "close_up", durationSec: 2 });
    expect(
      suggestionValuesFromShot({ startMs: 0, endMs: 30, visionState: "failed", vision: null }, ALL),
    ).toEqual({ durationSec: 0.1 });
    expect(
      suggestionValuesFromShot({ startMs: 0, endMs: 3_000, visionState: "pending", vision: null }, [
        "shotSize",
      ]),
    ).toEqual({});
  });

  it("创建只写建议表不改分镜；同分镜旧待处理建议被替代；无可建议值的跳过", () => {
    const db = makeDb();
    const { breakdownId, shotIds } = seedWithVision(db);
    const boardBefore = db.select().from(storyboards).all();

    const first = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [
        { shotId: shotIds[0] as string, storyboardId: "sb_1" },
        { shotId: shotIds[1] as string, storyboardId: "sb_2" },
      ],
      fields: ["shotSize"],
    });
    // 第二镜景别 uncertain：没有可建议值，跳过。
    expect(first.ok && first.value).toEqual({
      created: 1,
      superseded: 0,
      skipped: [{ storyboardId: "sb_2", reason: "no_values" }],
    });
    expect(db.select().from(storyboards).all()).toEqual(boardBefore);

    const second = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: shotIds[0] as string, storyboardId: "sb_1" }],
      fields: ["shotSize", "durationSec"],
    });
    expect(second.ok && second.value.superseded).toBe(1);
    const states = db
      .select()
      .from(storyboardReferenceSuggestions)
      .all()
      .map((row) => row.state)
      .sort();
    expect(states).toEqual(["pending", "superseded"]);
  });

  it("创建校验：分镜须在同一集与本项目，镜头须在该拉片", () => {
    const db = makeDb();
    const { breakdownId, shotIds } = seedWithVision(db);
    addStoryboard(db, "sb_other_ep", 2, "sep_other");
    const wrongEpisode = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: shotIds[0] as string, storyboardId: "sb_other_ep" }],
      fields: ["durationSec"],
    });
    expect(codeOf(wrongEpisode)).toBe("suggestion_storyboard_mismatch");
    const wrongShot = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: "rbs_missing", storyboardId: "sb_1" }],
      fields: ["durationSec"],
    });
    expect(codeOf(wrongShot)).toBe("suggestion_shot_mismatch");
    const duplicate = createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [
        { shotId: shotIds[0] as string, storyboardId: "sb_1" },
        { shotId: shotIds[1] as string, storyboardId: "sb_1" },
      ],
      fields: ["durationSec"],
    });
    expect(codeOf(duplicate)).toBe("suggestion_invalid_input");
    expect(db.select().from(storyboardReferenceSuggestions).all()).toHaveLength(0);
  });

  it("采纳只改所选字段、不重置提示词状态，并返回采纳前的值", () => {
    const db = makeDb();
    const { suggestionId } = createOne(db);

    const result = resolveStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      adopt: ["shotSize", "durationSec"],
      dismiss: ["cameraMovement"],
    });

    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.value.previous).toEqual({ shotSize: "wide", durationSec: 3 });
    expect(result.value.suggestion).toMatchObject({
      state: "resolved",
      fieldStates: { shotSize: "adopted", cameraMovement: "dismissed", durationSec: "adopted" },
    });
    const board = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(board).toMatchObject({
      durationSec: 2,
      promptStatus: "authored",
      visualPrompt: "原提示词",
    });
    expect(board?.videoDesc).toMatchObject({ shotSize: "close_up", cameraMovement: "static" });

    const again = resolveStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      adopt: ["shotSize"],
      dismiss: [],
    });
    expect(codeOf(again)).toBe("suggestion_not_pending");
  });

  it("撤销恢复采纳前一刻的值；分镜值被改动后返回 suggestion_revert_conflict", () => {
    const db = makeDb();
    const { suggestionId } = createOne(db);
    resolveStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      adopt: ["shotSize", "durationSec"],
      dismiss: [],
    });

    const reverted = revertStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      fields: ["shotSize"],
    });
    if (!reverted.ok) throw new Error(JSON.stringify(reverted));
    expect(reverted.value.suggestion).toMatchObject({
      state: "pending",
      fieldStates: { shotSize: "pending", durationSec: "adopted", cameraMovement: "pending" },
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.videoDesc,
    ).toMatchObject({ shotSize: "wide" });

    // 用户在采纳后又手改了时长，撤销时长必须冲突且分镜不动。
    db.update(storyboards).set({ durationSec: 7 }).where(eq(storyboards.id, "sb_1")).run();
    const conflict = revertStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      fields: ["durationSec"],
    });
    expect(codeOf(conflict)).toBe("suggestion_revert_conflict");
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.durationSec).toBe(
      7,
    );
  });

  it("撤销期间同分镜已有新的待处理建议则冲突、分镜不改", () => {
    const db = makeDb();
    const { suggestionId, breakdownId, shotIds } = createOne(db);
    resolveStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      adopt: ["shotSize"],
      dismiss: ["cameraMovement", "durationSec"],
    });
    // 全部处理完 = resolved；之后又来了一条新的待处理建议。
    createStoryboardSuggestions(db, {
      projectId: "prj_1",
      breakdownId,
      scriptEpisodeId: EPISODE_ID,
      mapping: [{ shotId: shotIds[0] as string, storyboardId: "sb_1" }],
      fields: ["durationSec"],
    });

    const conflict = revertStoryboardSuggestion(db, {
      projectId: "prj_1",
      suggestionId,
      fields: ["shotSize"],
    });
    expect(codeOf(conflict)).toBe("suggestion_revert_conflict");
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.videoDesc,
    ).toMatchObject({ shotSize: "close_up" });
  });

  it("分镜删除级联删除建议；建议命令按项目隔离", () => {
    const db = makeDb();
    const { suggestionId } = createOne(db);
    const foreign = resolveStoryboardSuggestion(db, {
      projectId: "prj_2",
      suggestionId,
      adopt: ["shotSize"],
      dismiss: [],
    });
    expect(codeOf(foreign)).toBe("suggestion_not_found");

    db.delete(storyboards).where(eq(storyboards.id, "sb_1")).run();
    expect(db.select().from(storyboardReferenceSuggestions).all()).toHaveLength(0);
  });
});
