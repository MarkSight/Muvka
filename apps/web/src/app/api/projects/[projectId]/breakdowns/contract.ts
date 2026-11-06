/**
 * 拉片路由与分镜参考建议路由的共用契约（D-806 / D-807）：请求体、探测上限、命令失败到 HTTP 的映射与响应投影。
 *
 * 边界：只放形状与纯函数，不碰数据库；`storyboard-suggestions/*` 路由复用这里的请求体与错误映射，
 * 这样「谁拥有稳定错误码到状态码的对应」只有一份。
 * 稳定码来自拉片命令 owner 放在失败结果 `details.code` 的值；没有 `details.code` 的失败退回领域错误码。
 */
import type { DomainFailure } from "@/lib/server/dataObjects/contracts";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { BREAKDOWN_APPLY_MAX_MAPPINGS } from "@/lib/server/dataObjects/referenceBreakdownCommands";
import type {
  BreakdownShotView,
  BreakdownSummary,
  BreakdownView,
  PendingSuggestionView,
} from "@/lib/server/referenceBreakdownView";
import { BreakdownParamsSchema, SuggestionFieldSchema } from "@muvka/shared";
import { z } from "zod";

/** 创建时同步探测的超时，单位 ms（设计 D-807：15 s）。 */
export const BREAKDOWN_PROBE_TIMEOUT_MS = 15_000;

/** 单次批量采纳最多处理的建议条数。 */
export const SUGGESTION_RESOLVE_MAX_ITEMS = 200;

/** 创建拉片：参数只接受已知键，缺省值由命令 owner 按共享 schema 冻结。 */
export const CreateBreakdownBody = z
  .object({
    sourceMediaVersionId: z.string().min(1),
    title: z.string().max(120).optional(),
    params: BreakdownParamsSchema.partial().optional(),
  })
  .strict();

/** 作为参考：镜头到分镜的映射与要建议的字段。 */
export const ApplyBreakdownBody = z
  .object({
    scriptEpisodeId: z.string().min(1),
    mapping: z
      .array(z.object({ shotId: z.string().min(1), storyboardId: z.string().min(1) }).strict())
      .min(1)
      .max(BREAKDOWN_APPLY_MAX_MAPPINGS),
    fields: z.array(SuggestionFieldSchema).min(1).max(3),
  })
  .strict();

const FieldList = z.array(SuggestionFieldSchema).max(3);

/** 批量采纳 / 忽略：同一建议只能出现一次，且每条至少处理一个字段。 */
export const ResolveSuggestionsBody = z
  .object({
    items: z
      .array(
        z
          .object({
            suggestionId: z.string().min(1),
            adopt: FieldList,
            dismiss: FieldList,
          })
          .strict()
          .refine((item) => item.adopt.length + item.dismiss.length > 0),
      )
      .min(1)
      .max(SUGGESTION_RESOLVE_MAX_ITEMS)
      .refine((items) => new Set(items.map((item) => item.suggestionId)).size === items.length),
  })
  .strict();

/** 撤销采纳：至少一个字段。 */
export const RevertSuggestionBody = z.object({ fields: FieldList.min(1) }).strict();

/** 路由对外的错误形状：稳定码加状态码。 */
export interface RouteFailure {
  error: string;
  status: number;
}

/**
 * 把命令失败映射成路由错误。404 一律是资源不存在或不属于本项目；409 是状态冲突；
 * 422 是请求本身合法但内容被拒（非视频、分镜写入 owner 拒绝）；其余按领域码的通用映射。
 */
export function breakdownFailure(failure: DomainFailure): RouteFailure {
  const code = (failure.details as { code?: string } | undefined)?.code;
  switch (code) {
    case "breakdown_not_found":
    case "breakdown_source_not_found":
    case "breakdown_shot_not_found":
      return { error: "not_found", status: 404 };
    case "suggestion_not_found":
      return { error: code, status: 404 };
    case "task_superseded":
    case "breakdown_not_resumable":
    case "breakdown_dialogue_conflict":
    case "suggestion_not_pending":
    case "suggestion_revert_conflict":
    case "suggestion_storyboard_mismatch":
    case "suggestion_shot_mismatch":
      return { error: code, status: 409 };
    case "breakdown_source_not_video":
    case "suggestion_edit_rejected":
      return { error: code, status: 422 };
    case "breakdown_invalid_params":
    case "suggestion_invalid_input":
      return { error: "invalid_input", status: 400 };
    default:
      return { error: code ?? failure.code, status: domainErrorStatus(failure.code) };
  }
}

/** 受控媒体读取 URL；`path` 是 Data Root 相对引用，不是宿主路径。 */
export function projectMediaUrl(projectId: string, ref: string): string {
  return `/api/projects/${projectId}/media?path=${encodeURIComponent(ref)}`;
}

/** 参考片的播放 URL（按媒体版本读取）。 */
export function sourceMediaUrl(mediaVersionId: string): string {
  return `/api/media-versions/${encodeURIComponent(mediaVersionId)}`;
}

/** 列表卡片：摘要去掉代表帧引用，换成 URL。 */
export function toSummaryResponse(projectId: string, summary: BreakdownSummary) {
  const { coverKeyframeRef, ...rest } = summary;
  return {
    ...rest,
    coverKeyframeUrl: coverKeyframeRef ? projectMediaUrl(projectId, coverKeyframeRef) : null,
    sourceUrl: sourceMediaUrl(summary.sourceMediaVersionId),
  };
}

/** 报告：行字段加参考片 URL（行里没有宿主路径，`scanCheckpoint` 已在读模型里去掉）。 */
export function toBreakdownResponse(breakdown: BreakdownView) {
  return { ...breakdown, sourceUrl: sourceMediaUrl(breakdown.sourceMediaVersionId) };
}

/** 镜头：代表帧引用换成 URL。 */
export function toShotResponse(projectId: string, shot: BreakdownShotView) {
  const { keyframeRef, ...rest } = shot;
  return { ...rest, keyframeUrl: keyframeRef ? projectMediaUrl(projectId, keyframeRef) : null };
}

/** 待处理建议：代表帧引用换成 URL。 */
export function toSuggestionResponse(projectId: string, suggestion: PendingSuggestionView) {
  const { keyframeRef, ...rest } = suggestion;
  return { ...rest, keyframeUrl: keyframeRef ? projectMediaUrl(projectId, keyframeRef) : null };
}
