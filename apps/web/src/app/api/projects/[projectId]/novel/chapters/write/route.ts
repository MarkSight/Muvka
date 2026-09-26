/**
 * 章节正文写作的入队入口：按「全部顺写」「下一章」「指定若干章」三种方式建写作任务。
 *
 * 数据通道：小说页写作按钮 → 本路由 → `novelTasks.enqueueChapterWritingResult` →
 * `chapter_writing` worker → `narrativeCommands.updateChapter` 写正文。
 * 边界：本路由只选章、入队与置 `writeState`；正文生成、记忆继承与链式推进都在 worker。
 * 不变量：写作前置是故事圣经已成功且 `structured` 非空；序列键 `chapter_writing:<novelId>` 保证同一本书
 * 同时只写一章，因此「全部顺写」只入队第一章并置 `chain`，由 worker 在成功后接着入队下一章，
 * 让每一章都能读到上一章的 running memory（顺序连续性）。
 * 被 `apps/web/src/lib/server/agentHistoryPersistence.test.ts` 与
 *   `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：叙事写入必须留在
 *   `narrativeCommands`，本文件不得直接写叙事表。
 */
import { serverContext } from "@/lib/server/context";
import { updateChapter } from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { assertChapterWritingAllowed } from "@/lib/server/novelOrdering";
import { enqueueChapterWritingResult } from "@/lib/server/novelTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { chapters, storyBible } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 写作请求体，四种组合：
 *  - `{ all: true }`：顺写所有未写的章——只入队第一章且 `chain: true`，worker 成功后再入队下一章；
 *  - `{ next: true }`：只写下一章，单步；
 *  - `{ chapterIds }`：写/重写指定章，每章一个任务；
 *  - `{ instruction }`：可选的重写指导，作用在本次入队的章上（去空白后上限 2000 字符）。
 */
const Body = z.object({
  chapterIds: z.array(z.string()).optional(),
  all: z.boolean().optional(),
  next: z.boolean().optional(),
  instruction: z.string().trim().max(2000).optional(),
});

/**
 * 入队章节写作。
 *
 * 鉴权：`requireProject`，不可见即 404；后面的查询与写入都带 `projectId`。
 * 输入：`Body`（见其字段说明）。
 * 输出：`TaskSubmissionResponse`；没有可写的章时返回空提交（不是错误）。
 * 错误：400 `invalid_input`（schema 不过，或既没给 `all`/`next` 也没给 `chapterIds`）、
 * 409 `story_bible_not_ready`（圣经没成功或结构为空）、409 `chapter_sequence_blocked`（顺序被前置条件挡住）、
 * 400 `assertChapterWritingAllowed` 抛出的其他原因。
 * 副作用：每章一个 `chapter_writing` 任务，仅新建时把该章 `writeState` 置 `queued`；不写正文。
 * 幂等：命中活动任务即复用（判重键：type + model + relatedObject + payload，`chain`/`instruction` 也进 payload）。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { instruction } = parsed.data;

  const { db, taskCenter } = serverContext();
  const bible = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  if (!bible || bible.state !== "succeeded" || Object.keys(bible.structured ?? {}).length === 0) {
    return NextResponse.json({ error: "story_bible_not_ready" }, { status: 409 });
  }

  /**
   * 入队一章并回报结果。
   *
   * 先把 `novelId` 读出来写进任务 payload（worker 靠它定位小说）；仅新建任务时把该章 `writeState`
   * 置 `queued`，复用不改状态。
   */
  const enqueue = (id: string, title: string, index: number, chain: boolean) => {
    const chapter = db
      .select({ novelId: chapters.novelId })
      .from(chapters)
      .where(and(eq(chapters.projectId, projectId), eq(chapters.id, id)))
      .get();
    const result = enqueueChapterWritingResult(db, taskCenter, projectId, {
      id,
      novelId: chapter?.novelId,
      title,
      index,
      chain,
      instruction,
    });
    if (!result.reused) {
      updateChapter(db, { projectId, actor: "user", source: "api", operationId: newId("op") }, id, {
        writeState: "queued",
      });
    }
    return result;
  };

  // 「全部顺写」靠 worker 链式接续，「下一章」只走一步；两者都只挑 idle/failed 的章，
  // 已经写好或正在写的章不重复入队。
  if (parsed.data.all || parsed.data.next) {
    const first = db
      .select()
      .from(chapters)
      .where(
        and(eq(chapters.projectId, projectId), inArray(chapters.writeState, ["idle", "failed"])),
      )
      .orderBy(asc(chapters.index))
      .get();
    if (!first) return NextResponse.json(emptyTaskSubmission());
    const submission = emptyTaskSubmission();
    addTaskSubmission(submission, enqueue(first.id, first.title, first.index, !!parsed.data.all));
    return NextResponse.json(submission);
  }

  const ids = parsed.data.chapterIds ?? [];
  if (ids.length === 0) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  try {
    assertChapterWritingAllowed(db, projectId, ids, instruction);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const status = error === "chapter_sequence_blocked" ? 409 : 400;
    return NextResponse.json({ error }, { status });
  }
  const rows = db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, ids)))
    .all();
  const submission = emptyTaskSubmission();
  for (const row of rows) {
    addTaskSubmission(submission, enqueue(row.id, row.title, row.index, false));
  }
  return NextResponse.json(submission);
}
