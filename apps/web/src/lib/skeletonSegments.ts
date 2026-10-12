/** 骨架阅读目录的只读投影；正文匹配检查点才展示步骤，人工改写后以当前正文分段。 */
import { z } from "zod";
import { SKELETON_PROGRESS_FORMAT } from "./skeletonProgress";

/** 已保存段的稳定选择键；title 缺省时由界面使用三语阶段名。 */
export interface SkeletonSegment {
  key: string;
  title?: string;
  kind?: string;
  content: string;
}

const checkpointSchema = z.object({
  format: z.literal(SKELETON_PROGRESS_FORMAT),
  completed: z.boolean(),
  steps: z.array(
    z.object({
      key: z.string().min(1),
      kind: z.string().min(1),
      content: z.string(),
      auxiliary: z.boolean().optional(),
      episodes: z
        .array(z.object({ episode: z.number().int().positive(), content: z.string() }))
        .optional(),
    }),
  ),
});

/** 扫描 ATX 标题的原文偏移；代码围栏里的井号是内容，不是目录。 */
function headings(content: string) {
  const result: { start: number; level: number; title: string }[] = [];
  let fence: { marker: string; length: number } | undefined;
  let offset = 0;
  for (const line of content.split(/(?<=\n)/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line);
    const delimiter = marker?.[1];
    if (delimiter) {
      if (!fence) fence = { marker: delimiter.charAt(0), length: delimiter.length };
      else if (
        delimiter.charAt(0) === fence.marker &&
        delimiter.length >= fence.length &&
        !marker?.[2]?.trim()
      )
        fence = undefined;
    } else if (!fence) {
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading?.[1] && heading[2])
        result.push({
          start: offset,
          level: heading[1].length,
          title: heading[2].replace(/\*\*|__/g, ""),
        });
    }
    offset += line.length;
  }
  return result;
}

/** 旧正文与人工编辑后的正文按最外层标题分段；无标题时保留一条，前言不丢。 */
function fromMarkdown(content: string): SkeletonSegment[] {
  if (!content.trim()) return [];
  const all = headings(content);
  const level = Math.min(...all.map((heading) => heading.level));
  const outer = all.filter((heading) => heading.level === level);
  const boundaries = outer.map((heading) => ({ start: heading.start, title: heading.title }));
  const first = boundaries[0];
  if (!first || content.slice(0, first.start).trim()) boundaries.unshift({ start: 0, title: "" });
  else first.start = 0;
  return boundaries.map((boundary, index) => ({
    key: `markdown:${index}`,
    title: boundary.title || undefined,
    content: content.slice(boundary.start, boundaries[index + 1]?.start ?? content.length),
  }));
}

/**
 * 返回保存段目录。未知/无效检查点或正文已被编辑时回到正文，避免显示过期步骤。
 * 完成后的正文只含总览与分集，但匹配时仍允许查阅已保存的来源分析与规划。
 */
export function skeletonSegments(
  content: string,
  structured?: Record<string, unknown>,
): SkeletonSegment[] {
  if (!content.trim()) return [];
  const parsed = checkpointSchema.safeParse(structured?.skeletonGeneration);
  if (!parsed.success) return fromMarkdown(content);
  const checkpoint = parsed.data;
  if (new Set(checkpoint.steps.map((step) => step.key)).size !== checkpoint.steps.length)
    return fromMarkdown(content);
  const steps = checkpoint.steps.filter((step) => !step.auxiliary);
  const episodes = steps
    .flatMap((step) => step.episodes ?? [])
    .sort((a, b) => a.episode - b.episode);
  const rendered = checkpoint.completed
    ? [
        steps.find((step) => step.kind === "overview")?.content,
        ...episodes.map((episode) => episode.content),
      ]
        .filter(Boolean)
        .join("\n\n")
    : steps
        .map((step) =>
          step.episodes
            ? step.episodes.map((episode) => episode.content).join("\n\n")
            : step.content,
        )
        .join("\n\n");
  if (rendered !== content) return fromMarkdown(content);
  return steps
    .flatMap((step) =>
      step.episodes
        ? step.episodes.map((episode) => ({
            key: `${step.key}:${episode.episode}`,
            kind: step.kind,
            content: episode.content,
          }))
        : [{ key: step.key, kind: step.kind, content: step.content }],
    )
    .filter((segment) => segment.content.trim())
    .map((segment) => ({
      ...segment,
      title: headings(segment.content)[0]?.title,
    }));
}
