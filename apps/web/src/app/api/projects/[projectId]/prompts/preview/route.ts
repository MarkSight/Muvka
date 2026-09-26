/**
 * 提示词生成前的只读预览入口：给出这次生成会消费的确定性事实，不建任务、不写库。
 *
 * 边界：只算不存，预览结果与真正生成时的输入不必逐字一致（期间对象可能被改），因此调用方要用
 * `currentPromptFingerprint` 判断是否已过期。
 * 鉴权与隔离：`requireProject`；目标对象的存在性与项目归属由生成服务按 `projectId` 复查。
 * 用 GET 而非 POST 是刻意的：它没有任何副作用，调用方可以在决定真正花钱生成之前自由轮询。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { PromptGenerationError, previewObjectPromptBasis } from "@/lib/server/promptGeneration";
import { PromptTargetKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * 预览一次提示词生成的依赖与当前提示词指纹。
 *
 * 输入：query `kind`（`packages/shared` 的 `PromptTargetKind`）与 `id` 必填；`authoringModel` 与
 * `translateTo`（只认 `en`/`zh`，其他值按未传处理）可选。
 * 输出：`{manifest, referenceMap, currentPromptFingerprint}`；`manifest` 是依赖闭包快照，
 * 指纹用于提交时的并发保护。
 * 错误：404 `not_found`（项目不可见）、404 `prompt_target_not_found`（目标对象不存在或不属于本项目）、
 * 400 `invalid_input`（`kind` 不在枚举内或缺 `id`），其余生成错误按 400 返回，错误码取
 * `PromptGenerationError.code`，非预期异常记 `prompt_generation_failed`。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const params = new URL(req.url).searchParams;
  const kind = PromptTargetKind.safeParse(params.get("kind"));
  const id = params.get("id");
  if (!kind.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: kind.error.flatten() },
      { status: 400 },
    );
  }
  if (!id) {
    return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  const authoringModel = params.get("authoringModel");
  const translateToRaw = params.get("translateTo");
  const translateTo = translateToRaw === "en" || translateToRaw === "zh" ? translateToRaw : null;

  const { db } = serverContext();
  try {
    const preview = previewObjectPromptBasis(
      db,
      projectId,
      { kind: kind.data, id },
      authoringModel,
      translateTo,
    );
    return NextResponse.json(preview);
  } catch (error) {
    const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
    const message = error instanceof Error ? error.message : String(error);
    const status = code === "prompt_target_not_found" ? 404 : 400;
    return NextResponse.json({ error: code, message }, { status });
  }
}
