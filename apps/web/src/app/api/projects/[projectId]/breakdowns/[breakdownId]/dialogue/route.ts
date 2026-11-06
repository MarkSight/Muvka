/**
 * 重试一次拉片的台词识别（D-807 / D-810）：规划识别块、建 `speech_transcription` 任务、台词进入 `pending`。
 *
 * 鉴权与隔离：`requireProject`；他人项目与不存在 404。
 * 错误：409 `breakdown_dialogue_not_retryable`（`no_audio` / `pending` / `recognized` 不重试）、
 * 409 `breakdown_shots_not_ready`（画面还没切出镜头，台词无处挂）、409 `transcription_provider_missing`
 * （没有可用识别模型，此前不建任务）、409 `breakdown_dialogue_conflict`（命令层兜底的并发冲突）。
 * 副作用：只建（或复用）一个识别任务并改台词状态；此前已完成的块保留，只补做没完成的块。
 * 被 `apps/web/src/lib/server/taskCreationPolicy.test.ts` 按源码文本扫描：任务创建必须保留
 * `createOrReuseActive` 与 `assertTaskEntrypoint`。
 */
import { serverContext } from "@/lib/server/context";
import {
  attachBreakdownTranscript,
  setBreakdownDialogue,
} from "@/lib/server/dataObjects/referenceBreakdownCommands";
import { requireProject } from "@/lib/server/guard";
import { getReferenceBreakdown } from "@/lib/server/referenceBreakdownView";
import { planTranscriptionChunks } from "@/lib/server/speechTranscription";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { resolveJobProviderForOwner } from "@/lib/server/workers";
import type { TranscriptChunk } from "@muvka/shared";
import { NextResponse } from "next/server";
import { breakdownFailure } from "../../contract";

type Params = { params: Promise<{ projectId: string; breakdownId: string }> };

/** 可重试的台词状态：从未识别（含未配置模型）、失败、取消。 */
const RETRYABLE_STATES = new Set(["unrecognized", "failed", "cancelled"]);

function conflict(error: string) {
  return NextResponse.json({ error }, { status: 409 });
}

/** 解析当前用户可用的识别模型；没有或连接已停用都返回 null。 */
function resolveTranscription(
  db: ReturnType<typeof serverContext>["db"],
  ownerId: string,
): { modelRef: string; responseShape: "segments" | "text" } | null {
  try {
    const resolved = resolveJobProviderForOwner(db, ownerId, "transcription");
    const model = resolved.def.models.find(
      (candidate) =>
        candidate.kind === "transcription" && candidate.modelName === resolved.modelName,
    );
    if (model?.kind !== "transcription") return null;
    return {
      modelRef: `${resolved.def.id}::${resolved.modelName}`,
      responseShape: model.responseShape,
    };
  } catch {
    return null;
  }
}

/** 输出：`202 { taskId }`。 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, breakdownId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const view = getReferenceBreakdown(db, projectId, breakdownId);
  if (!view) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const dialogue = view.breakdown.dialogue as { state: string };
  if (!RETRYABLE_STATES.has(dialogue.state)) return conflict("breakdown_dialogue_not_retryable");
  if (view.shots.length === 0) return conflict("breakdown_shots_not_ready");
  const transcription = resolveTranscription(db, project.userId);
  if (!transcription) return conflict("transcription_provider_missing");

  const facts = view.breakdown.sourceFacts as { durationMs?: unknown } | null;
  const durationMs =
    typeof facts?.durationMs === "number"
      ? facts.durationMs
      : (view.shots[view.shots.length - 1]?.endMs ?? 0);
  const planned = planTranscriptionChunks({
    durationMs,
    responseShape: transcription.responseShape,
    shotBoundariesMs: view.shots.map((shot) => shot.startMs).filter((ms) => ms > 0),
  });

  assertTaskEntrypoint("speech_transcription", "page_route");
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "speech_transcription",
    relatedObject: { kind: "reference_breakdown", id: breakdownId },
    model: transcription.modelRef,
    description: "Dialogue recognition",
    payload: { desc: { key: "speech_transcription", params: {} } },
  });
  const attached = attachBreakdownTranscript(db, {
    projectId,
    breakdownId,
    taskId: task.task.id,
  });
  if (!attached.ok) {
    if (!task.reused) taskCenter.cancel(task.task.id);
    const failure = breakdownFailure(attached);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  // 先写 pending 再让出控制权：识别任务启动时必须已能读到全部规划块，已完成的块原样保留。
  const carried = "chunks" in attached.value.dialogue ? attached.value.dialogue.chunks : [];
  const done = new Set(carried.map((chunk) => chunk.index));
  const chunks: TranscriptChunk[] = [
    ...carried,
    ...planned
      .filter((chunk) => !done.has(chunk.index))
      .map((chunk) => ({ ...chunk, done: false, lines: [] })),
  ].sort((a, b) => a.index - b.index);
  const written = setBreakdownDialogue(db, {
    projectId,
    breakdownId,
    dialogue: { state: "pending", taskId: task.task.id, chunks },
  });
  if (!written.ok) {
    if (!task.reused) taskCenter.cancel(task.task.id);
    const failure = breakdownFailure(written);
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  return NextResponse.json({ taskId: task.task.id }, { status: 202 });
}
