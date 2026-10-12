/**
 * 安装内置音效：给本项目排一个「内置配方渲染入库」任务。
 *
 * 数据通道：素材库页「安装内置音效」→ 本路由 → `TaskCenter.createOrReuseActive` → `sound_recipe_render` worker
 * （ffmpeg 渲染 → 规范化 → 判定 → 登记条目，见 `soundLibrary/recipeInstaller`）；本层不写库、不渲染。
 * 输入：可选 JSON `{ recipeIds?: string[] }`；缺省（或空数组）= 安装全部内置配方，已安装的配方由 worker 跳过。
 * 输出：标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）。
 * 错误：404 `not_found`；400 `invalid_input`（含未知配方 id，带 `fields`）。
 * 幂等：同项目已有未结束的渲染任务时复用（`createOrReuseActive` 去重），不会并行渲染两遍。
 * 被 `taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须仍过入口门禁 `assertTaskEntrypoint`
 * 与去重闸门 `createOrReuseActive`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { BUILTIN_SOUND_RECIPES } from "@/lib/server/soundLibrary/builtinRecipes";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { NextResponse } from "next/server";
import { z } from "zod";

const KNOWN_RECIPE_IDS = new Set(BUILTIN_SOUND_RECIPES.map((recipe) => recipe.id));

const Body = z.object({
  recipeIds: z
    .array(z.string().refine((id) => KNOWN_RECIPE_IDS.has(id), "unknown recipe id"))
    .default([]),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse((await readJsonBodyOrNull(req)) ?? {});
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { taskCenter } = serverContext();
  assertTaskEntrypoint("sound_recipe_render", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "sound_recipe_render",
    relatedObject: { kind: "sound_library", id: projectId },
    payload: { recipeIds: parsed.data.recipeIds },
    description: "Install built-in sounds",
  });
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json(submission);
}
