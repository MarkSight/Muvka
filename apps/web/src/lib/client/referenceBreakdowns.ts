/**
 * 参考片拉片与分镜参考建议的客户端数据 owner（D-807）：
 * 查询 key 工厂、API 请求封装、轮询判定与类型映射。
 *
 * 数据通道：拉片页面 / 制作页分镜表组件 → 本模块 → `api` / `requestJson` →
 * `/api/projects/[projectId]/breakdowns/**` 与 `storyboard-suggestions/**`。
 * 边界：只做请求与形状声明；不写库、不碰宿主路径、不解析服务端模型凭证。
 * 轮询规则：在 state 为 queued/running 或 dialogue.state 为 pending 时每 2000 ms 重取，
 * 其余终态停止轮询，终态失效由任务刷新链触发。
 */

import { api } from "@/lib/api";
import type { BreakdownParams } from "@muvka/shared";

/** 分镜参考建议中可单独处理的字段。 */
export type SuggestionField = "shotSize" | "cameraMovement" | "durationSec";

// ── Query Keys ─────────────────────────────────────────────────────────────

/** 项目内拉片列表的 query key。 */
export function breakdownsQueryKey(projectId: string) {
  return ["breakdowns", projectId] as const;
}

/** 单次拉片详情与镜头的 query key。 */
export function breakdownQueryKey(projectId: string, breakdownId: string) {
  return ["breakdown", projectId, breakdownId] as const;
}

/** 剧集分镜上待处理参考建议的 query key。 */
export function storyboardSuggestionsQueryKey(projectId: string, scriptEpisodeId: string) {
  return ["storyboard-suggestions", projectId, scriptEpisodeId] as const;
}

// ── 类型声明 ─────────────────────────────────────────────────────────────────

