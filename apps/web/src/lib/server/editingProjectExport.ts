/**
 * 把交付时间线快照投影成 FCPXML 1.9 剪辑工程文件，供专业剪辑软件导入。
 *
 * 数据流：`deliveryTimeline` 的快照 + 注入的 `MediaResolver` → 本模块 → 路由写文件。
 * 边界：纯投影，不碰文件系统（媒体是否可读由注入的 resolver 决定）；不写盘，
 * 写盘前提由 `assertEditingProjectWritable` 守。
 * 失败语义：`missing` 非空即没有产出 XML，调用方不得写文件；这条错误只在这里表达，
 * 不用 null 或异常同时表示。
 * 单位：时间入口是 ms（`inMs`/`outMs`/`durationMs`），XML 里一律换成有理数秒。
 */

import { pathToFileURL } from "node:url";
import { type MuvkaDb, materializeForProvider, mediaCandidates } from "@muvka/db";
import { aspectPixels } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { DELIVERY_FPS, deliveryProfileForAspect } from "./deliveryProfiles";
import type { DeliveryTimelineItem, DeliveryTimelineSnapshot } from "./deliveryTimeline";
import { isMissingLocalFile } from "./storage";

/**
 * 唯一支持的剪辑工程格式（FCPXML 1.9，专业剪辑软件普遍可导入）。
 * 不做成配置项：在第二个目标格式有真实消费方之前，多格式支持属于多余设计。
 */
export const EDITING_PROJECT_FORMAT_VERSION = "fcpxml-1.9" as const;

/** 转场时长缺省值，单位 ms；条目没写 `durationMs` 或值不合法时用它。 */
const EDITING_PROJECT_TRANSITION_DEFAULT_DURATION_MS = 1000;

/** 一条无法解析到本地文件的条目；`reason` 是稳定原因 code（如 `media_file_missing`）。 */
export interface EditingProjectMissingEntry {
  itemId: string;
  reason: string;
}

/** 一种未能映射进 FCPXML 的时间线条目属性；目前只有 `overlay`。 */
export interface EditingProjectUnmappedEntry {
  itemId: string;
  field: string;
}

/** 投影结果：XML 与两类问题列表，成功失败看 `missing` 是否为空。 */
export interface EditingProjectResult {
  /** 只有 `missing` 为空时才有内容。 */
  xml: string;
  /** 非空即表示没有产出 XML，调用方不得写文件。 */
  missing: EditingProjectMissingEntry[];
  /** 仅作提示，不影响是否写出文件。 */
  unmapped: EditingProjectUnmappedEntry[];
}

/** 媒体解析结果：成功给宿主文件系统路径，失败给稳定原因字符串。 */
export type MediaResolution = { ok: true; filePath: string } | { ok: false; reason: string };

/** 由调用方注入的媒体解析器，把时间线条目映射到本地可读文件。 */
export type MediaResolver = (item: DeliveryTimelineItem) => MediaResolution;

/** 转义 XML 文本节点与属性值里的五个预定义实体。 */
function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 毫秒转 FCPXML 的有理数秒，负数钳到 0，小数四舍五入。 */
function toFrame(ms: number, fps: number): number {
  return Math.max(0, Math.round((ms * fps) / 1000));
}

/**
 * 自由格式 `subtitle` JSON 的读取约定（上游 schema 是 `Record<string, unknown>`，没有固定形状）：
 * `text` 是字符串时就是字幕文本；有内容但没有可用 `text` 字符串时，退而用整个 JSON 当字幕，
 * 而不是把这条非空的字幕意图悄悄丢掉。
 */
function subtitleCaptionText(subtitle: Record<string, unknown>): string {
  const text = subtitle.text;
  return typeof text === "string" ? text : JSON.stringify(subtitle);
}

/** 转场名取 `kind`；缺失或空白时用 `cross_dissolve`，不写空名字属性。 */
function transitionName(transition: Record<string, unknown>): string {
  const kind = transition.kind;
  return typeof kind === "string" && kind.trim() ? kind : "cross_dissolve";
}

