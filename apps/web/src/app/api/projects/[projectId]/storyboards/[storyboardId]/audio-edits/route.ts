/**
 * 提交配音剪辑（`POST …/storyboards/[storyboardId]/audio-edits`，D-1218 / D-1220）。
 *
 * 数据通道：剪辑表 → `planAudioEdit` 同步事实校验 → `TaskCenter.createOrReuseActive` →
 * `audio_candidate_edit` worker；候选由 worker 在最后一个事务里写，本层不写行。
 * 被 `taskCreationPolicy.test.ts` 按源码扫描：任务创建必须过 `assertTaskEntrypoint` 与 `createOrReuseActive`。
 */
import { AudioEditError, planAudioEdit, specOfRequest } from "@/lib/server/audioEditWorker";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { storyboards } from "@muvka/db";
import { AudioEditRequestSchema } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * 输入：`AudioEditRequest`（逐句或整段）。成功 202：`{ taskId, reused }`。
 * 错误：400 `invalid_input`（schema）；404 `not_found`；409 `audio_edit_source_not_ready` /
 * `audio_edit_lines_unavailable` / `audio_edit_use_lines_mode`；413 `audio_too_long`；
 * 422 `audio_edit_source_mismatch` / `audio_edit_range_out_of_bounds` / `audio_edit_output_too_short` /
 * `audio_edit_line_unknown` / `audio_edit_noop` / `audio_edit_fit_out_of_range`。
 * 去重：任务 payload 存去掉 `requestId` 的剪辑表，同一编辑重复点击复用活动任务；
 * 已完成的同一编辑再次提交是显式用户动作，产出新候选。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; storyboardId: string }> },
) {
  const { projectId, storyboardId } = await ctx.params;
  if (!(await requireProject(projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const parsed = AudioEditRequestSchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { db, taskCenter } = serverContext();
  const shot = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (!shot) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const spec = specOfRequest(parsed.data);
  let editHash: string;
  try {
    ({ editHash } = await planAudioEdit(db, projectId, storyboardId, spec));
  } catch (error) {
    if (error instanceof AudioEditError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  assertTaskEntrypoint("audio_candidate_edit", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "audio_candidate_edit",
    relatedObject: { kind: "storyboard", id: storyboardId },
    model: null,
    description: "Edit dialogue audio",
    payload: { request: spec, editHash },
    maxRetries: 1,
  });
  return NextResponse.json({ taskId: result.task.id, reused: result.reused }, { status: 202 });
}
