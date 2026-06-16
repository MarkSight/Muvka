import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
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

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { instruction } = parsed.data;

  const { db, taskCenter } = serverContext();

  const enqueue = (id: string, title: string, index: number, chain: boolean) => {
    db.update(chapters)
      .set({ writeState: "queued", writeError: null })
      .where(eq(chapters.id, id))
      .run();
    return taskCenter.create({
      projectId,
      type: "chapter_writing",
      relatedObject: { kind: "chapter", id },
      description: `Write chapter ${index + 1}: ${title}`,
      payload: { chain, ...(instruction ? { instruction } : {}) },
    }).id;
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
    if (!first) return NextResponse.json({ taskIds: [] });
    return NextResponse.json({
      taskIds: [enqueue(first.id, first.title, first.index, !!parsed.data.all)],
    });
  }

  const ids = parsed.data.chapterIds ?? [];
  if (ids.length === 0) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const rows = db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, ids)))
    .all();
  const taskIds = rows.map((r) => enqueue(r.id, r.title, r.index, false));
  return NextResponse.json({ taskIds });
}