/** 转场时长取 `durationMs`（单位 ms）；缺失、非有限或非正数时用默认 1000。 */
function transitionDurationMs(transition: Record<string, unknown>): number {
  const durationMs = transition.durationMs;
  return typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
    ? durationMs
    : EDITING_PROJECT_TRANSITION_DEFAULT_DURATION_MS;
}

/** 已解析到本地文件的条目，外加按顺序算好的时间位置。 */
interface ResolvedClip {
  item: DeliveryTimelineItem;
  filePath: string;
  resourceId: string;
  offset: number;
  start: number;
  frames: number;
}

/**
 * 生成 spine 片段：`transition` 非空才写转场节点，空对象即硬切（C-D4）；
 * 字幕非空时挂 caption（C-D5）；overlay 非空只记进 `unmapped`，刻意不映射（C-D6）。
 */
function buildSpineXml(
  clips: ResolvedClip[],
  fps: number,
  locale: string,
  unmapped: EditingProjectUnmappedEntry[],
): string {
  const parts: string[] = [];
  for (const clip of clips) {
    const { item } = clip;
    const transition = item.transition as Record<string, unknown>;
    const subtitle = item.subtitle as Record<string, unknown>;
    const overlay = item.overlay as Record<string, unknown>;

    if (Object.keys(transition).length > 0) {
      parts.push(
        `      <transition name="${escapeXmlText(transitionName(transition))}" offset="${clip.offset}/${fps}s" duration="${Math.min(clip.frames, Math.max(1, toFrame(transitionDurationMs(transition), fps)))}/${fps}s"/>`,
      );
    }

    const captionXml =
      Object.keys(subtitle).length > 0
        ? `\n        <caption lane="1" offset="${clip.start}/${fps}s" duration="${clip.frames}/${fps}s" role="Subtitles?captionFormat=ITT.${escapeXmlText(locale || "en")}"><text><text-style>${escapeXmlText(subtitleCaptionText(subtitle))}</text-style></text></caption>`
        : "";

    parts.push(
      `      <asset-clip ref="${clip.resourceId}" offset="${clip.offset}/${fps}s" start="${clip.start}/${fps}s" duration="${clip.frames}/${fps}s" name="clip-${item.clipOrder}">${captionXml}\n      </asset-clip>`,
    );

    if (Object.keys(overlay).length > 0) {
      unmapped.push({ itemId: item.id, field: "overlay" });
    }
  }
  return parts.join("\n");
}

/**
 * 素材 URL 放在 FCPXML 1.9 的原始媒体子节点内，由导入端读取完整源文件时长。
 */
function buildResourcesXml(
  clips: ResolvedClip[],
  fps: number,
  size: { width: number; height: number },
): string {
  const assets = clips
    .map(
      (clip) =>
        `    <asset id="${clip.resourceId}" name="clip-${clip.item.clipOrder}" start="0s" hasVideo="1" format="r1"><media-rep kind="original-media" src="${escapeXmlText(pathToFileURL(clip.filePath).href)}"/></asset>`,
    )
    .join("\n");
  return `    <format id="r1" width="${size.width}" height="${size.height}" frameDuration="1/${fps}s"/>\n${assets}`;
}

/**
 * C-1：把交付时间线快照投影成剪辑工程 XML 的纯函数。媒体解析由注入的 `mediaResolver` 完成，
 * 本函数不碰文件系统。
 *
 * 成功与失败只靠 `missing.length` 表达：非空表示没有产出 `xml`（C-D2/C-D3），
 * 调用方不得写任何文件；不用 null，也不靠抛错。
 */
