/**
 * 成片装配预检（只读）：逐轨就绪清单、阻断原因、装配键，以及该键下当前的时间线。
 *
 * 数据通道：交付页成片矩阵 → 本路由 → `deliveryAssemblyReadiness`（阻断唯一事实来源，worker 开头会再跑同一函数）。
 * 隔离：`requireProject`；剧集按 `projectId + episodeId` 定位，他人项目 / 别的项目的剧集一律 404。
 * 输入：query `aspect`（9:16 / 16:9）、`locale`、可选 `draft=true`；严格校验，多余参数 400 `invalid_input`。
 * 成功：`{ready, draftOnly, draft, episodeBlockers, tracks[], sourceHash, timelineKey, timeline}`；
 * `timeline` 是该键下已有的时间线 `{id, status, effectiveStatus, stale, outputCandidateId, errorCode, outputPath,
 * srtPath, creditsPath}`，没有为 null；三个路径是 Data Root 相对 data ref（交付页走 `/media?path=` 播放），外挂文件不存在为 null。
 * 副作用：无。
 */
import { serverContext } from "@/lib/server/context";
import {
  AssemblyRequestFields,
  currentTimelineByKey,
  deliveryArtifactPaths,
  episodeTimelineKey,
} from "@/lib/server/deliveryAssemblyEntry";
import { deliveryAssemblyReadiness } from "@/lib/server/deliveryAssemblyReadiness";
import { requireProject } from "@/lib/server/guard";
import { scriptEpisodes } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Query = z.strictObject({
  aspect: AssemblyRequestFields.aspect,
  locale: AssemblyRequestFields.locale,
  draft: z.enum(["true", "false"]).optional(),
});

export async function GET(
  req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { aspect, locale } = parsed.data;
  const draft = parsed.data.draft === "true";

  const readiness = await deliveryAssemblyReadiness(db, {
    projectId,
    scriptEpisodeId: episodeId,
    aspect,
    locale,
    draft,
  });
  const timelineKey = episodeTimelineKey({
    episodeId,
    aspect,
    locale,
    draft,
    sourceHash: readiness.sourceHash,
  });
  const snapshot = currentTimelineByKey(db, projectId, timelineKey);
  return NextResponse.json({
    ...readiness,
    draft,
    timelineKey,
    timeline: snapshot
      ? {
          id: snapshot.timeline.id,
          status: snapshot.timeline.status,
          effectiveStatus: snapshot.effectiveStatus,
          stale: snapshot.stale,
          outputCandidateId: snapshot.timeline.outputCandidateId,
          errorCode: snapshot.timeline.errorCode,
          ...deliveryArtifactPaths(db, projectId, snapshot.timeline.outputCandidateId),
        }
      : null,
  });
}
