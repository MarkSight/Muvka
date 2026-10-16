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
import type { DomainErrorCode } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import {
  createNovel,
  replaceChapters,
  saveAuthoredNovelSetup,
} from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { enqueueStoryBibleGenerationResult } from "@/lib/server/novelTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { novels } from "@markartland/db";
import { NOVEL_PROJECT_PREFILL_VERSION, NovelSetupSchema, newId } from "@markartland/shared";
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
    text: z.string().refine((text) => text.trim().length > 0),
  }),
  z.object({
    mode: z.literal("authored"),
    title: z.string().min(1),
    idea: z.string().min(1),
    styleId: z.string().default(""),
    setup: NovelSetupSchema,
  }),
]);
/** 领域拒绝须抛出事务才能回滚已建小说；路由只将此异常翻回稳定错误码。 */
class NovelImportAbort extends Error {
  constructor(readonly code: DomainErrorCode) {
    super(code);
    this.name = "NovelImportAbort";
  }
}

/**
 * 按 `mode` 新建小说。
 *
 * 鉴权与隔离：`requireProject`；小说行与章节行都写当前 `projectId`，`operationId` 每次新生成。
 * 输入：body 为上方 `Body`（`packages/shared` 的 `NovelSetupSchema` 是 `authored` 模式的设定结构）。
 * 输出：导入模式 `{novel, chapterCount}`；原创模式 `{novel, ...任务提交结构, taskId}`，`taskId` 是
 * 故事圣经生成任务。
 * 错误：404 `not_found`；400 `invalid_input`（含空白正文）；导入领域错误按 `domainErrorStatus` 映射，
 * 失败会回滚小说和章节，未知持久化异常继续抛出。
 * 副作用：导入模式在同一事务创建小说与章节；原创模式插入小说行并另建一条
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
        setup: {
          ...parsed.data.setup,
          projectPrefillVersion: NOVEL_PROJECT_PREFILL_VERSION,
        },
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

  const input = parsed.data;
  const split = splitChapters(input.text);
  try {
    const novel = db.transaction((tx) => {
      const created = createNovel(
        tx,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        {
          id: newId("nvl"),
          title: input.title,
          author: input.author,
          sourcePath: null,
          mode: "import",
        },
      );
      if (!created.ok) throw new NovelImportAbort(created.code);
      const novel = created.value;
      const replaced = replaceChapters(
        tx,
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
      if (!replaced.ok) throw new NovelImportAbort(replaced.code);
      return novel;
    });
    return NextResponse.json({ novel, chapterCount: split.length });
  } catch (error) {
    if (error instanceof NovelImportAbort) {
      return NextResponse.json({ error: error.code }, { status: domainErrorStatus(error.code) });
    }
    throw error;
  }
}

/** 保存原创小说设定；只写入项目数据，不创建故事圣经生成任务。 */
const SaveAuthoredSetupBody = z.object({
  mode: z.literal("authored"),
  title: z.string(),
  idea: z.string(),
  setup: NovelSetupSchema,
});

/**
 * 创建或更新项目的原创设定草稿，不触发模型。
 *
 * 鉴权与隔离：`requireProject`；`saveAuthoredNovelSetup` 在同一事务内按 projectId 更新或新建。
 * 输入：原创 mode、可为空的 title/idea（供显式清空后保存）、可选正整数或 null 的字数/章节数及 tone。
 * 输出：`{ novel }`；重复提交更新同一行，不新建重复小说。
 * 错误：404 `not_found`；409 `novel_mode_conflict`（项目当前小说为导入模式）；400 `invalid_input`。
 * 副作用：持久化 `novels` 行并失效领域变更；不入队、不调用大模型。
 */
export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = SaveAuthoredSetupBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const result = saveAuthoredNovelSetup(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      title: parsed.data.title,
      idea: parsed.data.idea,
      setup: parsed.data.setup,
    },
  );
  if (!result.ok) {
    if (result.code === "invalid_relation")
      return NextResponse.json({ error: "novel_mode_conflict" }, { status: 409 });
    if (result.code === "not_found")
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ error: result.code }, { status: 400 });
  }
  return NextResponse.json({ novel: result.value });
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
