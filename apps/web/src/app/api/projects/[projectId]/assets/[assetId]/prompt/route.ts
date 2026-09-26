/**
 * 单资产提示词入口：为一个资产排队生成或重生成提示词。
 *
 * 数据通道：资产详情页 → 本路由 → `respondToPromptGeneration` → `prompt_generation` 任务。
 * 隔离：`requireProject`；资产按 `projectId + assetId` 读，跨项目按不存在处理。
 * 边界：提示词模板、依赖闭包与指纹都归 `promptGeneration`，本文件不持模板、不调 LLM、不直接写库。
 * 被 `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：不得出现录制型 LLM 客户端的
 * 构造函数名、表更新的调用形态，以及内置的模板片段——本文件的注释里也不能写这些字面量。
 */

import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { assets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 为单个资产生成或重生成提示词。
 *
 * 鉴权与隔离：`requireProject`；资产必须属于当前项目，否则 404 `not_found`。
 * 输入：不读 body——模式由资产当前 `prompt` 是否为空决定（空走 `generate`，非空走 `regenerate`）。
 * 成功：标准的任务提交结构，带 `taskId`/`state`/`reused` 与任务计数。
 * 错误：项目或资产不存在 404；已有提示词需要确认时 409 `prompt_regenerate_confirmation_required`；
 * 对象被并发改过 409 `prompt_changed`；其余（含意外异常）400 `prompt_generation_failed`。
 * 副作用：入队一个 `prompt_generation` 任务；判重与错误抛出都在 owner 里。
 * 这是 {@link respondToPromptGeneration} 的薄适配层。
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return respondToPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "asset", id: assetId },
    mode: asset.prompt.trim() ? "regenerate" : "generate",
  });
}
