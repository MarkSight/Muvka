/**
 * production 页连贯性动作的页面级编排：提交生成后失效相关查询、只重试「需要确认」的失败轨、
 * 确认后落确认记忆，以及把自动修复计划里的生成动作分桶派发到既有生成路由。
 *
 * 只做 UI 侧的失效、重试与派发串接，不写库；写库与任务创建由 `tracks/generate` 等路由和
 * 任务 worker 负责（2026-10-09 连贯性确认记忆与自动修复设计 D-02/D-04）。与 `page.tsx`
 * 同属一层，放在单独文件是为了让 tripwire 测试能直接调用这些函数。
 */

import { api } from "@/lib/api";
import type { TaskSubmissionResponse } from "@/lib/client/taskSubmission";
import {
  invalidateTaskSubmissionQueries,
  summarizeTaskSubmission,
} from "@/lib/client/taskSubmission";
import { interpolateMessage } from "@/lib/i18n/interpolate";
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
  acknowledge?: () => void,
) {
  if (request.confirmed) return;
  const confirmationTrackIds = summarizeTaskSubmission(response).failures.flatMap((failure) => {
    // 失败项里带 trackId，`TaskSubmissionFailure` 未声明该字段，这里按可选字段读。
    const trackId = (failure as typeof failure & { trackId?: string }).trackId;
    return failure.code === "continuity_confirmation_required" && trackId ? [trackId] : [];
  });
  if (confirmationTrackIds.length > 0 && (await confirm(confirmationMessage))) {
    // 确认动作本身落一次确认记忆（服务端实时重算指纹），下次同批 finding 不再弹窗；
    // ack 失败不影响本次重提，最多下次再确认一遍。
    acknowledge?.();
    retry({ trackIds: confirmationTrackIds, confirmed: true });
  }
}

/**
 * 409 确认框确认之后落一次确认记忆（设计 D-02）。
 *
 * 服务端实时重算审计指纹并连同当前档位落库，请求体刻意为空。失败被刻意吞掉：
 * ack 只影响「下次是否重复弹窗」，不该打断用户已经在进行的生成重提。
 */
export async function acknowledgeEpisodeContinuity(
  projectId: string,
  episodeId: string,
): Promise<void> {
  try {
    await api(`/api/projects/${projectId}/episodes/${episodeId}/continuity/ack`, {
      method: "POST",
    });
  } catch {
    // 刻意忽略：见上。
  }
}

/** 自动修复计划里生成类动作按既有生成路由分桶后的清单。 */
export type ContinuityRepairDispatch = {
  assetIds: string[];
  derivedAssetIds: string[];
  storyboardIds: string[];
  trackIds: string[];
};

/** 把执行结果里的生成动作按派发路由分桶；同 kind 的目标合成一次批量提交。 */
export function splitGenerationActions(
  actions: ReadonlyArray<{ kind: string; id: string }>,
): ContinuityRepairDispatch {
  const out: ContinuityRepairDispatch = {
    assetIds: [],
    derivedAssetIds: [],
    storyboardIds: [],
    trackIds: [],
  };
  for (const action of actions) {
    if (action.kind === "asset") out.assetIds.push(action.id);
    else if (action.kind === "derived_asset") out.derivedAssetIds.push(action.id);
    else if (action.kind === "storyboard") out.storyboardIds.push(action.id);
    else out.trackIds.push(action.id);
  }
  return out;
}

/** 派发 seam：与 `api()` 的 init 形状对齐；测试用同形状的桩替换，不引网络。 */
export type ContinuityRepairDispatchInvoke = (
  path: string,
  init: { method?: string; json?: unknown },
) => Promise<unknown>;

/**
 * 按分桶清单复用既有生成路由派发生成（设计 D-04）。
 *
 * 每桶一次批量提交；单桶失败不阻断其余桶（一个模型没配不该挡住另一类修复）。
 * 返回成功/失败的桶清单，面板用它把「派发了几项、失败了几桶」折算成报告文案。
 * 派发统一带 `confirmed: true`——用户已经在修复计划确认框里统一确认过这次生成。
 */
export async function dispatchContinuityRepairGenerations(
  projectId: string,
  dispatch: ContinuityRepairDispatch,
  invoke: ContinuityRepairDispatchInvoke,
): Promise<{ dispatchedCount: number; failedBuckets: number }> {
  const buckets: Array<{ path: string; init: { method?: string; json?: unknown }; count: number }> =
    [];
  if (dispatch.assetIds.length > 0 || dispatch.derivedAssetIds.length > 0) {
    buckets.push({
      path: `/api/projects/${projectId}/assets/generate`,
      init: {
        method: "POST",
        json: {
          assetIds: dispatch.assetIds,
          derivedAssetIds: dispatch.derivedAssetIds,
          promptMode: "regenerate",
          confirmed: true,
        },
      },
      count: dispatch.assetIds.length + dispatch.derivedAssetIds.length,
    });
  }
  if (dispatch.storyboardIds.length > 0) {
    buckets.push({
      path: `/api/projects/${projectId}/storyboards/generate`,
      init: {
        method: "POST",
        json: { storyboardIds: dispatch.storyboardIds, promptMode: "regenerate", confirmed: true },
      },
      count: dispatch.storyboardIds.length,
    });
  }
  if (dispatch.trackIds.length > 0) {
    buckets.push({
      path: `/api/projects/${projectId}/tracks/generate`,
      init: { method: "POST", json: { trackIds: dispatch.trackIds, confirmed: true } },
      count: dispatch.trackIds.length,
    });
  }
  let dispatchedCount = 0;
  let failedBuckets = 0;
  for (const bucket of buckets) {
    try {
      await invoke(bucket.path, bucket.init);
      dispatchedCount += bucket.count;
    } catch {
      failedBuckets += 1;
    }
  }
  return { dispatchedCount, failedBuckets };
}

/** 自动修复执行结果的投影：报告拼装只需要这几个计数。 */
export type ContinuityRepairExecutionSummary = {
  freeActionResults: { kind: string; characterAssetId: string; reused: boolean }[];
  failures: { characterAssetId: string; code: string; message: string }[];
  plan: { manualItems: unknown[] };
};

/** 报告文案需要的字典切片；收窄成三把 key，测试不用备齐整本字典。 */
export type ContinuityRepairReportText = {
  continuityAutoRepairReportOk: string;
  continuityAutoRepairReportFailures: string;
};

/**
 * 把执行结果折算成一条报告文案：成功计数一行，结构修复失败与派发失败各追一行。
 *
 * 抽成纯函数是为了让「修了几项 / 派发了几项 / 败了几项」的口径有单一测试点；
 * 面板只负责把它写进状态并渲染。
 */
export function buildContinuityRepairReport(
  execution: ContinuityRepairExecutionSummary,
  dispatchResult: { dispatchedCount: number; failedBuckets: number },
  text: ContinuityRepairReportText,
): string {
  const lines = [
    interpolateMessage(text.continuityAutoRepairReportOk, {
      freeCount: execution.freeActionResults.length,
      generationCount: dispatchResult.dispatchedCount,
      manualCount: execution.plan.manualItems.length,
    }),
  ];
  if (execution.failures.length > 0) {
    lines.push(
      interpolateMessage(text.continuityAutoRepairReportFailures, {
        count: execution.failures.length,
      }),
    );
  }
  if (dispatchResult.failedBuckets > 0) {
    lines.push(
      interpolateMessage(text.continuityAutoRepairReportFailures, {
        count: dispatchResult.failedBuckets,
      }),
    );
  }
  return lines.join(" ");
}
