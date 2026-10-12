/**
 * 项目音效素材库列表：条目（含试听路径）、内置配方的安装状态、项目的素材选择。
 *
 * 数据通道：素材库页 / 制作页音轨面板 → 本路由 → `soundLibraryView`（只读）+ `projectSoundChoiceCommands`。
 * 作用域（U-S1）：素材库按项目独立，条目带 `projectId`，别的项目的素材不会出现。
 * 输入：可选查询参数 `layer`（ambient / sfx / music）、`category`、`state`（active / retired）。
 * 成功：`{entries, recipes, choices}`；`entries[].mediaPath` 是 Data Root 相对引用，试听走
 * `/api/projects/:projectId/media?path=`；`recipes[].installed` 表示本项目是否已有同配方同版本的 active 条目。
 * 错误：404 `not_found`；400 `invalid_input`（过滤参数非法）。
 */
import { serverContext } from "@/lib/server/context";
import { listProjectSoundChoices } from "@/lib/server/dataObjects/projectSoundChoiceCommands";
import { requireProject } from "@/lib/server/guard";
import { listBuiltinRecipeStatus, listSoundLibraryView } from "@/lib/server/soundLibraryView";
import { SoundEntryState, SoundLibraryLayer, newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const Query = z.object({
  layer: SoundLibraryLayer.optional(),
  category: z.string().min(1).optional(),
  state: SoundEntryState.optional(),
});

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const params = new URL(req.url).searchParams;
  const parsed = Query.safeParse({
    layer: params.get("layer") ?? undefined,
    category: params.get("category") ?? undefined,
    state: params.get("state") ?? undefined,
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const context = {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
  };
  return NextResponse.json({
    entries: listSoundLibraryView(db, context, parsed.data),
    recipes: listBuiltinRecipeStatus(db, context),
    choices: listProjectSoundChoices(db, context),
  });
}
