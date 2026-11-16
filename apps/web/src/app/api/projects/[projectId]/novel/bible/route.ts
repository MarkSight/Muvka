/**
 * 故事圣经（设定集）的读、重跑与手改，每个项目一行。
 *
 * 数据通道：小说页设定面板 → 本路由 → `narrativeCommands.upsertStoryBible`（手改）与
 * `novelTasks.enqueueStoryBibleGenerationResult`（重跑）→ `storyBible`；生成本身在
 * `story_bible_generation` worker。
 * 边界：本路由不生成内容、不校验圣经字段的业务含义；只入队、保存与回报任务。
 * 不变量：故事圣经是章节写作的前置——`state` 不是 `succeeded` 或 `structured` 为空时不允许写作。
 * 手改只改当前的 structured/content；下一次生成成功后 worker 会用新内容覆盖它们，别把「用户是最终权威」
 * 当成跨生成的保证。
 * 被 `apps/web/src/lib/server/agentHistoryPersistence.test.ts` 与
 *   `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：叙事写入必须留在
 *   `narrativeCommands`，本文件不得直接写叙事表。
 */
import { serverContext } from "@/lib/server/context";
import { upsertStoryBible } from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { enqueueStoryBibleGenerationResult } from "@/lib/server/novelTasks";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { novels, storyBible } from "@muvka/db";
import { newId } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * 读本项目的故事圣经。
 *
 * 鉴权：`requireProject`，不可见即 404；查询只带 `projectId`（每项目一行）。
 * 输出：`{ bible }`；从未生成过也没有手改过时是 `null`，与「生成失败的行」区分开。
 * 副作用：无；只读。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const bible = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  return NextResponse.json({ bible: bible ?? null });
}

/**
 * 重跑故事圣经生成。
 *
 * 鉴权：`requireProject`；小说按 `projectId` 查（每项目一部小说）。
 * 输入：无请求体。
 * 输出：`TaskSubmissionResponse` 加 `taskId`。
 * 错误：404 `not_found`（项目不可见）、404 `no_novel`（项目里还没有小说）。
 * 副作用：入队一个 `story_bible_generation` 任务；仅新建时把圣经行置 `queued` 并递增版本，复用不重写
 * 状态（避免推高正在跑的任务的版本号）。worker 成功后会用新内容覆盖 structured/content。
 * 幂等：命中活动任务即复用。
 */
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

/** 手改请求体：`structured` 与 `content` 都可选，只改给出来的那些字段。 */
const Body = z.object({
  structured: z.record(z.string(), z.unknown()).optional(),
  content: z.string().optional(),
});

/**
 * 手改故事圣经（在下一次生成之前，用户可以任意改这几项）。
 *
 * 鉴权：`requireProject`；圣经行按 `projectId` 查，不存在返回 404 `no_bible`。
 * 输入：`Body`；`novelId` 用库里已有的值，不接受调用方指定。
 * 输出：`{ bible }`，保存后的行。
 * 错误：400 `invalid_input`、404 `no_bible`；命令层的其他失败 code 也一律回 400（本路由没有按
 * `domainErrorStatus` 细分）。
 * 副作用：写圣经行（`version` 由命令层做 compare-and-set）；不写版本快照。
 */
export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const existing = db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
  if (!existing) return NextResponse.json({ error: "no_bible" }, { status: 404 });

  const result = upsertStoryBible(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    { novelId: existing.novelId, ...parsed.data },
  );
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: 400 });
  return NextResponse.json({ bible: result.value });
}
