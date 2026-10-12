/**
 * 项目音色库列表：每条音色的来源、状态、锚点、绑定角色、锁定与试听信息。
 *
 * 数据通道：资产页 / 制作页音色清单 → 本路由 → `voiceProfileRuntime.listVoiceProfileViews`（只读）。
 * 隔离：`requireProject`；所有查询带 `projectId`，别的项目的音色不会出现。
 * 试听文件：响应里的 `anchorPath` / `candidates[].filePath` 是 Data Root 相对引用，播放走
 * `/api/projects/:projectId/media?path=`（受控媒体读取，按版本授权），本路由不下发字节。
 * 成功：`{profiles, narratorVoiceProfileId}`；草稿 profile 才带待选候选（`candidates`）。
 * 错误：项目不可见 404 `not_found`。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { listVoiceProfileViews } from "@/lib/server/voiceProfileRuntime";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(
    listVoiceProfileViews(serverContext().db, {
      projectId,
      actor: "user",
      source: "api",
      operationId: newId("op"),
    }),
  );
}
