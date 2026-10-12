/**
 * 角色设定板人工确认门：读取状态（GET）、确认当前设定板图（POST）、撤销确认（DELETE）。
 *
 * 数据通道：资产详情 → 本路由 → `assetCommands` 的三个设定板命令；分镜引用解析
 * （`continuityResolver`）据确认状态把未确认角色当作缺失。
 * 隔离：`requireProject`；资产按 `projectId + assetId` 定位，别的项目的资产一律 404。
 * 成功：`{sheet: {confirmed, imagePath}}`。错误：项目不可见或资产不存在 404 `not_found`；
 * 非角色资产或没有设定图 400 `invalid_input`。
 * 幂等：重复确认 / 重复撤销都返回当前状态且不写库。重新生成设定板后确认自动失效，不需要调 DELETE。
 */

import { serverContext } from "@/lib/server/context";
import {
  confirmCharacterSheet,
  readCharacterSheetStatus,
  resetCharacterSheetConfirmation,
} from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

type CommandResult =
  | { ok: true; value: { confirmed: boolean; imagePath: string | null } }
  | { ok: false; code: string };

async function run(
  ctx: Params,
  command: (
    db: ReturnType<typeof serverContext>["db"],
    context: {
      projectId: string;
      actor: "user";
      source: "api";
      operationId: string;
    },
    assetId: string,
  ) => CommandResult,
) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const result = command(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    assetId,
  );
  if (result.ok) return NextResponse.json({ sheet: result.value });
  const status = result.code === "not_found" ? 404 : 400;
  return NextResponse.json({ error: result.code }, { status });
}

/** 读取设定板确认状态。 */
export async function GET(_req: Request, ctx: Params) {
  return run(ctx, readCharacterSheetStatus);
}

/** 确认当前设定板图。 */
export async function POST(_req: Request, ctx: Params) {
  return run(ctx, confirmCharacterSheet);
}

/** 撤销确认。 */
export async function DELETE(_req: Request, ctx: Params) {
  return run(ctx, resetCharacterSheetConfirmation);
}
