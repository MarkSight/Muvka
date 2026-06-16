import { splitChapters } from "@/lib/server/chapterSplit";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters as chaptersTable, novels } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Two entry modes:
 *  - "import"   : paste an existing novel → split into chapters (legacy path).
 *  - "authored" : seed an original novel from an idea + options → enqueue the
 *    story-bible generation; chapters arrive later via the outline worker.
 */
const Body = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("import"),
    title: z.string().min(1),
    author: z.string().default(""),
    text: z.string().min(1),
  }),
  z.object({
    mode: z.literal("authored"),
    title: z.string().min(1),
    idea: z.string().min(1),
    styleId: z.string().default(""),
    setup: z
      .object({
        chapterTargetWords: z.number().int().positive().optional(),
        targetChapters: z.number().int().positive().optional(),
        tone: z.string().optional(),
        extra: z.string().optional(),
      })
      .default({}),
  }),
]);

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();

  if (parsed.data.mode === "authored") {
    const novel = {
      id: newId("nvl"),
      projectId,
      title: parsed.data.title,
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: parsed.data.idea,
      styleId: parsed.data.styleId,
      setup: parsed.data.setup,
      status: "draft",
      createdAt: now(),
    };
    db.insert(novels).values(novel).run();
    const task = taskCenter.create({
      projectId,
      type: "story_bible_generation",
      relatedObject: { kind: "novel", id: novel.id },
      description: `Generate story bible: ${novel.title}`,
    });
    return NextResponse.json({ novel, taskId: task.id });
  }

  const novel = {
    id: newId("nvl"),
    projectId,
    title: parsed.data.title,
    author: parsed.data.author,
    sourcePath: null,
    mode: "import",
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
