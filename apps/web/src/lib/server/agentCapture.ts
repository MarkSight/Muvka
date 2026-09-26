/**
 * 推断捕获到的剧集级文档（如 `<scriptPlan>`）究竟属于哪一集。
 *
 * 数据通道：agent 输出的标签属性 / 用户原话 / 制作页当前选中集 → {@link inferEpisodeCaptureRef} → 捕获写库。
 * 边界：只做归属推断，返回的是引用片段而不是数据库 id；创建或查找剧集行由调用方负责。
 * 不变量：推断不出时返回空对象让调用方继续兜底，不得在这里猜一集——猜错会把计划写进别的 EP。
 */

import { parseEpisodeNumber } from "@markartland/shared";

/** 剧集归属引用：给 `scriptEpisodeId` 就直接用；给 `episode` 则由调用方按 EP 号解析。 */
export interface EpisodeCaptureRef extends Record<string, unknown> {
  scriptEpisodeId?: string;
  episode?: number;
}

/**
 * 按可信度从高到低决定捕获文档归属的剧集：
 *
 *   1. 标签上的 `scriptEpisodeId` / `episode` / `name` 属性（agent 自己声明了目标）；
 *   2. 用户原话里的集数（「做 EP3 的导演计划」）；
 *   3. 用户当前在制作页选中的那一集。
 *
 * 三条都不成立时返回空对象，由调用方兜底——旧实现会退回「最近更新的一集」，
 * 结果标签没带集数时计划被静默写进错误的 EP。
 */
export function inferEpisodeCaptureRef(
  attrs: Record<string, string>,
  userText?: string,
  surfaceScriptEpisodeId?: string,
): EpisodeCaptureRef {
  const scriptEpisodeId = attrs.scriptEpisodeId?.trim();
  if (scriptEpisodeId) return { scriptEpisodeId };

  const attrEpisode = positiveInteger(attrs.episode) ?? parseEpisodeNumber(attrs.name ?? "");
  if (attrEpisode !== null && attrEpisode !== undefined) return { episode: attrEpisode };

  const userEpisode = lastEpisodeNumber(userText ?? "");
  if (userEpisode) return { episode: userEpisode };

  const surface = surfaceScriptEpisodeId?.trim();
  return surface ? { scriptEpisodeId: surface } : {};
}

/** 把标签属性解析成正整数集数；空串、小数、0 与负数都返回 undefined。 */
function positiveInteger(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** 取用户原话里最后出现的集数（EP3 / 第 3 集 / 第 3 话），一段话里提多集时以最后一次为准。 */
function lastEpisodeNumber(text: string): number | null {
  let found: number | null = null;
  const pattern = /EP\s*(\d{1,4})|第\s*(\d{1,4})\s*[集话話]/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) found = n;
  }
  return found;
}
