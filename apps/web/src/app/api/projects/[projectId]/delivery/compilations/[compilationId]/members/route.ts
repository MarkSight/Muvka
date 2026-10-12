/**
 * 合集成员：追加一集已出厂成片（POST）、按新顺序重排（PUT）。只在 preview 状态可改。
 *
 * 数据通道：合集面板 → 本路由 → `addCompilationMember` / `reorderCompilationMembers`（成员资格与顺序规则都在 owner：
 * 非草稿、画幅与语言同合集、输出候选仍有效、出厂门禁当前 `pass`；一集只出现一次）。
 * 隔离：`requireProject`；合集与剧集 / 时间线都按项目定位，别的项目的一律 404。
 * 输入：POST 严格 JSON `{scriptEpisodeId, timelineId}`；PUT `{episodeIds}`，必须恰好是当前成员的一个排列。
 * 成功：合集快照。错误：404 `not_found`；400 `invalid_input` / `invalid_relation`；
 * 409 `already_exists`（已在合集内）/ `invalid_transition`（合集不在 preview）。
 */
import { serverContext } from "@/lib/server/context";
import { addCompilationMember, reorderCompilationMembers } from "@/lib/server/deliveryCompilation";
import { domainFailureResponse } from "@/lib/server/domainFailureResponse";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; compilationId: string }> };

const AddBody = z.strictObject({
  scriptEpisodeId: z.string().min(1),
  timelineId: z.string().min(1),
});
const ReorderBody = z.strictObject({ episodeIds: z.array(z.string().min(1)).max(500) });

export async function POST(req: Request, ctx: Params) {
  const { projectId, compilationId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = AddBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = addCompilationMember(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    compilationId,
    parsed.data,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json(result.value);
}

export async function PUT(req: Request, ctx: Params) {
  const { projectId, compilationId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = ReorderBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = reorderCompilationMembers(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    compilationId,
    parsed.data.episodeIds,
  );
  if (!result.ok) return domainFailureResponse(result);
  return NextResponse.json(result.value);
}
