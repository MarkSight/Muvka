import { splitChapters } from "@/lib/server/chapterSplit";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters as chaptersTable, novels } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  title: z.string().min(1),
  author: z.string().default(""),
  text: z.string().min(1),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const novel = {
    id: newId("nvl"),
    projectId,
    title: parsed.data.title,
    author: parsed.data.author,
    sourcePath: null,
    createdAt: now(),
  };
  db.insert(novels).values(novel).run();

  const split = splitChapters(parsed.data.text);
  for (const [index, chapter] of split.entries()) {
    db.insert(chaptersTable)
      .values({
        id: newId("chp"),
        novelId: novel.id,
        projectId,
        index,
        title: chapter.title,
        content: chapter.content,
        wordCount: chapter.content.length,
      })
      .run();
  }
  return NextResponse.json({ novel, chapterCount: split.length });
}

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db.select().from(novels).where(eq(novels.projectId, projectId)).all();
  return NextResponse.json({ novels: rows });
}
