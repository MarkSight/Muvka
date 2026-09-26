/**
 * 启动时的长文本状态修复：把没有活动任务支撑、却卡在 `queued` / `generating` 的章节写作与
 * 事件抽取状态标成失败，避免 UI 永远转圈。
 *
 * 触发：`context.ts` 的启动修复阶段调用一次。
 * 判据：章节的 `writeState` / `eventState` 属于活动生成态，而任务表里没有对应类型、对应
 * `chapter` 目标的 pending/running 任务——假定是进程在上次运行中途退出留下的。
 * 幂等：只会把同一批行再标一次失败；已有 `writeError` / `eventError` 保留原文，缺的填兜底文案。
 * 范围：只处理章节这两列；不入队新任务，也不改任务行。状态写入统一经 `narrativeCommands`。
 */
import { type MarkArtLandDb, chapters, tasks } from "@markartland/db";
import { newId } from "@markartland/shared";
import { ACTIVE_GENERATION_STATES } from "@markartland/shared/enums";
import { and, inArray } from "drizzle-orm";
import { updateChapter } from "./dataObjects/narrativeCommands";

/** 任务中心认为「还没结束」的两个状态；与对象侧的活动生成态是两套独立枚举，不要混用。 */
const ACTIVE_TASK_STATES = ["pending", "running"];

/** 原错误为空时写入的兜底文案（面向用户，保持英文与既有数据一致）。 */
const INTERRUPTED_WRITE_ERROR = "Chapter writing was interrupted before completion.";
const INTERRUPTED_EVENT_ERROR = "Chapter event extraction was interrupted before completion.";

/**
 * 修复两类 stale 状态，返回各自修了几行。
 * 先一次性读出全部活动任务，再按章节逐个比对；不是每行查一次库。
 */
export function repairStaleTextGenerationStates(db: MarkArtLandDb): {
  writeStates: number;
  eventStates: number;
} {
  const activeTasks = db
    .select({
      type: tasks.type,
      relatedObject: tasks.relatedObject,
    })
    .from(tasks)
    .where(inArray(tasks.state, ACTIVE_TASK_STATES))
    .all();

  const activeChapterWrites = new Set(
    activeTasks
      .filter(
        (task) =>
          task.type === "chapter_writing" &&
          task.relatedObject?.kind === "chapter" &&
          task.relatedObject.id,
      )
      .map((task) => task.relatedObject?.id as string),
  );
  const activeChapterEvents = new Set(
    activeTasks
      .filter(
        (task) =>
          task.type === "chapter_event_extraction" &&
          task.relatedObject?.kind === "chapter" &&
          task.relatedObject.id,
      )
      .map((task) => task.relatedObject?.id as string),
  );

  let writeStates = 0;
  let eventStates = 0;
  const rows = db
    .select({
      id: chapters.id,
      projectId: chapters.projectId,
      writeState: chapters.writeState,
      writeError: chapters.writeError,
      eventState: chapters.eventState,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(and(inArray(chapters.writeState, [...ACTIVE_GENERATION_STATES])))
    .all();

  for (const row of rows) {
    if (!activeChapterWrites.has(row.id)) {
      updateChapter(
        db,
        { projectId: row.projectId, actor: "system", source: "recovery", operationId: newId("op") },
        row.id,
        {
          writeState: "failed",
          writeError: row.writeError?.trim() || INTERRUPTED_WRITE_ERROR,
        },
      );
      writeStates += 1;
    }
  }

  const eventRows = db
    .select({
      id: chapters.id,
      projectId: chapters.projectId,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(inArray(chapters.eventState, [...ACTIVE_GENERATION_STATES]))
    .all();

  for (const row of eventRows) {
    if (!activeChapterEvents.has(row.id)) {
      updateChapter(
        db,
        { projectId: row.projectId, actor: "system", source: "recovery", operationId: newId("op") },
        row.id,
        {
          eventState: "failed",
          eventError: row.eventError?.trim() || INTERRUPTED_EVENT_ERROR,
        },
      );
      eventStates += 1;
    }
  }

  return { writeStates, eventStates };
}
