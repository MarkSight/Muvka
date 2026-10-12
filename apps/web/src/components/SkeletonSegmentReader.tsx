"use client";

/**
 * 骨架目录与单段阅读 owner；内容来自 WorkspaceTabs 工作区查询与生成预览，不另起请求。
 * 保存段 / 当前生成段分开选择；新增段不打断阅读，只挂载一段正文。
 * 窄容器上下排列，md 起双列（DESIGN 标准断点）；双主题均使用语义 token，无动画。
 */
import { MarkdownView } from "@/components/MarkdownView";
import { StreamingTextView } from "@/components/StreamingOutput";
import type { GenerationLive } from "@/lib/generationStreamLive";
import { useI18n } from "@/lib/i18n/provider";
import { skeletonSegments } from "@/lib/skeletonSegments";
import { type ReactNode, useMemo, useState } from "react";

/** 阅读组件只持有选择；编辑与保存交回 WorkspaceTabs，活动生成不提供编辑入口。 */
export function SkeletonSegmentReader({
  content,
  structured,
  heading,
  generating,
  live,
  preview,
  onEdit,
  toolbar,
  viewToolbar,
}: {
  content: string;
  structured?: Record<string, unknown>;
  heading?: string;
  generating: boolean;
  live?: GenerationLive;
  preview: string;
  onEdit: () => void;
  toolbar?: ReactNode;
  viewToolbar?: ReactNode;
}) {
  const { t } = useI18n();
  const segments = useMemo(() => skeletonSegments(content, structured), [content, structured]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const currentKey = "live";
  const selected = segments.find((segment) => segment.key === selectedKey);
  const showLive = generating && (selectedKey === currentKey || !segments.length);
  const segment = selected ?? segments[0];
  const segmentTitle = (index: number) => {
    const item = segments[index];
    return (
      item?.title ??
      (item?.kind === "source"
        ? t.skeletonLiveSource
        : item?.kind?.startsWith("plan")
          ? t.skeletonLivePlan
          : item?.kind === "overview"
            ? t.skeletonLiveOverview
            : t.skeletonSegment.replace("{number}", String(index + 1)))
    );
  };
  const title = showLive
    ? t.skeletonCurrentSegment
    : segmentTitle(segment ? Math.max(0, segments.indexOf(segment)) : 0);

  return (
    <section className="panel result-surface p-4 space-y-4" aria-label={heading}>
      <div className="flex flex-wrap items-center gap-3 border-b border-line pb-2">
        <h2 className="min-w-0 flex-1 truncate text-16 font-medium text-fg-heading">{heading}</h2>
        {toolbar}
        {viewToolbar}
        {!generating && (
          <button type="button" className="btn-ghost btn-sm" onClick={onEdit}>
            {t.edit}
          </button>
        )}
      </div>
      <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <nav aria-label={t.skeletonSegments} className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-12 text-fg-subtle">
            <span>{t.skeletonSegments}</span>
            <span className="tabular-nums">
              {t.skeletonSegmentCount.replace("{count}", String(segments.length))}
            </span>
          </div>
          <div className="max-h-[60vh] overflow-y-auto space-y-1">
            {segments.map((item, index) => (
              <button
                type="button"
                key={item.key}
                aria-label={`${index + 1} ${segmentTitle(index)}`}
                aria-pressed={!showLive && segment?.key === item.key}
                title={segmentTitle(index)}
                className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-13 md:min-h-9 ${!showLive && segment?.key === item.key ? "bg-chip text-fg-heading" : "text-fg hover:bg-hover-on-panel"}`}
                onClick={() => setSelectedKey(item.key)}
              >
                <span className="tabular-nums text-12 text-fg-subtle">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate">{segmentTitle(index)}</span>
              </button>
            ))}
            {generating && (
              <button
                type="button"
                aria-pressed={showLive}
                className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-13 md:min-h-9 ${showLive ? "bg-chip text-fg-heading" : "text-fg hover:bg-hover-on-panel"}`}
                onClick={() => setSelectedKey(currentKey)}
              >
                <span className="min-w-0 flex-1 truncate">{t.skeletonCurrentSegment}</span>
                <span className="text-12 text-status-running-fg">{t.generating}</span>
              </button>
            )}
          </div>
        </nav>
        <section aria-label={title} className="min-w-0 space-y-3">
          {(showLive || !segment?.title) && (
            <h3 className="truncate text-14 font-medium text-fg-heading" title={title}>
              {title}
            </h3>
          )}
          <div
            key={showLive ? currentKey : segment?.key}
            className="max-h-[60vh] min-h-[40vh] overflow-y-auto"
          >
            {showLive ? (
              <>
                {live && <p className="mb-3 text-12 text-fg-subtle">{t.skeletonLivePreview}</p>}
                <StreamingTextView text={preview} plain />
              </>
            ) : (
              segment && <MarkdownView content={segment.content} />
            )}
          </div>
        </section>
      </div>
    </section>
  );
}
