/**
 * 图片任务的安全重试判定：受理不明或已受理后的本地失败，不得重新提交整个作业。
 * 受理事实由既有任务诊断 owner 持久化，失败候选尾标补充定位；不新增任务/媒体表。
 * 被 diagnosticCodeRegistry.test.ts 按源码文本扫描。
 */
import { existsSync } from "node:fs";
import { type MuvkaDb, mediaCandidates, resolveDataPath, tasks } from "@muvka/db";
import { isAsyncJobSubmissionRejected } from "@muvka/providers";
import { type TaskRow, recordTaskOutputDiagnostic } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { comfySubmissionClass, isUndeliveredSubmission } from "./comfySubmissionError";

/** 私有尾标只关联任务，不包含用户正文或凭证。 */
function taskMarker(taskId: string): string {
  return `\nimage-task:${taskId}`;
}

type ImageDispatchFact = { phase?: string; remoteJobId?: string; resultRef?: string };

/** 读任务诊断里持久化的受理事实；任务不存在或不属于本项目时视为没有。 */
function readImageDispatch(
  db: Pick<MuvkaDb, "select">,
  input: { projectId: string; taskId: string },
): ImageDispatchFact | undefined {
  const row = db
    .select({ payload: tasks.payload })
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .get();
  const diagnostics = row?.payload.outputDiagnostics as Record<string, unknown> | undefined;
  return diagnostics?.imageDispatch as ImageDispatchFact | undefined;
}

/** 受理不明或结果待取回的稳定错误：不可重试，指向人工核对远端作业与本地结果。 */
function resultPendingError(taskId: string, dispatch: ImageDispatchFact): Error {
  return Object.assign(
    new Error(
      `image_result_pending: original image task requires inspection; ${dispatch.remoteJobId ? `remote job ${dispatch.remoteJobId}` : ""}; ${dispatch.resultRef ? `local result ${dispatch.resultRef}` : ""}${taskMarker(taskId)}`,
    ),
    { code: "image_result_pending", retry: { retry: false, nextAction: "inspect_failure" } },
  );
}

/** 本地结果文件是否还在 Data Root 里；不是本地 data ref 或解析失败都按不在处理。 */
function localResultExists(ref: string | undefined): boolean {
  if (!ref) return false;
  try {
    return existsSync(resolveDataPath(ref));
  } catch {
    return false;
  }
}

/** 精修任务重启后的续跑点：从哪一步接着做，由持久化的受理事实决定。 */
export type ImageTaskResumePoint =
  | { kind: "fresh" }
  | { kind: "resume_local"; resultRef: string }
  | { kind: "blocked"; error: Error };

/**
 * 判定一个图片任务能否、以及从哪里续跑（只读）：
 * - 没有受理事实（或明确未受理）→ `fresh`，正常准入；
 * - `dispatching` / `accepted` → `blocked`：请求可能已被受理，不得重新提交；
 * - `produced` / `completed` 且结果文件还在 → `resume_local`：只重做本地合成与登记，绝不重新派发；
 * - `produced` / `completed` 但结果文件缺失或没有引用 → `blocked`：字节没了，只能人工核对。
 */
export function imageTaskResumePoint(
  db: Pick<MuvkaDb, "select">,
  input: { projectId: string; taskId: string },
): ImageTaskResumePoint {
  const dispatch = readImageDispatch(db, input);
  if (!dispatch) return { kind: "fresh" };
  if (dispatch.phase === "dispatching" || dispatch.phase === "accepted") {
    return { kind: "blocked", error: resultPendingError(input.taskId, dispatch) };
  }
  if (dispatch.phase === "produced" || dispatch.phase === "completed") {
    return dispatch.resultRef && localResultExists(dispatch.resultRef)
      ? { kind: "resume_local", resultRef: dispatch.resultRef }
      : { kind: "blocked", error: resultPendingError(input.taskId, dispatch) };
  }
  return { kind: "fresh" };
}

/**
 * 先检查任务受理事实，再查同任务失败候选；两处都没有记录才进入正常准入。
 * 常规出图不续跑本地结果：`resume_local` 与 `blocked` 一样返回 `image_result_pending`。
 */
export function imageTaskRetryBlock(
  db: Pick<MuvkaDb, "select">,
  input: { projectId: string; taskId: string; targetKind: string; targetId: string },
): Error | null {
  const point = imageTaskResumePoint(db, input);
  if (point.kind === "blocked") return point.error;
  if (point.kind === "resume_local") {
    return resultPendingError(input.taskId, readImageDispatch(db, input) ?? {});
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
        retry: { retry: false, nextAction: "inspect_failure" },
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
    retry: { retry: false, nextAction: "inspect_failure" },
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
  db: MuvkaDb,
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
