/**
 * 书稿导入预览的草稿模型：用户在确认前对服务端分章结果做的全部编辑（改名、勾选、合并、拆分）。
 *
 * 数据通道：`import-preview` 响应 → `createDraft` → 预览界面逐步调用本模块纯函数 →
 * `toImportChapters` → `POST /novel` 的 `chapters[]`（D-605）。
 * 不变量：所有函数不改入参、返回新草稿；章节顺序即导入顺序；正文只在拆分 / 合并时重排段落，
 * 不增删字符（合并时下一章标题作为首段并入，避免丢字）。
 */
import type { ManuscriptImportPreview } from "@muvka/shared";

/** 新章标题取拆分点首个非空行的前多少个字符（D-606）。 */
const SPLIT_TITLE_MAX_CHARS = 40;

/** 草稿里的一章。 */
export interface DraftChapter {
  /** 草稿内稳定键；预览分章沿用服务端键，拆分出的章用 `d<序号>`。 */
  key: string;
  role: "chapter" | "front_matter";
  /** 用户可编辑；导出时才 trim。 */
  title: string;
  /** 段落以空行连接，与预览响应同口径。 */
  content: string;
  included: boolean;
}

/** 草稿整体：`nextKey` 只增不减，保证拆分出的键不与历史键重复。 */
export interface ManuscriptDraft {
  chapters: DraftChapter[];
  nextKey: number;
}

/** 正文按空行切成段落，丢弃空段。 */
export function paragraphsOf(content: string): string[] {
  return content.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== "");
}

/** 由预览响应建草稿：前置内容默认不导入，其余默认导入。 */
export function createDraft(preview: ManuscriptImportPreview): ManuscriptDraft {
  return {
    chapters: preview.segments.map((segment) => ({
      key: segment.key,
      role: segment.role,
      title: segment.title,
      content: segment.content,
      included: segment.role === "chapter",
    })),
    nextKey: preview.segments.length,
  };
}

/** 小说标题默认值：元数据标题，其次文件名（去扩展名），粘贴正文时为空。 */
export function defaultNovelTitle(preview: ManuscriptImportPreview): string {
  if (preview.metadata.title) return preview.metadata.title;
  if (!preview.fileName) return "";
  return preview.fileName.replace(/\.[^./\\]+$/, "");
}

function mapChapter(
  draft: ManuscriptDraft,
  key: string,
  update: (chapter: DraftChapter) => DraftChapter,
): ManuscriptDraft {
  return {
    ...draft,
    chapters: draft.chapters.map((chapter) => (chapter.key === key ? update(chapter) : chapter)),
  };
}

/** 把指定章与其下一章合并；最后一章或键不存在时原样返回。 */
export function mergeWithNext(draft: ManuscriptDraft, key: string): ManuscriptDraft {
  const index = draft.chapters.findIndex((chapter) => chapter.key === key);
  const current = draft.chapters[index];
  const next = draft.chapters[index + 1];
  if (!current || !next) return draft;
  const nextTitle = next.title.trim();
  const merged: DraftChapter = {
    ...current,
    content: [current.content, nextTitle, next.content].filter((part) => part !== "").join("\n\n"),
  };
  const chapters = [...draft.chapters];
  chapters.splice(index, 2, merged);
  return { ...draft, chapters };
}

/**
 * 在指定章的第 `paragraphIndex` 段之前拆分（段下标从 0 起）；拆分点必须落在段落之间，
 * 越界时原样返回。新章继承勾选状态，且恒为正文章（前置内容拆出的后半不再是前置）。
 */
export function splitAt(
  draft: ManuscriptDraft,
  key: string,
  paragraphIndex: number,
): ManuscriptDraft {
  const index = draft.chapters.findIndex((chapter) => chapter.key === key);
  const current = draft.chapters[index];
  if (!current) return draft;
  const paragraphs = paragraphsOf(current.content);
  if (paragraphIndex < 1 || paragraphIndex >= paragraphs.length) return draft;
  const tail = paragraphs.slice(paragraphIndex);
  const firstLine = (tail[0] ?? "").split("\n").find((line) => line.trim() !== "") ?? "";
  const created: DraftChapter = {
    key: `d${draft.nextKey}`,
    role: "chapter",
    title: Array.from(firstLine.trim()).slice(0, SPLIT_TITLE_MAX_CHARS).join(""),
    content: tail.join("\n\n"),
    included: current.included,
  };
  const chapters = [...draft.chapters];
  chapters.splice(
    index,
    1,
    { ...current, content: paragraphs.slice(0, paragraphIndex).join("\n\n") },
    created,
  );
  return { chapters, nextKey: draft.nextKey + 1 };
}

/** 改章标题；不在此 trim，保持输入框所见即所得。 */
export function rename(draft: ManuscriptDraft, key: string, title: string): ManuscriptDraft {
  return mapChapter(draft, key, (chapter) => ({ ...chapter, title }));
}

/** 切换章是否导入。 */
export function toggleInclude(draft: ManuscriptDraft, key: string): ManuscriptDraft {
  return mapChapter(draft, key, (chapter) => ({ ...chapter, included: !chapter.included }));
}

/** 导出确认体 `chapters[]`：只取勾选章，按顺序，标题 trim。 */
export function toImportChapters(draft: ManuscriptDraft): { title: string; content: string }[] {
  return draft.chapters
    .filter((chapter) => chapter.included)
    .map((chapter) => ({ title: chapter.title.trim(), content: chapter.content }));
}

/** 可导入：至少一章勾选，且勾选章的标题与正文都非空（与服务端 schema 的 min(1) 对齐）。 */
export function draftImportable(draft: ManuscriptDraft): boolean {
  const included = toImportChapters(draft);
  return (
    included.length > 0 &&
    included.every((chapter) => chapter.title !== "" && chapter.content !== "")
  );
}
