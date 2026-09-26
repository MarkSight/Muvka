/**
 * 分镜图片提示词的旧单对象入口，保留给既有客户端。
 *
 * 边界：{@link respondToPromptGeneration} 的薄适配层——本层只做项目归属与分镜存在性检查，
 * 提示词模板、依赖闭包与 LLM 调用都在 `lib/server/promptGeneration.ts` 归口。
 * 被 `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：不得出现独立的 LLM 客户端
 * 构造与直接改写分镜提示词的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { storyboards } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 给一行的图片提示词排队生成任务。
 *
 * 鉴权与隔离：`requireProject`，分镜再按 `projectId` + `id` 查一次，别家项目的分镜 404。
 * 输入：没有 body。模式按当前提示词现选——已有非空 `visualPrompt` 用 `regenerate`，否则 `generate`；
 * 两种模式都不会带上期望指纹，因此 `prompt_changed` 与 `prompt_regenerate_confirmation_required`
 * 这两个 409 从这个入口发不出来，补确认要走标准入口 `prompts/generate`。
 * 输出与错误：成功是标准任务提交结构加 `taskId` / `state` / `reused`；错误映射同
 * {@link respondToPromptGeneration}（404 `prompt_target_not_found`、其余解析失败 400），
 * 本层另加 404 `not_found`。
 * 副作用：新建或复用一条提示词生成任务。
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; storyboardId: string }> },
) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const storyboard = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!storyboard) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return respondToPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "storyboard", id: storyboardId },
    mode: storyboard.visualPrompt.trim() ? "regenerate" : "generate",
  });
}
