/**
 * production 页连贯性动作的页面级编排：提交生成后失效相关查询，以及只重试「需要确认」的失败轨。
 *
 * 只做 UI 侧的失效与重试串接，不写库、不发请求；写库与任务创建由 `tracks/generate` 路由和任务 worker 负责。
 * 与 `page.tsx` 同属一层，放在单独文件是为了让 tripwire 测试能直接调用这两个函数。
 */

import type { TaskSubmissionResponse } from "@/lib/client/taskSubmission";
import {
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
} from "@/lib/client/taskSubmission";
import type { QueryClient } from "@tanstack/react-query";

/**
 * 失效任务列表、剧集轨道列表与连贯性审计三类查询。
 *
 * 生成是异步任务，这里不做乐观更新，页面展示一律以重新拉取的结果为准。
 * 参数只要求 `invalidateQueries`，便于测试传入桩对象；`as QueryClient` 是这层窄化的代价。
 */
export function invalidateEpisodeTrackGeneration(
  queryClient: Pick<QueryClient, "invalidateQueries">,
  projectId: string,
  episodeId: string,
) {
  invalidateTaskSubmissionQueries(queryClient as QueryClient, projectId, [
    ["episode-tracks", projectId, episodeId],
    ["continuity-audit", projectId, episodeId],
  ]);
}

/**
 * 从提交响应里挑出因 `continuity_confirmation_required` 失败的轨，用户确认后带 `confirmed: true`
 * 只重试这些轨。
 *
 * 已经确认过（`request.confirmed` 为 true）就直接返回，否则确认弹窗会在重试失败后再弹一次。
 * 其他失败 code（如 `continuity_blocked`）不在此重试，保留页面上的失败提示；确认文案由调用方传入，
 * 本模块不持有 i18n key。回调 `retry` 返回 void，重试结果由调用方的 mutation 自己处理。
 */
export async function retryContinuityConfirmationFailures(
  response: TaskSubmissionResponse,
  request: { trackIds: string[]; confirmed: boolean },
  confirm: (message: string) => Promise<boolean>,
  confirmationMessage: string,
  retry: (request: { trackIds: string[]; confirmed: boolean }) => void,
) {
  if (request.confirmed) return;
  const confirmationTrackIds = summarizeTaskSubmission(response).failures.flatMap((failure) => {
    // 失败项里带 trackId，`TaskSubmissionFailure` 未声明该字段，这里按可选字段读。
    const trackId = (failure as typeof failure & { trackId?: string }).trackId;
    return failure.code === "continuity_confirmation_required" && trackId ? [trackId] : [];
  });
  if (confirmationTrackIds.length > 0 && (await confirm(confirmationMessage))) {
    retry({ trackIds: confirmationTrackIds, confirmed: true });
  }
}
