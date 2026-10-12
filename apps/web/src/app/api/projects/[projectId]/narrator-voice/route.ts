/**
 * 项目旁白音色：设置 / 清空 `projects.narrator_voice_profile_id`（D-407）。
 *
 * 数据通道：项目设置「声音」分区与制作页音色清单顶部 → 本路由 → `projectCommands.setProjectNarratorVoice`。
 * 隔离：`requireProject` 加当前登录用户；音色必须属于本项目，别的项目的音色 404。
 * 规则（owner 内）：音色必须 `ready`；不能同时绑给任何角色；骨架生成期间项目行被锁。
 * 输入：JSON `{voiceProfileId: string | null}`，null 清空；未设置旁白音色时旁白句合成会失败并给
 * `narrator_voice_missing`，不回退到任意音色。
 * 成功：`{narratorVoiceProfileId}`，与现值相同也成功（幂等）。
 * 错误：401 `unauthorized`；404 `not_found`；400 `invalid_input`；409 `voice_profile_not_ready` /
 * `voice_profile_in_use` / 骨架锁定码。
 */
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { setProjectNarratorVoice } from "@/lib/server/dataObjects/projectCommands";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ voiceProfileId: z.string().min(1).nullable() });

export async function PUT(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = setProjectNarratorVoice(
    serverContext().db,
    userId,
    projectId,
    parsed.data.voiceProfileId,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json({ narratorVoiceProfileId: result.value.narratorVoiceProfileId });
}
