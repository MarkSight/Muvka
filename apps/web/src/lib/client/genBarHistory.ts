/**
 * 提示词预设与按目标类型分开的历史记录，只存在浏览器本地。
 *
 * 没有服务端表——预设与历史是本地便利功能，换浏览器就没了。历史是滚动窗口，只在生成成功或采纳之后写入，
 * 并做相邻去重：与最新一条相同就不再写入。
 */

import type { PromptTargetKind } from "@markartland/shared";

/** 每个目标类型保留的历史条数上限，单位：条。 */
export const PROMPT_HISTORY_WINDOW = 20;

/** localStorage 键前缀：预设按项目存一份，历史再按目标类型分。 */
const PRESET_PREFIX = "mal:preset:";
const HISTORY_PREFIX = "mal:prompthistory:";

/** 一条预设：名字唯一，同名保存等于覆盖；`text` 是提示词原文。 */
export interface PromptPreset {
  name: string;
  text: string;
}

/** 预设的 localStorage 键；按项目隔离。 */
function presetKey(projectId: string): string {
  return `${PRESET_PREFIX}${projectId}`;
}

/** 历史的 localStorage 键；按项目加目标类型隔离，同类型的提示词共用一份历史。 */
function historyKey(projectId: string, targetKind: PromptTargetKind): string {
  return `${HISTORY_PREFIX}${projectId}:${targetKind}`;
}

/** 解析 JSON；键不存在或内容损坏时返回 `fallback`，调用方不用自己 try。 */
function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * 读当前项目的预设列表。
 *
 * 非浏览器环境、键不存在、JSON 损坏都返回空数组；形状不对的项（手改过或旧数据）逐条过滤掉，不抛错。
 * `slice(0, 100)` 是读取侧的保险上限，防止被改过的 localStorage 撑爆列表，写入侧不设这个限制。
 */
export function listPresets(projectId: string): PromptPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const arr = safeParse<unknown[]>(window.localStorage.getItem(presetKey(projectId)), []);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (item): item is PromptPreset =>
          !!item &&
          typeof item === "object" &&
          typeof (item as PromptPreset).name === "string" &&
          typeof (item as PromptPreset).text === "string",
      )
      .slice(0, 100);
  } catch {
    return [];
  }
}

/**
 * 保存一条预设：同名先移除再加，等于覆盖；名字 trim 后为空则忽略。
 *
 * 写入失败（配额不足、隐私模式）静默跳过——预设是便利功能，不因为存不下就打断用户。
 */
export function savePreset(projectId: string, name: string, text: string): void {
  if (typeof window === "undefined") return;
  const trimmedName = name.trim();
  if (!trimmedName) return;
  try {
    const existing = listPresets(projectId);
    const next = [
      ...existing.filter((item) => item.name !== trimmedName),
      { name: trimmedName, text },
    ];
    window.localStorage.setItem(presetKey(projectId), JSON.stringify(next));
  } catch {
    // 存不下就算了。
  }
}

/** 按名字删除预设；没有同名项时原样写回。写入失败静默。 */
export function deletePreset(projectId: string, name: string): void {
  if (typeof window === "undefined") return;
  try {
    const existing = listPresets(projectId);
    const next = existing.filter((item) => item.name !== name);
    window.localStorage.setItem(presetKey(projectId), JSON.stringify(next));
  } catch {
    // 存不下就算了。
  }
}

/**
 * 读某个目标类型的历史，新的在前，最多 `PROMPT_HISTORY_WINDOW` 条。
 *
 * 非浏览器环境、JSON 损坏都返回空数组；非字符串与全空白项逐条过滤掉，不抛错。
 */
export function listHistory(projectId: string, targetKind: PromptTargetKind): string[] {
  if (typeof window === "undefined") return [];
  try {
    const arr = safeParse<unknown[]>(
      window.localStorage.getItem(historyKey(projectId, targetKind)),
      [],
    );
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, PROMPT_HISTORY_WINDOW);
  } catch {
    return [];
  }
}

/**
 * 记一条历史：trim 后为空就忽略，与最新一条相同也跳过（相邻去重），其余插到最前并截到窗口大小。
 *
 * 调用方只在生成成功或采纳之后调用，失败与取消不写。写入失败静默。
 */
export function pushHistory(projectId: string, targetKind: PromptTargetKind, text: string): void {
  if (typeof window === "undefined") return;
  const trimmed = (text ?? "").trim();
  if (!trimmed) return;
  try {
    const existing = listHistory(projectId, targetKind);
    if (existing.length > 0 && existing[0] === trimmed) return;
    const next = [trimmed, ...existing].slice(0, PROMPT_HISTORY_WINDOW);
    window.localStorage.setItem(historyKey(projectId, targetKind), JSON.stringify(next));
  } catch {
    // 存不下就算了。
  }
}
