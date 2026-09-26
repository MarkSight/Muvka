/**
 * 章节大纲生成入口：给本项目的小说排一次大纲生成任务（首次生成或续写追加）。
 *
 * 边界：本层只校验输入与前置条件，入队委托 `lib/server/novelTasks.ts`；大纲内容、章节行写入都在 worker 里。
 * 鉴权与隔离：`requireProject`，小说与故事圣经都按 `projectId` 取，别家项目的 id 一律 404。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { enqueueChapterOutlineGenerationResult } from "@/lib/server/novelTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { novels, storyBible } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z
  .object({
    /** 缺省或 false 为首次生成（写前状态）；true 表示在已有大纲后追加章节。 */
    append: z.boolean().optional(),
    /** 本次要生成的章节数；缺省时 worker 回退到项目设置的章节数、再回退到 12。 */
    count: z.number().int().positive().max(200).optional(),
  })
  .default({});

/**
 * 入队章节大纲生成任务。
 *
 * 鉴权与隔离：`requireProject`；项目和它的小说、故事圣经都按同一个 `projectId` 取。
 * 输入：body 为上方 `Body`（可整块省略）；`append`/`count` 同时进任务 payload，因此首次生成与
 * 追加生成各自可以有一个活动任务。
 * 输出：标准任务提交结构加 `taskId`。
 * 错误：404 `not_found`（项目不可见）、404 `no_novel`（项目还没有小说行）、409
 * `story_bible_not_ready`（故事圣经缺失、未成功或结构为空——首次生成也同样要求）、400 `invalid_input`。
 * 副作用：新建或复用一条 `chapter_outline_generation` 任务行；不直接写章节。
 * 幂等：去重键由 `TaskCenter.createOrReuseActive` 判定（type、model、关联小说与 payload 全等），
 * 命中的已有任务原样返回；该任务 `maxRetries: 0`，失败后只走手动重试。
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

  const { db, taskCenter } = serverContext();
  const novel = db.select().from(novels).where(eq(novels.projectId, projectId)).get();
  if (!novel) return NextResponse.json({ error: "no_novel" }, { status: 404 });
  const bible = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  if (!bible || bible.state !== "succeeded" || Object.keys(bible.structured ?? {}).length === 0) {
    return NextResponse.json({ error: "story_bible_not_ready" }, { status: 409 });
  }

  const result = enqueueChapterOutlineGenerationResult(db, taskCenter, projectId, {
    id: novel.id,
    title: novel.title,
    append: parsed.data.append ?? false,
    count: parsed.data.count,
  });
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}
