/**
 * 图片任务的安全重试判定：受理不明或已受理后的本地失败，不得重新提交整个作业。
 * 受理事实由既有任务诊断 owner 持久化，失败候选尾标补充定位；不新增任务/媒体表。
 * 被 diagnosticCodeRegistry.test.ts 按源码文本扫描。
 */
import { type MarkArtLandDb, mediaCandidates, tasks } from "@markartland/db";
import { isAsyncJobSubmissionRejected } from "@markartland/providers";
import { type TaskRow, recordTaskOutputDiagnostic } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { comfySubmissionClass, isUndeliveredSubmission } from "./comfySubmissionError";

/** 私有尾标只关联任务，不包含用户正文或凭证。 */
function taskMarker(taskId: string): string {
  return `\nimage-task:${taskId}`;
}

/** 先检查任务受理事实，再查同任务失败候选；两处都没有记录才进入正常准入。 */
export function imageTaskRetryBlock(
  db: Pick<MarkArtLandDb, "select">,
  input: { projectId: string; taskId: string; targetKind: string; targetId: string },
): Error | null {
  const row = db
    .select({ payload: tasks.payload })
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .get();
  const diagnostics = row?.payload.outputDiagnostics as Record<string, unknown> | undefined;
  const dispatch = diagnostics?.imageDispatch as
    | { phase?: string; remoteJobId?: string; resultRef?: string }
    | undefined;
  if (
    dispatch &&
    ["dispatching", "accepted", "produced", "completed"].includes(dispatch.phase ?? "")
  ) {
    return Object.assign(
      new Error(
        `image_result_pending: original image task requires inspection; ${dispatch.remoteJobId ? `remote job ${dispatch.remoteJobId}` : ""}; ${dispatch.resultRef ? `local result ${dispatch.resultRef}` : ""}${taskMarker(input.taskId)}`,
      ),
      { code: "image_result_pending", retry: { retry: false, nextAction: "recover_remote" } },
    );
  }
  const previous = db
    .select({ reason: mediaCandidates.errorReason })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, input.projectId),
        eq(mediaCandidates.targetKind, input.targetKind),
        eq(mediaCandidates.targetId, input.targetId),
        eq(mediaCandidates.mediaKind, "image"),
        eq(mediaCandidates.state, "failed"),
      ),
    )
    .all()
    .find((row) => row.reason?.endsWith(taskMarker(input.taskId)));
  return previous?.reason
    ? Object.assign(new Error(previous.reason), {
        retry: { retry: false, nextAction: "recover_remote" },
      })
    : null;
}

/**
 * 根据结构化受理证据标注重试；收到结果后下载/登记失败同样不能再提交。
 * 明确未送达可重试；明确拒绝保留类别；其余受理不明将诊断尾标写入既有候选。
 */
export function imageTaskFailure(
  error: unknown,
  input: { taskId: string; remoteJobId?: string; resultRef?: string },
): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  const meta = failure as Error & {
    code?: string;
    httpStatus?: number;
    retry?: { retry: boolean; nextAction?: string };
  };
  const comfy = comfySubmissionClass(failure);
  const accepted = Boolean(input.remoteJobId || input.resultRef);
  if (meta.code === "remote_generation_failed") return failure;
  if (!accepted && isUndeliveredSubmission(failure))
    return Object.assign(failure, { retry: { retry: true } });
  if (!accepted && (comfy === "rejected" || isAsyncJobSubmissionRejected(failure))) {
    return Object.assign(failure, { retry: { retry: meta.httpStatus === 429 } });
  }

  const unknown =
    comfy === "maybe_accepted" ||
    meta.code === "submission_unknown" ||
    meta.code === "remote_result_pending";
  if (!accepted && !unknown) return failure;
  const code = accepted
    ? "image_result_pending"
    : comfy === "maybe_accepted"
      ? "comfy_submission_unconfirmed"
      : (meta.code ?? "comfy_submission_unconfirmed");
  const detail = [
    failure.message,
    input.remoteJobId ? `remote job ${safeHint(input.remoteJobId)}` : "",
    input.resultRef ? `local result ${input.resultRef}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  return Object.assign(new Error(`${code}: ${detail}${taskMarker(input.taskId)}`), {
    code,
    imageTaskId: input.taskId,
    retry: { retry: false, nextAction: "recover_remote" },
    cause: failure,
  });
}

/** 只保存可诊断的回执，不保留远端 URL 的签名查询或用户信息。 */
function safeHint(raw: string): string {
  if (!/^https?:/i.test(raw)) return raw;
  try {
    const url = new URL(raw);
    return url.origin + url.pathname;
  } catch {
    return "invalid_remote_receipt";
  }
}

/**
 * 复用任务诊断 owner 留下受理事实，先写 dispatching 再发请求。
 * accepted/produced 写入失败时前一条事实仍在，不能因失败候选表不可写而丢掉防重提证据。
 */
export function recordImageTaskProgress(
  db: MarkArtLandDb,
  task: TaskRow,
  phase: "dispatching" | "accepted" | "produced" | "completed" | "not_accepted",
  receipt: { remoteJobId?: string; resultRef?: string } = {},
): void {
  recordTaskOutputDiagnostic(db, task, "imageDispatch", {
    phase,
    ...(receipt.remoteJobId ? { remoteJobId: safeHint(receipt.remoteJobId) } : {}),
    ...(receipt.resultRef ? { resultRef: receipt.resultRef } : {}),
  });
}
