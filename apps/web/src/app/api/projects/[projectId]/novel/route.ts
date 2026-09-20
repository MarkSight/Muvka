import { splitChapters } from "@/lib/server/chapterSplit";
import { serverContext } from "@/lib/server/context";
import { createNovel, replaceChapters } from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { enqueueStoryBibleGenerationResult } from "@/lib/server/novelTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { novels } from "@markartland/db";
import { NovelSetupSchema, newId } from "@markartland/shared";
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
    setup: NovelSetupSchema,
  }),
]);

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

  if (parsed.data.mode === "authored") {
    const created = createNovel(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      {
        id: newId("nvl"),
        title: parsed.data.title,
        author: "",
        sourcePath: null,
        mode: "authored",
        idea: parsed.data.idea,
        styleId: parsed.data.styleId,
        setup: parsed.data.setup,
        status: "draft",
      },
    );
    if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
    const novel = created.value;
    const result = enqueueStoryBibleGenerationResult(db, taskCenter, projectId, novel);
    const submission = emptyTaskSubmission();
    addTaskSubmission(submission, result);
    return NextResponse.json({ novel, ...submission, taskId: result.task.id });
  }

  const created = createNovel(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      id: newId("nvl"),
      title: parsed.data.title,
      author: parsed.data.author,
      sourcePath: null,
      mode: "import",
    },
  );
  if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
  const novel = created.value;

  const split = splitChapters(parsed.data.text);
  replaceChapters(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    novel.id,
    split.map((chapter, index) => ({
      id: newId("chp"),
      novelId: novel.id,
      index,
      title: chapter.title,
      content: chapter.content,
      wordCount: chapter.content.length,
    })),
  );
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