export function buildEditingProject(
  timelineSnapshot: DeliveryTimelineSnapshot,
  mediaResolver: MediaResolver,
): EditingProjectResult {
  // 时间线未完成时直接拒绝导出（C-D3），不产出半截文件。
  if (timelineSnapshot.effectiveStatus !== "succeeded") {
    return {
      xml: "",
      missing: [{ itemId: "*", reason: "timeline_not_completed" }],
      unmapped: [],
    };
  }

  const orderedItems = [...timelineSnapshot.items].sort((a, b) => a.order - b.order);

  // 逐条解析，全部成功才继续；缺媒体时整份拒绝（C-D2），不列半份素材。
  const missing: EditingProjectMissingEntry[] = [];
  const resolved: { item: DeliveryTimelineItem; filePath: string }[] = [];
  for (const item of orderedItems) {
    const resolution = mediaResolver(item);
    if (!resolution.ok) {
      missing.push({ itemId: item.id, reason: resolution.reason });
      continue;
    }
    resolved.push({ item, filePath: resolution.filePath });
  }

  if (missing.length > 0) {
    return { xml: "", missing, unmapped: [] };
  }

  // 片段在序列里首尾相接：每个片段的起点等于前面所有片段时长之和。
  const profile = deliveryProfileForAspect(timelineSnapshot.timeline.aspectRatio);
  const size = profile?.resolution ?? aspectPixels(timelineSnapshot.timeline.aspectRatio, "1080p");
  if (!size) {
    return {
      xml: "",
      missing: [{ itemId: "*", reason: "delivery_profile_unknown" }],
      unmapped: [],
    };
  }
  const fps = DELIVERY_FPS.value;
  let cursor = 0;
  const clips: ResolvedClip[] = resolved.map(({ item, filePath }, index) => {
    const start = toFrame(item.inMs, fps);
    const frames = Math.max(1, toFrame(item.outMs, fps) - start);
    const clip = { item, filePath, resourceId: `r${index + 2}`, offset: cursor, start, frames };
    cursor += frames;
    return clip;
  });

  const unmapped: EditingProjectUnmappedEntry[] = [];
  const resourcesXml = buildResourcesXml(clips, fps, size);
  const spineXml = buildSpineXml(clips, fps, timelineSnapshot.timeline.locale, unmapped);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
${resourcesXml}
  </resources>
  <library>
    <event name="Muvka Export">
      <project name="${escapeXmlText(timelineSnapshot.timeline.timelineKey)}">
        <sequence format="r1" duration="${cursor}/${fps}s" tcStart="0s" tcFormat="NDF">
          <spine>
${spineXml}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

  return { xml, missing: [], unmapped };
}

/**
 * C-D2：真实 `MediaResolver`，以 `media_candidates` 与本地对象存储的自愈状态为准。
 * 候选行不存在、未被选中，或 `filePath` 已被自愈标记为文件缺失（C-D2）都返回 `ok: false`，
 * 此时调用方不得写文件。成功时返回宿主文件系统路径，供写入 XML 的 `src` 属性。
 */
export function createLocalMediaResolver(db: MuvkaDb): MediaResolver {
  return (item: DeliveryTimelineItem): MediaResolution => {
    const candidate = db
      .select({ filePath: mediaCandidates.filePath, selected: mediaCandidates.selected })
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, item.selectedCompositeId))
      .get();

    if (!candidate) return { ok: false, reason: "media_candidate_not_found" };
    if (!candidate.selected) return { ok: false, reason: "media_candidate_not_selected" };
    if (!candidate.filePath || isMissingLocalFile(candidate.filePath)) {
      return { ok: false, reason: "media_file_missing" };
    }
    return { ok: true, filePath: materializeForProvider(candidate.filePath) };
  };
}

/**
 * 守写盘侧的 C-D2：`missing` 非空时调用方必须拒绝写剪辑工程文件。
 * 这里抛错而不是返回布尔值，把「忘了检查 missing」变成立刻可见的失败。
 */
export function assertEditingProjectWritable(result: EditingProjectResult): void {
  if (result.missing.length > 0) {
    throw new Error(
      `editing_project_export_missing_media: ${result.missing.map((entry) => entry.itemId).join(", ")}`,
    );
  }
}
