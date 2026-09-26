/**
 * 单衍生资产提示词入口：为一行衍生资产排队生成或重生成提示词。
 *
 * 数据通道：资产详情页的变体行 → 本路由 → `respondToPromptGeneration` → `prompt_generation` 任务。
 * 隔离：`requireProject`；衍生资产按 `projectId + derivedId` 读，跨项目按不存在处理。
 * 边界：模板与依赖闭包归 `promptGeneration`，本文件不持模板、不调 LLM、不直接写库。
 * 被 `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：不得出现录制型 LLM 客户端的
 * 构造函数名、表更新的调用形态，以及内置的模板片段——本文件的注释里也不能写这些字面量。
 */

import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { derivedAssets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 为单行衍生资产生成或重生成提示词。
 *
 * 鉴权与隔离：`requireProject`；衍生资产必须属于当前项目，否则 404 `not_found`。
 * 输入：不读 body——模式由该行当前 `prompt` 是否为空决定（空走 `generate`，非空走 `regenerate`）。
 * 成功：标准的任务提交结构，带 `taskId`/`state`/`reused` 与任务计数。
 * 错误：项目或衍生资产不存在 404；已有提示词需要确认时 409
 * `prompt_regenerate_confirmation_required`；对象被并发改过 409 `prompt_changed`；其余 400
 * `prompt_generation_failed`。
 * 副作用：入队一个 `prompt_generation` 任务，目标类型是 `derived_asset`。
 * 这是 {@link respondToPromptGeneration} 的薄适配层。
 */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; derivedId: string }> },
) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const derived = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, derivedId)))
    .get();
  if (!derived) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return respondToPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "derived_asset", id: derivedId },
    mode: derived.prompt.trim() ? "regenerate" : "generate",
  });
}
