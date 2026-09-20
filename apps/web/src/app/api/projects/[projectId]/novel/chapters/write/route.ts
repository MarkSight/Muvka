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
 * Queue chapter writing.
 *  - { all: true }     : write every not-yet-written chapter — enqueue ONLY the
 *    first one with chain:true; the worker enqueues the next on success so each
 *    chapter sees the prior chapter's running memory (sequential continuity).
 *  - { next: true }    : write just the next not-yet-written chapter (one step).
 *  - { chapterIds }    : write/rework those specific chapters (one task each).
 *  - { instruction }   : optional rework guidance applied to the chapter(s).
 */
const Body = z.object({
  chapterIds: z.array(z.string()).optional(),
  all: z.boolean().optional(),
  next: z.boolean().optional(),
  instruction: z.string().trim().max(2000).optional(),
});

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

  // "all" chains sequentially; "next" writes a single step.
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
