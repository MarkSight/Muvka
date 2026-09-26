/**
 * 提示词生成入口的统一 HTTP 响应形状：成功回标准的任务提交结构，失败把
 * `PromptGenerationError` 映射成稳定错误码与状态码。
 *
 * 数据通道：route → 本模块 → `enqueueObjectPromptGeneration`（真正入队方）。
 * 边界：本模块不解析目标对象、不判项目归属、不写库；LLM 调用与保存语义都在
 * `promptGeneration.ts`，这里只是它的 HTTP 适配层。
 * 历史：2026-06-22 前，单对象 `prompt` 子路由各写一套响应且完全不捕获错误，
 * `PromptGenerationError` 变成不透明的 500，成功体又缺标准任务计数；
 * 见 docs/fixlog/20260622-单对象提示词入口与依赖闭包统一.md。
 */
import type { MarkArtLandDb } from "@markartland/db";
import type { TaskCenter } from "@markartland/tasks";
import { NextResponse } from "next/server";
import { PromptGenerationError, enqueueObjectPromptGeneration } from "./promptGeneration";
import { singleTaskSubmission } from "./taskSubmission";

/**
 * 从提示词生成错误里带出来的结构化审核信息，前端据此高亮被拦截的片段。
 *
 * 只有失败层真的提供了字段时才有值：仓库内目前没有写入方，常见路径拿到
 * `null`，响应退化为通用的 `{error, message}`，由前端展示改写重试入口。
 *
 * @see docs/designs/2026-08-12-提示词可控编辑与增强.md（D-024）
 */
export interface ModerationDetail {
  /** 命中片段的字符区间，下标相对被审核文本，左闭右开 `[start, end)`；缺省表示服务端无法定位。 */
  flaggedSpans?: { start: number; end: number }[];
  /** 已知触发类别，例如「疑似暴力/敏感词类」；拿不到 `flaggedSpans` 时给出，值原样透传给前端。 */
  moderationCategory?: string;
}

/**
 * 从错误对象上鸭子类型地取审核字段，取不到返回 `null`。
 *
 * 用鸭子类型而不是 instanceof，是为了让后续任何一层的错误（provider、审核层）都能挂上这两个字段；
 * 两个字段都缺时按 `null` 处理，调用方不追加任何额外字段。
 */
export function extractModerationDetail(error: unknown): ModerationDetail | null {
  if (!error || typeof error !== "object") return null;
  const rec = error as Record<string, unknown>;
  const spans = Array.isArray(rec.flaggedSpans)
    ? (rec.flaggedSpans as ModerationDetail["flaggedSpans"])
    : undefined;
  const category =
    typeof rec.moderationCategory === "string" && rec.moderationCategory.trim()
      ? (rec.moderationCategory as string)
      : undefined;
  if (!spans && !category) return null;
  return {
    ...(spans ? { flaggedSpans: spans } : {}),
    ...(category ? { moderationCategory: category } : {}),
  };
}

/**
 * 所有提示词生成入口共用的响应函数：入队一个对象的提示词生成任务并回答。
 *
 * `POST /prompts/generate` 是正式入口，三个按对象分的 `prompt` 子路由是留给既有客户端的薄适配。
 * 失败语义（`PromptGenerationError.code` → HTTP 状态）：
 * - `prompt_target_not_found`（目标对象不存在）→ 404；
 * - `prompt_changed`（对象已被别处改过）与 `prompt_regenerate_confirmation_required`（已有提示词）
 *   → 409，客户端应刷新或补确认后重提，不要原样重试；
 * - 其余错误（含非 `PromptGenerationError` 的意外异常，code 记 `prompt_generation_failed`）→ 400。
 *
 * 成功体由 `singleTaskSubmission` 生成，必带 `taskId` / `state` / `reused` 与标准任务计数；
 * 错误体是 `{error, message}`，拿得到审核信息时追加 `flaggedSpans` / `moderationCategory`。
 * 本函数只包装调用结果：入队、判重与错误抛出都在 `enqueueObjectPromptGeneration` 里。
 */
export function respondToPromptGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  input: unknown,
): NextResponse {
  try {
    return NextResponse.json(
      singleTaskSubmission(enqueueObjectPromptGeneration(db, taskCenter, projectId, input)),
    );
  } catch (error) {
    const code = error instanceof PromptGenerationError ? error.code : "prompt_generation_failed";
    const message = error instanceof Error ? error.message : String(error);
    // 409 的两种码都表示「先刷新/再确认」；其余错误按 400 交给客户端改输入重试。
    const status =
      code === "prompt_target_not_found"
        ? 404
        : code === "prompt_changed" || code === "prompt_regenerate_confirmation_required"
          ? 409
          : 400;
    const moderation = extractModerationDetail(error);
    return NextResponse.json(
      moderation ? { error: code, message, ...moderation } : { error: code, message },
      { status },
    );
  }
}
