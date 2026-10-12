/**
 * 全部装配：对项目里每一集各做一次独立预检，可装配且没有当前成功成片的集各入队一条。
 *
 * 数据通道：交付页「全部装配」→ 本路由 → 逐集 `deliveryAssemblyReadiness` → `TaskCenter.createOrReuseActive`。
 * 隔离：`requireProject`；只遍历本项目的剧集（按集序号）。
 * 输入：严格 JSON `{aspect, locale, draft?}`，`draft` 缺省 false（正式装配只收 `ready` 的集）。
 * 成功：202 `{submitted: [{episodeId, taskId, reused}], blocked: [{episodeId, draftOnly, episodeBlockers, tracks}],
 * upToDate: [episodeId]}`。阻断的集列入 `blocked` 且不影响其它集；已有同输入未过期成功成片的集列入 `upToDate`，不重复入队。
 * 错误：404 `not_found`；400 `invalid_input`。
 * 幂等：与单集入口同一装配键与任务去重，重复调用不会重复下单。
 */
import { serverContext } from "@/lib/server/context";
import {
  AssemblyRequestFields,
  assemblyAllowed,
  blockedSummary,
  currentTimelineByKey,
  enqueueEpisodeAssembly,
  episodeTimelineKey,
  reusableSuccess,
} from "@/lib/server/deliveryAssemblyEntry";
import { deliveryAssemblyReadiness } from "@/lib/server/deliveryAssemblyReadiness";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { scriptEpisodes } from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.strictObject(AssemblyRequestFields);

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { aspect, locale, draft } = parsed.data;

  const { db, taskCenter } = serverContext();
  const episodes = db
    .select({ id: scriptEpisodes.id, name: scriptEpisodes.name })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .orderBy(asc(scriptEpisodes.episode), asc(scriptEpisodes.id))
    .all();

  const submitted: Array<{ episodeId: string; taskId: string; reused: boolean }> = [];
  const blocked: Array<{ episodeId: string } & ReturnType<typeof blockedSummary>> = [];
  const upToDate: string[] = [];
  for (const episode of episodes) {
    const readiness = await deliveryAssemblyReadiness(db, {
      projectId,
      scriptEpisodeId: episode.id,
      aspect,
      locale,
      draft,
    });
    if (!assemblyAllowed(readiness, draft)) {
      blocked.push({ episodeId: episode.id, ...blockedSummary(readiness) });
      continue;
    }
    const timelineKey = episodeTimelineKey({
      episodeId: episode.id,
      aspect,
      locale,
      draft,
      sourceHash: readiness.sourceHash,
    });
    if (reusableSuccess(currentTimelineByKey(db, projectId, timelineKey))) {
      upToDate.push(episode.id);
      continue;
    }
    const result = enqueueEpisodeAssembly(taskCenter, {
      projectId,
      episodeId: episode.id,
      episodeLabel: episode.name || episode.id,
      aspect,
      locale,
      draft,
      sourceHash: readiness.sourceHash,
    });
    submitted.push({ episodeId: episode.id, taskId: result.task.id, reused: result.reused });
  }
  return NextResponse.json({ submitted, blocked, upToDate }, { status: 202 });
}
