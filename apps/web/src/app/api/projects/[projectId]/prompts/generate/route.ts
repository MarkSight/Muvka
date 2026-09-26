/**
 * 对象提示词的正式生成入口，所有目标类型（资产、衍生资产、分镜、视频轨、图像流）都走这里。
 *
 * 边界：本层不解析目标、不拼提示词模板、不调 LLM——{@link respondToPromptGeneration} 的薄适配层；
 * 模板与依赖闭包只在 `lib/server/promptGeneration.ts` 归口，本处不得持有模板。
 * 被 `apps/web/src/lib/server/promptEntryPolicy.test.ts` 按源码文本扫描：不得出现独立的 LLM 客户端
 * 构造与写提示词的调用形态。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { GenerateObjectPromptInputSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 入队一个对象提示词的生成任务。
 *
 * 鉴权与隔离：`requireProject`；目标对象是否属于本项目由生成服务按 `projectId` 复查，别家对象按
 * `prompt_target_not_found` 返回。
 * 输入：body 为 `packages/shared` 的 `GenerateObjectPromptInputSchema`。
 * 输出与错误：成功是标准任务提交结构加 `taskId` / `state` / `reused`；错误映射见
 * {@link respondToPromptGeneration}——404 `prompt_target_not_found`，409 `prompt_changed` /
 * `prompt_regenerate_confirmation_required`，其余 400；本层另加 404 `not_found`（项目不可见）与
 * 400 `invalid_input`（body 不合法）。
 * 副作用：新建或复用一条提示词生成任务；`reviewMode: true` 只流式返回候选文本，不落库。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = GenerateObjectPromptInputSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db, taskCenter } = serverContext();
  return respondToPromptGeneration(db, taskCenter, projectId, parsed.data);
}
