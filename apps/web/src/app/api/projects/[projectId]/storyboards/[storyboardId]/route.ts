/**
 * 单行分镜的原地编辑入口，分镜表格里改一行就发一次请求。
 *
 * 边界：写入委托 `lib/server/storyboardWrite.ts` 的 `applyStoryboardEdit`——本层只做归属检查与旧字段名
 * 归一，不校验各字段取值域。
 * 鉴权与隔离：`requireProject`；`applyStoryboardEdit` 按 `projectId` + `storyboardId` 复查，跨项目按
 * 「分镜不存在」处理。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { applyStoryboardEdit } from "@/lib/server/storyboardWrite";
import { NextResponse } from "next/server";
import { PatchBody } from "./contract";

type Params = { params: Promise<{ projectId: string; storyboardId: string }> };

/**
 * 原地改一行分镜。
 *
 * 输入：body 为 {@link PatchBody}，字段全可选；未提到的字段保持原值，`videoDesc` 子字段按合并语义写入。
 * 输出：`{storyboard}`，更新后的整行。
 * 错误：404 `not_found`（分镜不存在或不属于本项目）；400 —— body 不合法时是 `invalid_input` 加 `fields`，
 * 写入被拒时直接回 `applyStoryboardEdit` 的错误文本（如 `Invalid camera intensity`、
 * `invalid_blocking`、非法资产引用）。错误码只有 `not_found` 是稳定的，其余是自由文本。
 * 副作用：只改这一行（含 `videoDesc`、关联资产链接与 `relatedAssetIds`）；改 `visualPrompt` 会把
 * `promptStatus` 重置为 `unauthored`；不建任务、不触发重生成。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  // 旧拼写的字段名在这里归一到规范名：只在调用方没给新名时才回填，让 applyStoryboardEdit 只需处理一种写法。
  const patch = {
    ...parsed.data,
    ...("associateAssetsIds" in parsed.data && !("associatedAssetsIds" in parsed.data)
      ? { associatedAssetsIds: parsed.data.associateAssetsIds }
      : {}),
  };

  const { db } = serverContext();
  const result = applyStoryboardEdit(db, projectId, storyboardId, patch);
  if ("error" in result) {
    const notFound = result.error === "Storyboard not found";
    return NextResponse.json(
      { error: notFound ? "not_found" : result.error },
      { status: notFound ? 404 : 400 },
    );
  }
  return NextResponse.json({ storyboard: result.storyboard });
}
