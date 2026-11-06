/**
 * 拉片的列表与创建入口（D-807）。
 *
 * 数据通道：拉片页 → 本路由 → `referenceBreakdownCommands`（建行、挂任务）→ 任务中心 `reference_breakdown`
 * → worker 扫描并写镜头。读侧走 `referenceBreakdownView`。
 * 鉴权与隔离：`requireProject`；他人项目与不存在一律 404。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须保留
 * `createOrReuseActive` 与 `assertTaskEntrypoint`。
 */
import { serverContext } from "@/lib/server/context";
import {
  attachBreakdownTask,
  createReferenceBreakdown,
  deleteReferenceBreakdown,
} from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { probeDeliveryMedia } from "@/lib/server/deliveryMediaProbe";
import { requireProject } from "@/lib/server/guard";
import {
  getReferenceBreakdown,
  listReferenceBreakdowns,
} from "@/lib/server/referenceBreakdownView";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { mediaAssetVersions, resolveDataPath } from "@muvka/db";
import { BREAKDOWN_MAX_SOURCE_MS } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import {
  BREAKDOWN_PROBE_TIMEOUT_MS,
  CreateBreakdownBody,
  breakdownFailure,
  toBreakdownResponse,
  toSummaryResponse,
} from "./contract";

type Params = { params: Promise<{ projectId: string }> };

function unprocessable(error: string) {
  return NextResponse.json({ error }, { status: 422 });
}

/**
 * 列出项目内的拉片，按创建倒序。
 *
 * 输出：`{ breakdowns }`，每项带镜头数、台词状态与代表帧 URL，不含 checkpoint 与宿主路径。
 * 错误：404 `not_found`。只读。
 */
export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  return NextResponse.json({
    breakdowns: listReferenceBreakdowns(db, projectId).map((summary) =>
      toSummaryResponse(projectId, summary),
    ),
  });
}

/**
 * 新建一次拉片并入队画面任务。
 *
 * 输入：{@link CreateBreakdownBody}。输出：`201 { breakdown, taskId }`。
 * 错误：400 `invalid_input`；404 `not_found`（版本不在本项目范围）；422 `breakdown_source_not_video` /
 * `breakdown_source_no_video` / `breakdown_source_too_long` / `breakdown_source_unreadable`；
 * 503 `ffmpeg_not_found`（本机没有 ffprobe，重试无用）。
 * 副作用：先建行再同步探测一次（15 s 超时，结果进程内缓存供 worker 复用）；探测不通过时删掉刚建的行，
 * 不留任务与半成品。参数在建行时冻结；去重键为 type + model + 关联拉片，同一拉片不会有两个画面任务。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBreakdownBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { db, taskCenter } = serverContext();
  const created = createReferenceBreakdown(db, { projectId, ...parsed.data });
  if (!created.ok) {
    const failure = breakdownFailure(created);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  const breakdownId = created.value.breakdown.id;
  const discard = () => deleteReferenceBreakdown(db, { projectId, breakdownId });

  const version = db
    .select({ dataRef: mediaAssetVersions.dataRef })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, created.value.breakdown.sourceMediaVersionId))
    .get();
  let mediaPath: string | null = null;
  try {
    mediaPath = version ? resolveDataPath(version.dataRef) : null;
  } catch {
    mediaPath = null;
  }
  const probed = mediaPath
    ? await probeDeliveryMedia({
        mediaPath,
        timeoutMs: BREAKDOWN_PROBE_TIMEOUT_MS,
        signal: req.signal,
      })
    : null;
  if (probed?.status !== "available") {
    discard();
    if (probed && probed.error.code === "ffprobe_unavailable") {
      return NextResponse.json({ error: "ffmpeg_not_found" }, { status: 503 });
    }
    return unprocessable("breakdown_source_unreadable");
  }
  const durationMs = Math.round((probed.facts.durationSec ?? 0) * 1000);
  const rejection = !probed.facts.video.present
    ? "breakdown_source_no_video"
    : durationMs <= 0
      ? "breakdown_source_unreadable"
      : durationMs > BREAKDOWN_MAX_SOURCE_MS
        ? "breakdown_source_too_long"
        : null;
  if (rejection) {
    discard();
    return unprocessable(rejection);
  }

  assertTaskEntrypoint("reference_breakdown", "page_route");
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "reference_breakdown",
    relatedObject: { kind: "reference_breakdown", id: breakdownId },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Reference breakdown: ${created.value.breakdown.title}`,
    payload: { desc: { key: "reference_breakdown", params: {} } },
  });
  const attached = attachBreakdownTask(db, { projectId, breakdownId, taskId: task.task.id });
  if (!attached.ok) {
    if (!task.reused) taskCenter.cancel(task.task.id);
    discard();
    const failure = breakdownFailure(attached);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  const view = getReferenceBreakdown(db, projectId, breakdownId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json(
    { breakdown: toBreakdownResponse(view.breakdown), taskId: task.task.id },
    { status: 201 },
  );
}