/** 列表卡片摘要。 */
export interface BreakdownSummaryItem {
  id: string;
  title: string;
  sourceMediaVersionId: string;
  state: string;
  phase: string;
  visionState: string;
  dialogueState: string;
  durationMs: number | null;
  shotCount: number;
  coverKeyframeUrl: string | null;
  sourceUrl: string;
  failureCode: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 报告详情。 */
export interface BreakdownDetail {
  id: string;
  projectId: string;
  sourceMediaVersionId: string;
  title: string;
  params: Record<string, unknown>;
  sourceFacts: {
    durationMs?: number;
    width?: number;
    height?: number;
    fps?: number;
    hasAudio?: boolean;
  } | null;
  state: string;
  phase: string;
  progress: {
    segmentsDone?: number;
    segmentsTotal?: number;
    shotsDone?: number;
    shotsTotal?: number;
    done?: number;
    total?: number;
  };
  rhythm: {
    shotCount?: number;
    meanShotMs?: number;
    medianShotMs?: number;
    cutsPerMinute?: number;
    summary?: string;
    notes?: string;
  } | null;
  visionState: string;
  visionModelRef: string | null;
  dialogue: {
    state: string;
    reason?: string;
    linesCount?: number;
  };
  taskId: string | null;
  failureCode: string | null;
  createdAt: number;
  updatedAt: number;
  sourceUrl: string;
}

/** 镜头视图项。 */
export interface BreakdownShotItem {
  id: string;
  breakdownId: string;
  projectId: string;
  ord: number;
  startMs: number;
  endMs: number;
  cutScore: number | null;
  keyframeUrl: string | null;
  visionState: string;
  vision: {
    shotSize?: string;
    cameraMovement?: string;
    action?: string;
    notes?: string;
  } | null;
  dialogueLines: {
    startMs: number;
    endMs: number;
    text: string;
  }[];
  createdAt: number;
  updatedAt: number;
}

/** 待处理建议视图项。 */
export interface PendingSuggestionItem {
  id: string;
  storyboardId: string;
  breakdownId: string;
  breakdownTitle: string;
  shotId: string;
  keyframeUrl: string | null;
  suggested: Record<string, unknown>;
  baseline: Record<string, unknown>;
  current: Record<string, unknown>;
  fieldStates: Record<string, string>;
}

/** 创建拉片输入。 */
export interface CreateBreakdownInput {
  sourceMediaVersionId: string;
  title?: string;
  params?: Partial<BreakdownParams>;
}

/** 应用到分镜输入。 */
export interface ApplyBreakdownInput {
  scriptEpisodeId: string;
  mapping: { shotId: string; storyboardId: string }[];
  fields: SuggestionField[];
}

/** 批量采纳 / 忽略建议输入。 */
export interface ResolveSuggestionsInput {
  items: {
    suggestionId: string;
    adopt: SuggestionField[];
    dismiss: SuggestionField[];
  }[];
}

// ── 轮询辅助 ─────────────────────────────────────────────────────────────────

/**
 * 是否处于拉片或台词识别进行中状态。
 * 画面处于 queued / running 或台词识别处于 pending 时需要轮询。
 */
export function isBreakdownPolling(
  breakdown: { state?: string; dialogue?: { state?: string } } | null | undefined,
): boolean {
  if (!breakdown) return false;
  return (
    breakdown.state === "queued" ||
    breakdown.state === "running" ||
    breakdown.dialogue?.state === "pending"
  );
}

/**
 * react-query 的 refetchInterval：在需要轮询时返回 2000 ms，否则停止轮询（false）。
 */
export function breakdownPollingInterval(
  breakdown: { state?: string; dialogue?: { state?: string } } | null | undefined,
): number | false {
  return isBreakdownPolling(breakdown) ? 2000 : false;
}

// ── API 请求方法 ─────────────────────────────────────────────────────────────

/** 列出项目内的拉片摘要。 */
export async function listReferenceBreakdowns(projectId: string): Promise<BreakdownSummaryItem[]> {
  const res = await api<{ breakdowns: BreakdownSummaryItem[] }>(
    `/api/projects/${projectId}/breakdowns`,
  );
  return res.breakdowns;
}

/** 读取单次拉片的报告与镜头列表。 */
export async function getBreakdown(
  projectId: string,
  breakdownId: string,
): Promise<{ breakdown: BreakdownDetail; shots: BreakdownShotItem[] }> {
  return api<{ breakdown: BreakdownDetail; shots: BreakdownShotItem[] }>(
    `/api/projects/${projectId}/breakdowns/${breakdownId}`,
  );
}

/** 新建一次拉片并排入画面任务。 */
export async function createBreakdown(
  projectId: string,
  input: CreateBreakdownInput,
): Promise<{ breakdown: BreakdownDetail; taskId: string }> {
  return api<{ breakdown: BreakdownDetail; taskId: string }>(
    `/api/projects/${projectId}/breakdowns`,
    {
      json: input,
    },
  );
}

/** 删除一次拉片及其全部镜头与待处理建议。 */
export async function deleteBreakdown(
  projectId: string,
  breakdownId: string,
): Promise<{ deleted: boolean }> {
  return api<{ deleted: boolean }>(`/api/projects/${projectId}/breakdowns/${breakdownId}`, {
    method: "DELETE",
  });
}

/** 继续失败或取消的拉片任务。 */
export async function resumeBreakdown(
  projectId: string,
  breakdownId: string,
): Promise<{ taskId: string }> {
  return api<{ taskId: string }>(`/api/projects/${projectId}/breakdowns/${breakdownId}/resume`, {
    method: "POST",
  });
}

/** 触发或重试台词识别任务。 */
export async function retryBreakdownDialogue(
  projectId: string,
  breakdownId: string,
): Promise<{ taskId: string }> {
  return api<{ taskId: string }>(`/api/projects/${projectId}/breakdowns/${breakdownId}/dialogue`, {
    method: "POST",
  });
}

/** 把拉片镜头建议应用到剧集分镜。 */
export async function applyBreakdown(
  projectId: string,
  breakdownId: string,
  input: ApplyBreakdownInput,
): Promise<{ created: number; superseded: number; skipped: number }> {
  return api<{ created: number; superseded: number; skipped: number }>(
    `/api/projects/${projectId}/breakdowns/${breakdownId}/apply`,
    {
      json: input,
    },
  );
}

/** 读指定剧集上全部分镜的待处理参考建议。 */
export async function listStoryboardSuggestions(
  projectId: string,
  scriptEpisodeId: string,
): Promise<PendingSuggestionItem[]> {
  const res = await api<{ suggestions: PendingSuggestionItem[] }>(
    `/api/projects/${projectId}/storyboard-suggestions?scriptEpisodeId=${encodeURIComponent(scriptEpisodeId)}`,
  );
  return res.suggestions;
}

/** 批量采纳或忽略分镜参考建议。 */
export async function resolveStoryboardSuggestions(
  projectId: string,
  input: ResolveSuggestionsInput,
): Promise<{ results: { suggestionId: string; previous: unknown }[] }> {
  return api<{ results: { suggestionId: string; previous: unknown }[] }>(
    `/api/projects/${projectId}/storyboard-suggestions/resolve`,
    {
      json: input,
    },
  );
}

/** 撤销已采纳的参考建议字段。 */
export async function revertStoryboardSuggestion(
  projectId: string,
  suggestionId: string,
  fields: SuggestionField[],
): Promise<{ suggestion: unknown }> {
  return api<{ suggestion: unknown }>(
    `/api/projects/${projectId}/storyboard-suggestions/${suggestionId}/revert`,
    {
      json: { fields },
    },
  );
}
