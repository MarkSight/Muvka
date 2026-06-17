import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { enqueueStoryBibleGenerationResult } from "@/lib/server/novelTasks";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { novels, storyBible } from "@markartland/db";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/** Read the project's story bible (the "Settings" sheet). */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const bible = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  return NextResponse.json({ bible: bible ?? null });
}

/** Re-run story-bible generation for the project's authored novel. */
export async function POST(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const novel = db.select().from(novels).where(eq(novels.projectId, projectId)).get();
  if (!novel) return NextResponse.json({ error: "no_novel" }, { status: 404 });

  const result = enqueueStoryBibleGenerationResult(db, taskCenter, projectId, novel);
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}

const Body = z.object({
  structured: z.record(z.unknown()).optional(),
  content: z.string().optional(),
});

/** Manually edit the bible between generations (user is the final authority). */
export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const existing = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  if (!existing) return NextResponse.json({ error: "no_bible" }, { status: 404 });

  db.update(storyBible)
    .set({
      ...(parsed.data.structured ? { structured: parsed.data.structured } : {}),
      ...(parsed.data.content !== undefined ? { content: parsed.data.content } : {}),
      version: existing.version + 1,
      updatedAt: now(),
    })
    .where(eq(storyBible.id, existing.id))
    .run();
  const bible = db.select().from(storyBible).where(eq(storyBible.id, existing.id)).get();
  return NextResponse.json({ bible });
}
