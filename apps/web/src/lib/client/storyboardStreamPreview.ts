/**
 * 分镜表实时流的条目格式化：把 worker 推来的分镜行变成「标题 + 正文」两段纯文本。
 *
 * 数据通道：`storyboard:` 流的 `item` 事件 → 本模块 → 分镜表面板逐条展示。
 * 边界：不订阅流、不发请求；订阅与按前缀筛选归 production 页的 `useGenerationStream`。
 * 流的实时语义（`started → delta/item → done | error`、断线重连由服务端补发快照）归
 * `generationStream`；这里只做展示映射，分镜表数据以数据库为准。
 */

/** 流条目的预览形态；两段都是纯文本，不保证语义完整。 */
export interface StoryboardStreamPreview {
  /** 有场景号或序号时用「场景-序号」，否则用 `#流水号`（从 1 起）。 */
  title: string;
  /** 正文，取第一个有内容的提示词类字段。 */
  body: string;
}

/**
 * 把流里的一个条目转成预览文本。
 *
 * 条目形状不可控（worker 逐步推送，字段可能只到一半）：非对象原样转字符串，字段都认不出时
 * 正文回落 `JSON.stringify` 原文，宁可显示原始 JSON 也不丢数据。`index` 只在拿不到场景号与
 * 序号时当兜底标题用（从 0 起，展示时加 1）。
 */
export function formatStoryboardStreamItem(item: unknown, index: number): StoryboardStreamPreview {
  if (!item || typeof item !== "object") {
    return { title: `#${index + 1}`, body: String(item ?? "") };
  }
  const row = item as Record<string, unknown>;
  const sceneNo = text(row.sceneNo);
  const order =
    typeof row.order === "number" && Number.isFinite(row.order) ? String(row.order + 1) : "";
  const title = [sceneNo, order].filter(Boolean).join("-") || `#${index + 1}`;
  const body =
    firstText(
      row.visualPrompt,
      row.videoDescription,
      row.characterAction,
      row.scene,
      row.subtitle,
    ) || JSON.stringify(item);
  return { title, body };
}

/** 取第一个非空文本；全空时返回空串，由调用方决定兜底。 */
function firstText(...values: unknown[]): string {
  for (const value of values) {
    const str = text(value);
    if (str) return str;
  }
  return "";
}

/** 只接受字符串并去掉首尾空白；其他类型（数字、布尔、对象）一律归空串，不当正文用。 */
function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
