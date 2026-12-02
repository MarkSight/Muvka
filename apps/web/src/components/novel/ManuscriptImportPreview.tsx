"use client";

/**
 * 书稿导入预览（D-606）：服务端分章结果的编辑与确认界面。
 *
 * 数据通道：`ManuscriptImportPanel` 持有预览响应与草稿 → 本组件渲染并通过 `onDraftChange` 回传
 * 新草稿（纯函数在 `lib/manuscriptImportDraft`）→ 用户点「导入」时由面板提交 `chapters[]`。
 * 边界：不发请求、不持久化；低置信编码时只负责展示候选并回报选择，重新请求预览由面板做。
 * 版式：≥ 1024 px（`lg`）左右两栏，窄屏单栏（正文在列表下方）；列表只渲染标题行，正文只渲染选中章，
 * 数千章也不会一次渲染全部段落。颜色只用语义 token，Dark / Light 由 token 自动切换。
 */
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ManuscriptDraft,
  draftImportable,
  mergeWithNext,
  paragraphsOf,
  rename,
  splitAt,
  toImportChapters,
  toggleInclude,
} from "@/lib/manuscriptImportDraft";
import type {
  DocumentTextEncoding,
  ManuscriptImportPreview as PreviewResponse,
} from "@muvka/shared";
import { useState } from "react";

/** 编码候选的示例字数（与服务端 `alternatives[].sample` 同口径）。 */
const SAMPLE_CHARS = 200;

export interface ManuscriptImportPreviewProps {
  preview: PreviewResponse;
  draft: ManuscriptDraft;
  onDraftChange: (draft: ManuscriptDraft) => void;
  title: string;
  onTitleChange: (title: string) => void;
  /** 低置信编码是否已由用户选定；未选定前导入按钮禁用。 */
  encodingConfirmed: boolean;
  onChooseEncoding: (encoding: DocumentTextEncoding) => void;
  onConfirm: () => void;
  /** 放弃当前预览回到输入。 */
  onReset: () => void;
  pending: boolean;
  /** 已翻译好的错误文案；null 表示没有错误。 */
  errorText: string | null;
}

/** 警告占位符：页号与实体列表拼成一句；缺 detail 时占位符留空。 */
function warningValues(detail: unknown): Record<string, string | number> {
  const record = (detail && typeof detail === "object" ? detail : {}) as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value.join(", ") : "");
  return {
    pages: list(record.pages),
    entities: list(record.entities),
    count: typeof record.count === "number" ? record.count : 0,
  };
}

