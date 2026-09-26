/**
 * 项目内小说的创建与列表入口，区分「导入已有书稿」和「原创一本新书」两条路径。
 *
 * 数据通道：页面/Agent → 本路由 → `narrativeCommands` 落小说与章节行，或 `novelTasks` 入队故事圣经任务
 * → 后续章节由大纲 worker 产出。
 * 边界：本层不写正文、不调 LLM；原创模式只建小说行并排队，章节稍后才出现。
 * 不变量：导入模式的章节拆分是同步完成的，响应回来时章节已经可读；原创模式不是。
 */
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
 * 创建小说请求体，按 `mode` 分叉：
 *  - `import`：粘贴已有书稿，按章节标题切成多章（旧路径，同步完成）。
 *  - `authored`：给一个点子加创作设定，建小说行并入队故事圣经生成，章节稍后由大纲 worker 产出。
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

/**
 * 按 `mode` 新建小说。
 *
 * 鉴权与隔离：`requireProject`；小说行与章节行都写当前 `projectId`，`operationId` 每次新生成。
 * 输入：body 为上方 `Body`（`packages/shared` 的 `NovelSetupSchema` 是 `authored` 模式的设定结构）。
 * 输出：导入模式 `{novel, chapterCount}`；原创模式 `{novel, ...任务提交结构, taskId}`，`taskId` 是
 * 故事圣经生成任务。
 * 错误：404 `not_found`；400 `invalid_input`（body 不合法）或 `createNovel` 的领域错误（id 撞车时
 * `already_exists`，正常路径不会出现）。
 * 副作用：插入小说行；导入模式还在一个事务里整体替换该小说的章节行，原创模式另建一条
 * `story_bible_generation` 任务（判重交 `TaskCenter.createOrReuseActive`）。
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

/**
 * 列出本项目的小说行（导入与原创都在内）；查询没有显式排序，调用方不要依赖顺序。
 *
 * 无参数、无副作用；项目不可见时 404。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db.select().from(novels).where(eq(novels.projectId, projectId)).all();
  return NextResponse.json({ novels: rows });
}
