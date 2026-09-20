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
    /** false/absent → fresh outline (pre-writing); true → append more chapters. */
    append: z.boolean().optional(),
    /** how many chapters to (re)generate; defaults to the novel's target. */
    count: z.number().int().positive().max(200).optional(),
  })
  .default({});

/**
 * Queue chapter-outline generation for the project's novel. Works for any
 * novel (authored or imported); appending requires a story bible. The body
 * decides fresh-vs-extend.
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