export function ManuscriptImportPreview({
  preview,
  draft,
  onDraftChange,
  title,
  onTitleChange,
  encodingConfirmed,
  onChooseEncoding,
  onConfirm,
  onReset,
  pending,
  errorText,
}: ManuscriptImportPreviewProps) {
  const { t } = useI18n();
  /** 动态键（分章依据、警告码）的取词：键由服务端值域拼出，字典缺键时给空串而不是 undefined。 */
  const text = (key: string) => (t as Record<string, string>)[key] ?? "";
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = draft.chapters.find((chapter) => chapter.key === selectedKey) ?? null;
  const selectedIndex = selected ? draft.chapters.indexOf(selected) : -1;
  const included = toImportChapters(draft);
  const lowConfidence = preview.encoding?.confidence === "low";
  const importable =
    draftImportable(draft) && title.trim() !== "" && (!lowConfidence || encodingConfirmed);
  const totalChars = included.reduce((sum, chapter) => sum + Array.from(chapter.content).length, 0);
  const originKeys = new Set(preview.segments.map((segment) => segment.origin));
  const firstSegment = preview.segments[0];

  return (
    <div className="space-y-3" data-testid="manuscript-import-preview">
      <div className="panel space-y-2 p-4">
        <input
          className="input"
          aria-label={t.novelTitle}
          placeholder={t.novelTitle}
          value={title}
          onChange={(event) => onTitleChange(event.target.value)}
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-13 text-fg-muted">
          <span className="text-fg">
            {interpolateMessage(t.manuscriptSummary, {
              chapters: included.length,
              chars: totalChars,
            })}
          </span>
          <span>{interpolateMessage(t.manuscriptSource, { format: preview.format })}</span>
          {[...originKeys].map((origin) => (
            <span key={origin}>{text(`manuscriptOrigin_${origin}`)}</span>
          ))}
          <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={onReset}>
            {t.manuscriptChooseAnother}
          </button>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!importable || pending}
          onClick={onConfirm}
        >
          {pending
            ? t.manuscriptImporting
            : interpolateMessage(t.manuscriptImportCount, { count: included.length })}
        </button>
      </div>

      {preview.warnings.map((warning) => (
        <output
          key={warning.code}
          className="block rounded-lg border border-status-warning-border bg-status-warning-soft p-3 text-13 text-status-warning-fg"
        >
          {interpolateMessage(
            text(`manuscriptWarning_${warning.code}`),
            warningValues(warning.detail),
          )}
        </output>
      ))}

      {lowConfidence && preview.encoding && (
        <div className="panel space-y-2 p-4" data-testid="manuscript-encoding-chooser">
          <p className="text-14 text-fg">{t.manuscriptEncodingPrompt}</p>
          <ul className="space-y-2">
            {[
              {
                name: preview.encoding.name,
                sample: (firstSegment?.content ?? "").slice(0, SAMPLE_CHARS),
              },
              ...preview.encoding.alternatives,
            ].map((candidate) => (
              <li
                key={candidate.name}
                className="flex flex-col gap-2 rounded-lg border border-line p-3 sm:flex-row sm:items-start"
              >
                <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-13 text-fg-muted">
                  {candidate.sample}
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm shrink-0"
                  onClick={() => onChooseEncoding(candidate.name)}
                >
                  {interpolateMessage(t.manuscriptEncodingUse, { encoding: candidate.name })}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="novel-import-preview grid gap-3">
        <section
          className="panel max-h-[60vh] overflow-y-auto p-2"
          aria-label={t.manuscriptChapterList}
        >
          <ul className="space-y-1">
            {draft.chapters.map((chapter, index) => {
              const isSelected = chapter.key === selectedKey;
              return (
                <li
                  key={chapter.key}
                  className={`rounded-lg border p-2 ${
                    isSelected ? "border-accent bg-accent-soft" : "border-line"
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      aria-label={t.manuscriptChapterInclude}
                      checked={chapter.included}
                      onChange={() => onDraftChange(toggleInclude(draft, chapter.key))}
                    />
                    <input
                      className="input min-w-0 flex-1"
                      aria-label={t.manuscriptChapterTitle}
                      value={chapter.title}
                      onChange={(event) =>
                        onDraftChange(rename(draft, chapter.key, event.target.value))
                      }
                    />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-12 text-fg-muted">
                    {chapter.role === "front_matter" && <span>{t.manuscriptFrontMatter}</span>}
                    <span>
                      {interpolateMessage(t.manuscriptChapterChars, {
                        count: Array.from(chapter.content).length,
                      })}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setSelectedKey(chapter.key)}
                    >
                      {chapter.title.trim() || t.manuscriptChapterTitle}
                    </button>
                    {index < draft.chapters.length - 1 && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => onDraftChange(mergeWithNext(draft, chapter.key))}
                      >
                        {t.manuscriptMergeNext}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section
          className="panel max-h-[60vh] overflow-y-auto p-4"
          data-testid="manuscript-chapter-body"
        >
          {selected && selectedIndex >= 0 ? (
            <div className="space-y-1">
              {paragraphsOf(selected.content).map((paragraph, paragraphIndex) => (
                // 段落只在拆分后重排；以内容加位置做键，同一章内重复段落也不冲突。
                <div key={`${paragraphIndex}-${paragraph.slice(0, 16)}`} className="group">
                  {paragraphIndex > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm novel-import-split focus:opacity-100 group-hover:opacity-100"
                      onClick={() => onDraftChange(splitAt(draft, selected.key, paragraphIndex))}
                    >
                      {t.manuscriptSplitHere}
                    </button>
                  )}
                  <p className="whitespace-pre-wrap break-words text-14 text-fg">{paragraph}</p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-14 text-fg-muted">{t.manuscriptNoChapterSelected}</p>
          )}
        </section>
      </div>

      {errorText && (
        <p
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg"
          role="alert"
        >
          {errorText}
        </p>
      )}
    </div>
  );
}
