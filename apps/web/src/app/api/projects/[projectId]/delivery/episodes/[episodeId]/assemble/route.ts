/**
 * 单集成片装配入口：预检通过后入队 `delivery_assembly`，同输入已成功则直接复用。
 *
 * 数据通道：交付页「装配」→ 本路由 → `deliveryAssemblyReadiness`（预检）→ `TaskCenter.createOrReuseActive`
 * → `delivery_assembly` worker（时间线与成片都由 worker 产出，本层不写业务行）。
 * 隔离：`requireProject`；剧集按 `projectId + episodeId` 定位，他人项目 / 别的项目的剧集 404。
 * 输入：严格 JSON `{aspect, locale, draft?, expectedSelections?}`。`draft` 缺省 false；`expectedSelections`
 * 是页面看到的 `trackId → 源视频候选 id`，与当前选择不符说明页面已过期。
 * 成功：已有同输入（同装配键）且未过期的成功时间线 → 200 `{timelineId, outputCandidateId, reused: true}`，不建任务；
 * 否则 202 标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`），任务活动中再次触发复用同一任务。
 * 错误：404 `not_found`；400 `invalid_input` / `stale_selection`（带当前 `expectedSelections`）；
 * 409 `assembly_blocked`（带逐轨 `blockers`；正式装配遇到只有草稿条件的轨也是 409，响应 `draftOnly: true` 提示可改走草稿）。
 * 幂等：装配键由源哈希决定，输入变了就是新键；业务失败不自动重试，重试 = 再次调用本入口。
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
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { scriptEpisodes } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.strictObject({
  ...AssemblyRequestFields,
  expectedSelections: z.record(z.string(), z.string()).optional(),
});

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; episodeId: string }> },
) {
  const { projectId, episodeId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id, name: scriptEpisodes.name })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { aspect, locale, draft, expectedSelections } = parsed.data;

  const readiness = await deliveryAssemblyReadiness(db, {
    projectId,
    scriptEpisodeId: episodeId,
    aspect,
    locale,
    draft,
  });
  if (expectedSelections) {
    const current = Object.fromEntries(
      readiness.tracks.flatMap((track) =>
        track.sourceCandidateId ? [[track.trackId, track.sourceCandidateId] as const] : [],
      ),
    );
    const same =
      Object.keys(current).length === Object.keys(expectedSelections).length &&
      Object.entries(current).every(([trackId, id]) => expectedSelections[trackId] === id);
    if (!same)
      return NextResponse.json(
        { error: "stale_selection", expectedSelections: current },
        { status: 400 },
      );
  }
  if (!assemblyAllowed(readiness, draft))
    return NextResponse.json(
      { error: "assembly_blocked", ...blockedSummary(readiness) },
      { status: 409 },
    );

  const timelineKey = episodeTimelineKey({
    episodeId,
    aspect,
    locale,
    draft,
    sourceHash: readiness.sourceHash,
  });
  const reused = reusableSuccess(currentTimelineByKey(db, projectId, timelineKey));
  if (reused) return NextResponse.json({ ...reused, reused: true });

  const submission = emptyTaskSubmission();
  addTaskSubmission(
    submission,
    enqueueEpisodeAssembly(taskCenter, {
      projectId,
      episodeId,
      episodeLabel: episode.name || episodeId,
      aspect,
      locale,
      draft,
      sourceHash: readiness.sourceHash,
    }),
  );
  return NextResponse.json(submission, { status: 202 });
}
