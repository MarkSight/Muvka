/**
 * 视频对口型入口：给一条轨道已选中的候选配一段音频资产做 lip sync。
 *
 * 数据通道：轨道面板 → 本路由 → `TaskCenter.createOrReuseActive` → `runVideoLipsync` worker；
 * 新候选与用量记录都由 worker 产出，本层不写行业务行。
 * 边界：本层只校验项目归属、选中态与音频资产，provider 能力（`supportsLipsync`）与时长上限在 worker 里判。
 * 被 `route.test.ts` 按源码文本扫描：必须保留 `video_lipsync` 任务类型、`page_route` 入口、`audioAssetId`
 * 与 `expectedSelectedCandidateId` 字段及 `model_not_configured` 错误码。
 * 鉴权与隔离：`requireProject`；轨道与音频资产都按 `projectId` 查，跨项目按 404 或 `invalid_relation` 拒绝。
 */
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, videoCandidates, videoTracks } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  /** 作为口型驱动音频的资产 id，必须是本项目 `type = "audio"` 的资产。 */
  audioAssetId: z.string().min(1),
  /** 客户端提交时看到的选中候选；与当前不一致说明期间被改选，返回 400 `stale_selection`。 */
  expectedSelectedCandidateId: z.string().nullable().optional(),
  /** null/缺省 = 先用轨道自己的模型，再回落到项目默认视频模型。 */
  model: z.string().nullable().optional(),
});

/**
 * 入队一条对口型任务。
 *
 * 鉴权与隔离：`requireProject`，轨道与音频资产都按 `projectId` 复查。
 * 输入：body 为上方 `Body`。
 * 输出：标准任务提交结构（`taskIds` / `createdTaskIds` / `reusedTaskIds` / `deduped`）。
 * 错误：404 `not_found`（项目不可见或轨道不存在）；409 `model_not_configured`（带 `kind: "video"`）；
 * 400 `invalid_input`、`stale_selection`（`expectedSelectedCandidateId` 与当前选中不同）、
 * `invalid_relation`（音频资产不存在或不是音频）。
 * 副作用：建一条 `video_lipsync` 任务；payload 记下提交当时的选中候选与工作流绑定，worker 执行时若选中
 * 已变会直接失败，要求重新提交。任务本身不改轨道选中态。
 * 幂等：去重由 `createOrReuseActive` 按 type、model、关联轨道与 payload 判定；worker 侧的重试以
 * `lipsync:${task.id}` 为请求引用，不会重复计费。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db, taskCenter } = serverContext();
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, trackId)))
    .get();
  if (!track) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (
    parsed.data.expectedSelectedCandidateId !== undefined &&
    parsed.data.expectedSelectedCandidateId !== track.selectedCandidateId
  )
    return NextResponse.json({ error: "stale_selection" }, { status: 400 });
  const audio = db
    .select({ id: assets.id })
    .from(assets)
    .where(
      and(
        eq(assets.projectId, projectId),
        eq(assets.id, parsed.data.audioAssetId),
        eq(assets.type, "audio"),
      ),
    )
    .get();
  if (!audio) return NextResponse.json({ error: "invalid_relation" }, { status: 400 });
  const model = parsed.data.model ?? track.model ?? defaultModelRefForKind(db, projectId, "video");
  if (!model)
    return NextResponse.json({ error: "model_not_configured", kind: "video" }, { status: 409 });
  assertTaskEntrypoint("video_lipsync", "page_route");
  const payload = {
    audioAssetId: audio.id,
    expectedSelectedCandidateId: track.selectedCandidateId,
    ...resolveProjectTaskBinding(db, projectId, {
      type: "video_lipsync",
      relatedObjectKind: "video_track",
      providerKind: "video",
    }),
  };
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "video_lipsync",
    relatedObject: { kind: "video_track", id: trackId },
    model,
    description: `Lip sync video for track ${track.order + 1}`,
    payload,
  });
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json(submission);
}
