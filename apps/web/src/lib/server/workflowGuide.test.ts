import {
  assets,
  chapterEvents,
  chapters,
  createDb,
  eq,
  novels,
  projects,
  runMigrations,
  scriptEpisodes,
  settings,
  storyboards,
  tasks,
  users,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  computeWorkflowTodo,
  readWorkflowSession,
  searchWorkflowObjects,
  workflowAnchorTargetExists,
  workflowSessionKey,
  writeWorkflowSession,
} from "./workflowGuide";

const PROJECT_ID = "workflow-project";

/**
 * 铺一个固定形状的项目库，供上层契约用例共用。
 *
 * 21 章、21 集是有意超过 20 条样例/分组上限的：待办计数因此是 20（缺事件）与 19（缺分镜），
 * 搜索结果因此是 20 条加 `truncated`，上限本身也被测到。另有 1 条缺图分镜、1 条失败分镜、
 * 1 条缺候选轨道、1 条失败轨道、1 个资产、1 个任务，覆盖六类待办各至少一条。
 * 时间字段用同一个 `now`，只在需要稳定排序的地方加索引偏移，不引入真实时钟。
 */
function fixture() {
  const db = createDb(":memory:");
  runMigrations(db);
  const now = Date.now();
  db.insert(users)
    .values({ id: "user-1", name: "workflow-user", passwordHash: "hash", createdAt: now })
    .run();
  db.insert(projects)
    .values({
      id: PROJECT_ID,
      userId: "user-1",
      name: "Workflow project",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(novels)
    .values({ id: "novel-1", projectId: PROJECT_ID, title: "Novel", createdAt: now })
    .run();
  db.insert(chapters)
    .values(
      Array.from({ length: 21 }, (_, index) => ({
        id: `chapter-${index}`,
        novelId: "novel-1",
        projectId: PROJECT_ID,
        index,
        title: `Need chapter ${index}`,
        content: "",
      })),
    )
    .run();
  db.insert(chapterEvents)
    .values({
      id: "event-0",
      projectId: PROJECT_ID,
      chapterId: "chapter-0",
      order: 0,
      chapterTitle: "Need chapter 0",
      coreEvent: "A beginning",
    })
    .run();
  db.insert(scriptEpisodes)
    .values(
      Array.from({ length: 21 }, (_, index) => ({
        id: `episode-${index}`,
        projectId: PROJECT_ID,
        episode: index + 1,
        name: `Need episode ${index}`,
        createdAt: now,
        updatedAt: now + index,
      })),
    )
    .run();
  db.insert(storyboards)
    .values([
      {
        id: "storyboard-missing-image",
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-0",
        order: 0,
        visualPrompt: "Need image",
        generationState: "idle",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "storyboard-failed",
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-1",
        order: 1,
        visualPrompt: "Need failed",
        imagePath: "failed.png",
        generationState: "failed",
        createdAt: now,
        updatedAt: now + 1,
      },
    ])
    .run();
  db.insert(videoTracks)
    .values([
      {
        id: "track-missing",
        projectId: PROJECT_ID,
        order: 0,
        prompt: "Need candidate",
        state: "idle",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "track-failed",
        projectId: PROJECT_ID,
        order: 1,
        prompt: "Need failed track",
        state: "failed",
        createdAt: now,
        updatedAt: now + 1,
      },
    ])
    .run();
  db.insert(assets)
    .values({
      id: "asset-need",
      projectId: PROJECT_ID,
      type: "scene",
      name: "Need asset",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  db.insert(tasks)
    .values({
      id: "task-need",
      projectId: PROJECT_ID,
      type: "workflow",
      description: "Need task",
      createdAt: now,
    })
    .run();
  return db;
}

describe("workflow guide server contracts", () => {
  it("uses a safe default for missing or corrupt settings and persists monotonic anchors", () => {
    const db = fixture();
    expect(readWorkflowSession(db, PROJECT_ID)).toEqual({ anchor: null, trackModeByEpisode: {} });
    db.insert(settings)
      .values({ key: workflowSessionKey(PROJECT_ID), value: "not-json" })
      .run();
    expect(readWorkflowSession(db, PROJECT_ID)).toEqual({ anchor: null, trackModeByEpisode: {} });

    const saved = writeWorkflowSession(db, PROJECT_ID, {
      anchor: {
        version: 1,
        stageId: "production",
        objectKind: "storyboard",
        objectId: "storyboard-missing-image",
        scrollTop: 0,
        updatedAt: 20,
      },
      trackModeByEpisode: { "episode-0": "fast" },
    });
    expect(saved.trackModeByEpisode["episode-0"]).toBe("fast");
    const older = writeWorkflowSession(db, PROJECT_ID, {
      anchor: { ...saved.anchor!, updatedAt: 10 },
    });
    expect(older.anchor?.updatedAt).toBe(20);
  });

  it("returns all seven todo categories with real counts and bounded samples", () => {
    const db = fixture();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.kinds).toHaveLength(7);
    expect(result.kinds.find((item) => item.kind === "chapter_events_missing")).toMatchObject({
      count: 20,
    });
    expect(
      result.kinds.find((item) => item.kind === "chapter_events_missing")?.sample,
    ).toHaveLength(20);
    expect(
      result.kinds.find((item) => item.kind === "script_episode_storyboards_missing"),
    ).toMatchObject({ count: 19 });
    expect(result.kinds.find((item) => item.kind === "storyboard_image_missing")).toMatchObject({
      count: 1,
    });
    expect(result.kinds.find((item) => item.kind === "storyboard_generation_failed")).toMatchObject(
      { count: 1 },
    );
    expect(
      result.kinds.find((item) => item.kind === "video_track_candidate_missing"),
    ).toMatchObject({ count: 2 });
    expect(
      result.kinds.find((item) => item.kind === "video_track_generation_failed"),
    ).toMatchObject({ count: 1 });

    const fast = computeWorkflowTodo(db, PROJECT_ID, { "episode-2": "fast" });
    expect(
      fast.kinds.find((item) => item.kind === "script_episode_storyboards_missing"),
    ).toMatchObject({
      count: 19,
      suppressedByTrackMode: true,
      suppressedCount: 1,
    });
  });

  it("labels todo samples with readable names instead of raw ids", () => {
    const db = fixture();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    const byKind = (kind: string) => result.kinds.find((item) => item.kind === kind)!;

    expect(byKind("chapter_events_missing").sample[0]).toMatchObject({
      id: "chapter-1",
      label: "#2 Need chapter 1",
    });
    expect(byKind("script_episode_storyboards_missing").sample[0]).toMatchObject({
      label: "EP3 · Need episode 2",
    });
    expect(byKind("storyboard_image_missing").sample[0]).toMatchObject({
      id: "storyboard-missing-image",
      label: "EP1 · 0-1",
    });
    expect(byKind("video_track_candidate_missing").sample[0]).toMatchObject({
      id: "track-missing",
      label: "#1",
    });
  });

  it("searches existing project columns, groups by kind, and caps each group at twenty", () => {
    const db = fixture();
    // 单字查询不足 2 字符，直接返回空，不扫表。
    expect(searchWorkflowObjects(db, PROJECT_ID, "N")).toEqual([]);
    // 21 章标题都含 Need，分组被截到 20 条并置 `truncated`。
    const groups = searchWorkflowObjects(db, PROJECT_ID, "Need");
    const chaptersGroup = groups.find((group) => group.kind === "chapter");
    expect(chaptersGroup?.items).toHaveLength(20);
    expect(chaptersGroup?.truncated).toBe(true);
    expect(groups.map((group) => group.kind)).toEqual(
      expect.arrayContaining(["script_episode", "storyboard", "video_track", "asset", "task"]),
    );
  });

  it("degrades an anchor when its target is deleted", () => {
    const db = fixture();
    const anchor = {
      version: 1 as const,
      stageId: "production",
      objectKind: "storyboard" as const,
      objectId: "storyboard-missing-image",
      scrollTop: 0,
      updatedAt: 1,
    };
    expect(workflowAnchorTargetExists(db, PROJECT_ID, anchor)).toBe(true);
    db.delete(storyboards).where(eq(storyboards.id, anchor.objectId)).run();
    expect(workflowAnchorTargetExists(db, PROJECT_ID, anchor)).toBe(false);
  });
});

// ── 起步引导阶段：空项目不误报全部完成，六类场景落入正确阶段 ───────────────
// 设计来源：docs/designs/2026-09-21-product-review.md（D-007 修正新项目起步引导）。

describe("D-007 workflow guide stages", () => {
  /** 只有用户、项目和一部 novel 的空项目；调用方按用例需要再插章节、剧本和轨道。 */
  function emptyProjectFixture() {
    const db = createDb(":memory:");
    runMigrations(db);
    const now = Date.now();
    db.insert(users)
      .values({ id: "user-1", name: "workflow-user", passwordHash: "hash", createdAt: now })
      .run();
    db.insert(projects)
      .values({
        id: PROJECT_ID,
        userId: "user-1",
        name: "Workflow project",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    // 只建 novel 行不算有内容——章节、剧本、轨道才算，所以这里不推进阶段。
    db.insert(novels)
      .values({ id: "novel-1", projectId: PROJECT_ID, title: "Novel", createdAt: now })
      .run();
    return { db, now };
  }

  /** 插一章；`withEvent=true` 时补一条章节事件，用来把「缺事件」这类待办消掉。 */
  function insertChapter(
    db: ReturnType<typeof emptyProjectFixture>["db"],
    id: string,
    index: number,
    withEvent = false,
  ) {
    db.insert(chapters)
      .values({
        id,
        novelId: "novel-1",
        projectId: PROJECT_ID,
        index,
        title: `Chapter ${index}`,
        content: "",
      })
      .run();
    if (withEvent) {
      db.insert(chapterEvents)
        .values({
          id: `event-${id}`,
          projectId: PROJECT_ID,
          chapterId: id,
          order: 0,
          chapterTitle: `Chapter ${index}`,
          coreEvent: "An event",
        })
        .run();
    }
  }

  /** 插一集剧本；`withStoryboard=true` 时补一条已成功出图的分镜，表示该集不缺分镜。 */
  function insertEpisode(
    db: ReturnType<typeof emptyProjectFixture>["db"],
    now: number,
    id: string,
    episode: number,
    withStoryboard = false,
  ) {
    db.insert(scriptEpisodes)
      .values({
        id,
        projectId: PROJECT_ID,
        episode,
        name: `Episode ${episode}`,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    if (withStoryboard) {
      db.insert(storyboards)
        .values({
          id: `sb-${id}`,
          projectId: PROJECT_ID,
          scriptEpisodeId: id,
          episode,
          sceneNo: 0,
          order: 0,
          visualPrompt: "Ready",
          imagePath: "ready.png",
          generationState: "succeeded",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }

  /** 插一条视频轨；`withCandidate=true` 表示已有选中候选，用来区分「缺候选」与「已就绪」。 */
  function insertTrack(
    db: ReturnType<typeof emptyProjectFixture>["db"],
    now: number,
    id: string,
    withCandidate = false,
  ) {
    db.insert(videoTracks)
      .values({
        id,
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-1",
        order: 0,
        prompt: "Track",
        state: withCandidate ? "succeeded" : "idle",
        selectedCandidateId: withCandidate ? `candidate-${id}` : null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  it("空项目：stage=not_started（不再误报 All caught up），无待办计数", () => {
    const { db } = emptyProjectFixture();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.stage).toBe("not_started");
    expect(result.kinds.every((item) => item.count === 0)).toBe(true);
  });

  it("只有章节：stage=in_progress，缺事件待办可到达可操作表单", () => {
    const { db, now } = emptyProjectFixture();
    insertChapter(db, "chapter-1", 0);
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.stage).toBe("in_progress");
    const missing = result.kinds.find((item) => item.kind === "chapter_events_missing")!;
    expect(missing.count).toBe(1);
    // 入口一次到达：sample.route 指向 novel 舞台并携带对象定位参数。
    expect(missing.sample[0]?.route).toContain("/novel?");
    expect(missing.sample[0]?.route).toContain("objectId=chapter-1");
  });

  it("只有剧本：stage=in_progress，缺分镜待办可见", () => {
    const { db, now } = emptyProjectFixture();
    insertEpisode(db, now, "episode-1", 1);
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.stage).toBe("in_progress");
    expect(
      result.kinds.find((item) => item.kind === "script_episode_storyboards_missing")?.count,
    ).toBe(1);
  });

  it("fast track：分镜被抑制且无其他待办 → stage=no_pending（而非完成）", () => {
    const { db, now } = emptyProjectFixture();
    insertChapter(db, "chapter-1", 0, true);
    insertEpisode(db, now, "episode-1", 1, true);
    insertEpisode(db, now, "episode-2", 2, false);
    insertTrack(db, now, "track-1", true);
    const result = computeWorkflowTodo(db, PROJECT_ID, { "episode-2": "fast" });
    const storyboardsTodo = result.kinds.find(
      (item) => item.kind === "script_episode_storyboards_missing",
    )!;
    expect(storyboardsTodo.suppressedByTrackMode).toBe(true);
    expect(storyboardsTodo.suppressedCount).toBe(1);
    expect(result.stage).toBe("no_pending");
  });

  it("真正完成：内容齐备且零待办零抑制 → stage=completed", () => {
    const { db, now } = emptyProjectFixture();
    insertChapter(db, "chapter-1", 0, true);
    insertEpisode(db, now, "episode-1", 1, true);
    insertTrack(db, now, "track-1", true);
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.stage).toBe("completed");
    expect(result.kinds.every((item) => item.count === 0 && item.suppressedCount === 0)).toBe(true);
  });

  it("请求失败：失败分镜/轨道计入待办，stage=in_progress", () => {
    const { db, now } = emptyProjectFixture();
    insertChapter(db, "chapter-1", 0, true);
    insertEpisode(db, now, "episode-1", 1, true);
    insertTrack(db, now, "track-1", true);
    db.insert(storyboards)
      .values({
        id: "sb-failed",
        projectId: PROJECT_ID,
        scriptEpisodeId: "episode-1",
        episode: 1,
        sceneNo: 1,
        order: 0,
        visualPrompt: "Failed",
        imagePath: "failed.png",
        generationState: "failed",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.update(videoTracks).set({ state: "failed" }).where(eq(videoTracks.id, "track-1")).run();
    const result = computeWorkflowTodo(db, PROJECT_ID);
    expect(result.stage).toBe("in_progress");
    expect(result.kinds.find((item) => item.kind === "storyboard_generation_failed")?.count).toBe(
      1,
    );
    expect(result.kinds.find((item) => item.kind === "video_track_generation_failed")?.count).toBe(
      1,
    );
  });

  it("旧项目（全部齐备）不新增重复待办：两次计算结果一致", () => {
    const { db, now } = emptyProjectFixture();
    insertChapter(db, "chapter-1", 0, true);
    insertEpisode(db, now, "episode-1", 1, true);
    insertTrack(db, now, "track-1", true);
    expect(computeWorkflowTodo(db, PROJECT_ID)).toEqual(computeWorkflowTodo(db, PROJECT_ID));
  });
});
