/**
 * 小说「故事记忆」浮层的数据入口，只读一行记忆快照。
 *
 * 边界：本层不写任何表，也不建任务；记忆行由章节写作与大纲 worker 在生成过程中累积和更新。
 * 鉴权与隔离：`requireProject`，项目不可见（不存在、不属于当前用户、已进回收站）统一 404。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { novelMemory } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 读当前项目的小说记忆。
 *
 * 输出 `{ memory }`；本项目还没有记忆行时 `memory` 为 `null`，前端据此显示空态，
 * 不要把它当成空记忆对象。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const memory = db.select().from(novelMemory).where(eq(novelMemory.projectId, projectId)).get();
  return NextResponse.json({ memory: memory ?? null });
}
