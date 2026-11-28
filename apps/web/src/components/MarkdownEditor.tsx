"use client";

/**
 * 全站 markdown 文档的读写双态编辑器：保存结果按 markdown 渲染，编辑态给一个纯文本 textarea。
 *
 * UI owner：文档的查看/编辑/保存三态与标题栏；渲染排版归 `MarkdownView`，提及输入归 `MentionTextarea`，
 * 改写卡片归 `RewriteIsolationCard`/`PromptDiffReview`，上下文面板归 `generationContextPanelUI`。
 * 数据通道：`content` 是服务端保存的正文（查看态的事实来源）；保存经 `onSave` 交回调用方；
 * `streaming` 传入时用流缓冲区渲染只读实时文本，落库仍以保存结果为准。
 * 渲染状态：查看态（空文档显示空提示）、编辑态（textarea + 选区改写条）、流式只读态（生成中无编辑入口）。
 * 草稿：本地有 `internalDraft`；调用方传 `draftState` 时改由父组件持有草稿与编辑态，用于跨标签保留草稿。
 * 响应式：单列容器，宽度与最小高度由调用方（`heightClass`）决定，无断点分支；无自有动画。
 * 不变量：被 `apps/web/src/app/resultVisualSystem.test.ts` 按源码文本扫描——必须保留
 * `className={`panel result-surface p-4` 这一串类名。
 * 面板用 `shrink-0`：在 `h-full` 的纵向 flex 页容器里（如制作页），文档面板会因默认
 * flex-shrink 被压缩到视口高、正文（含表格）从卡片底边框溢出；禁止收缩让卡片随内容长高。
 */
import { GhostTextOverlay } from "@/components/GhostTextOverlay";
import { InlineDiffSpan } from "@/components/InlineDiffSpan";
import { MarkdownView } from "@/components/MarkdownView";
import { MentionTextarea } from "@/components/MentionTextarea";
import { RewriteIsolationCard } from "@/components/RewriteIsolationCard";
import { SelectionToolbar } from "@/components/SelectionToolbar";
import { StreamingTextView } from "@/components/StreamingOutput";
import type { GenerationContextView } from "@/components/generationContextPanel";
import { GenerationContextPanel } from "@/components/generationContextPanelUI";
import {
  type StreamingTargetRange,
  mergeStreamedRegion,
  resolveStreamingRegion,
} from "@/components/markdownEditorStreamingRegion";
import { type RewriteScope, classifyRewriteScope } from "@/components/rewriteTierPolicy";
import type { RewriteCandidate } from "@/components/rewriteWritebackState";
import { useI18n } from "@/lib/i18n/provider";
import { Pencil } from "lucide-react";
import React, {
  type ComponentProps,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
} from "react";

/**
 * 归一化标题用于「首行标题是否重复」的比较：去掉 `#` 前缀、粗体标记，统一中英文冒号，
 * 折叠空白。只做字符串比较，不改原文。
 */
function comparableTitle(value: string) {
  return value
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/[:\uFF1A]/g, ":")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 去掉正文首行与标题重复的那一行。
 *
 * 生成结果有时已经把标题写进正文（`## 骨架` 之类），查看态外面还会再渲染一次标题，两行标题会重复。
 * 只删第一处非空行且比较后确实相同的那一行；没有标题、正文为空、首行不同都原样返回。
 */
function withoutDuplicateLeadingTitle(content: string, title?: string) {
  const normalizedTitle = title?.trim();
  if (!normalizedTitle) return content;

  const lines = content.split(/\r?\n/);
  const firstContentLine = lines.findIndex((line) => line.trim());
  if (firstContentLine === -1) return content;

  const firstLine = lines[firstContentLine]?.trim() ?? "";
  if (comparableTitle(firstLine) !== comparableTitle(normalizedTitle)) return content;

  const nextLines = [...lines];
  nextLines.splice(firstContentLine, 1);
  return nextLines.join("\n").replace(/^\s*\n/, "");
}

/** 段落级改写的候选展示数据；`anchorRect` 是词级 ghost 提示的定位矩形（视口坐标，单位 px）。 */
export interface MarkdownRewriteSuggestion {
  /** 改写粒度，取 `classifyRewriteScope` 的结果并去掉 `none`（没有选区就不该有候选）。 */
  scope: Exclude<RewriteScope, "none">;
  before: string;
  after: string;
  /** 当前候选；段落级展示用。`candidates` 是历史列表，供隔离卡翻候选。 */
  candidate?: RewriteCandidate;
  candidates?: RewriteCandidate[];
  /** `GhostTextOverlay` 的锚点，缺省时词级改用行内 diff 展示。 */
  anchorRect?: { top: number; left: number; bottom?: number; width?: number; height?: number };
}

/**
 * 文档查看/编辑双态编辑器。
 *
 * 查看态只渲染保存内容（或流式实时文本），编辑态给 textarea；保存成功退出编辑态，保存失败留在编辑态
 * 保留草稿。草稿只在进入编辑态时播种一次，所以后台的重新拉取不会覆盖正在编辑的内容。
 * `onSave` 抛错时不向调用方冒泡（内部 catch），错误提示由调用方在 mutation 层处理。
 */
export function MarkdownEditor({
  content,
  onSave,
  saving = false,
  title,
  heading,
  titlePlaceholder,
  heightClass = "min-h-[55vh]",
  toolbar,
  viewToolbar,
  viewHeader,
  mentionProjectId,
  streaming,
  rewrite,
  generationContext,
  draftState,
}: {
  /** 服务端保存的 markdown 正文，查看态的事实来源。 */
  content: string;
  /** 保存回调；抛错时保持编辑态与草稿，错误提示由调用方负责。 */
  onSave: (next: { content: string; title?: string }) => Promise<unknown> | unknown;
  saving?: boolean;
  /** 可选的可编辑标题（如剧集名），渲染在文档上方并随保存一起提交。 */
  title?: string;
  /** 只读标题，用于没有可编辑标题的工作区文档。 */
  heading?: string;
  titlePlaceholder?: string;
  /** 容器高度类，默认 `min-h-[55vh]`；各页面用不同最小高度对齐布局。 */
  heightClass?: string;
  /** 标题栏右侧的附加控件（版本号、删除等），编辑态与查看态都显示。 */
  toolbar?: ReactNode;
  /** 只在查看态显示的控件（如生成入口），避免出现在未保存草稿旁。 */
  viewToolbar?: ReactNode;
  /** Actions for the saved document. Hidden while the creator is editing a draft. */
  viewHeader?: ReactNode;
  /** 传入后 `@` 会打开项目资产提及建议。 */
  mentionProjectId?: string;
  /** 有活跃流时用只读实时文本代替保存内容，且不显示编辑入口。 */
  streaming?: {
    text: string;
    active: boolean;
    targetRange?: StreamingTargetRange;
    baseContent?: string;
  };
  /** 改写回调集合；只提供需要的动作，缺的回调对应按钮点了没有副作用。 */
  rewrite?: {
    suggestion?: MarkdownRewriteSuggestion;
    onRequest?: (scope: Exclude<RewriteScope, "none">) => void;
    onAccept?: (text: string) => void;
    onReject?: () => void;
    onStoreOnly?: (text: string) => void;
    onDiscard?: () => void;
  };
  generationContext?: {
    view: GenerationContextView;
    visible?: boolean;
    onVisibleChange?: (visible: boolean) => void;
  };
  /**
   * 草稿与编辑态的外置通道（D-008）：传了它，编辑器就不再自己持有草稿——`value` 播种 textarea，
   * 每次输入经 `onChange` 上报，进入/退出编辑态经 `onEditingChange` 上报。
   * 保存失败时父组件要保留草稿，编辑器也就留在编辑态。
   */
  draftState?: {
    value: string;
    editing: boolean;
    onChange: (value: string) => void;
    onEditingChange: (editing: boolean) => void;
  };
}) {
  const { t } = useI18n();
  // 内部草稿与编辑态：没传 `draftState` 时用它们；传了就完全跟随父组件。
  const [internalEditing, setInternalEditing] = useState(false);
  const [internalDraft, setInternalDraft] = useState("");
  /** 标题草稿，进入编辑态时用当前标题播种。 */
  const [draftTitle, setDraftTitle] = useState("");
  /** 当前选区对应的改写档位，由 textarea 的 select/keyup 事件更新。 */
  const [selectedScope, setSelectedScope] = useState<RewriteScope>("none");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const headingText = title ?? heading;
  const editing = draftState ? draftState.editing : internalEditing;
  const draft = draftState ? draftState.value : internalDraft;
  /** 编辑态读写统一走这两个包装，避免在组件内到处判断是否受控。 */
  const setEditing = (next: boolean) => {
    if (draftState) draftState.onEditingChange(next);
    else setInternalEditing(next);
  };
  const setDraft = (next: string) => {
    if (draftState) draftState.onChange(next);
    else setInternalDraft(next);
  };

  // 进入编辑态后把焦点交给输入框，用户不必再点一次。
  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  /** 进编辑态：有草稿就接着草稿，没有就用保存内容，并清掉上一轮的改写档位。 */
  const enterEdit = () => {
    setDraft(draft || content);
    setDraftTitle(title ?? "");
    setEditing(true);
    setSelectedScope("none");
  };

  /** 选区变化时重判档位（select 与 keyup 都接，覆盖鼠标拖选与键盘选择）。 */
  const updateSelection = (event: SyntheticEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    setSelectedScope(
      classifyRewriteScope(target.value, target.selectionStart, target.selectionEnd),
    );
  };

  // 有目标区间时只替换那一小段，其余编辑照旧；没有区间（老的全篇流）就用流文本整体替换。
  const streamedContent = streaming
    ? streaming.targetRange
      ? mergeStreamedRegion(
          streaming.baseContent ?? content,
          resolveStreamingRegion((streaming.baseContent ?? content).length, streaming.targetRange),
          streaming.text,
          content,
        ).merged
      : streaming.text || content
    : content;

  /** 保存草稿：成功才退出编辑态；失败留在编辑态，草稿与用户输入都不丢。 */
  const save = async () => {
    try {
      await onSave({ content: draft, ...(title !== undefined ? { title: draftTitle } : {}) });
      setEditing(false);
    } catch {
      // 保留编辑态即保留草稿；错误提示由调用方的 mutation 层给出。
    }
  };

  const savedView = (body: ReactNode) => (
    <>
      {viewHeader}
      {body}
    </>
  );

  // 生成中且不在编辑态时整块只读：显示实时流（还没出字就先显示保存内容），不给编辑入口。
  if (streaming?.active && !editing) {
    return savedView(
      <div className={`panel result-surface p-4 shrink-0 ${heightClass}`}>
        {headingText && (
          <div className="mb-3 border-b border-line pb-2">
            <h2 className="min-w-0 flex-1 truncate text-16 font-medium text-fg-heading">
              {headingText}
            </h2>
          </div>
        )}
        <StreamingTextView text={streamedContent} plain />
      </div>,
    );
  }

  if (!editing) {
    // 查看态去掉与标题重复的首行；保存内容本身不动。
    const displayContent = withoutDuplicateLeadingTitle(content, title);

    return savedView(
      <div className={`panel result-surface p-4 shrink-0 ${heightClass}`}>
        <div className="mb-3 flex items-center gap-3 border-b border-line pb-2">
          {headingText && (
            <h2 className="min-w-0 flex-1 truncate text-16 font-medium text-fg-heading">
              {headingText}
            </h2>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              className="btn-ghost flex items-center gap-1 px-2 py-1 text-13 text-fg-subtle"
              onClick={enterEdit}
            >
              <Pencil size={12} />
              {t.edit}
            </button>
            {viewToolbar}
            {toolbar}
          </div>
        </div>
        {displayContent.trim() ? (
          <>
            {(() => {
              // 目录跳转：`id` 的生成规则必须与 `MarkdownView` 里 h1～h3 的 `id` 完全一致
              // （标题转小写、空白换 `-`），否则按钮点不动；只列前 8 个标题，长文档不铺满屏幕。
              const headingMatches = Array.from(displayContent.matchAll(/^(#{1,3})\s+(.+)$/gm))
                .map((m) => {
                  const levelStr = m[1] ?? "";
                  const textStr = (m[2] ?? "").trim();
                  return {
                    level: levelStr.length,
                    text: textStr,
                    id: textStr.toLowerCase().replace(/\s+/g, "-"),
                  };
                })
                .filter((h) => h.text.length > 0);
              if (headingMatches.length < 2) return null;
              return (
                <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-lg bg-surface/50 p-1.5 text-12 text-fg-muted">
                  <span className="text-fg-subtle font-medium px-1">{t.uiJumpToHeading}:</span>
                  {headingMatches.slice(0, 8).map((h) => (
                    <button
                      key={h.id + h.text}
                      type="button"
                      className="rounded-full px-1.5 py-0.5 hover:bg-surface hover:text-fg transition-colors truncate max-w-[140px]"
                      onClick={() => {
                        const el = document.getElementById(h.id);
                        el?.scrollIntoView({ behavior: "smooth" });
                      }}
                    >
                      {h.text}
                    </button>
                  ))}
                </div>
              );
            })()}
            <MarkdownView content={displayContent} />
          </>
        ) : (
          <p className="text-14 text-fg-subtle">
            {t.empty} - {t.clickToEdit}
          </p>
        )}
        {rewrite?.suggestion && (
          <RewriteSuggestionView suggestion={rewrite.suggestion} rewrite={rewrite} />
        )}
        {generationContext && <GenerationContextPanel {...generationContext} />}
      </div>,
    );
  }

  return (
    <div className="space-y-2">
      <SelectionToolbar scope={selectedScope} onRequest={(scope) => rewrite?.onRequest?.(scope)} />
      <div className="flex items-center gap-2">
        {title !== undefined ? (
          <input
            className="input flex-1"
            placeholder={titlePlaceholder}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
          />
        ) : (
          headingText && (
            <h2 className="min-w-0 flex-1 truncate text-16 font-medium text-fg-heading">
              {headingText}
            </h2>
          )
        )}
        <div className="ml-auto flex items-center gap-2">
          {toolbar}
          <button
            type="button"
            className="btn-ghost"
            disabled={saving}
            onClick={() => setEditing(false)}
          >
            {t.cancel}
          </button>
          <button type="button" className="btn" disabled={saving} onClick={save}>
            {t.save}
          </button>
        </div>
      </div>
      {mentionProjectId ? (
        <MentionTextarea
          projectId={mentionProjectId}
          value={draft}
          onChange={setDraft}
          onSelect={updateSelection}
          onKeyUp={updateSelection}
          className={`input w-full font-mono text-13 leading-relaxed ${heightClass}`}
          placeholder={t.empty}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
        />
      ) : (
        <textarea
          ref={textareaRef}
          className={`input w-full font-mono text-13 leading-relaxed ${heightClass}`}
          placeholder={t.empty}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onSelect={updateSelection}
          onKeyUp={updateSelection}
          onKeyDown={(e) => {
            if (e.key === "Escape") setEditing(false);
          }}
        />
      )}
      {generationContext && <GenerationContextPanel {...generationContext} />}
    </div>
  );
}

/**
 * 按档位挑一种候选呈现：词级优先用锚点 ghost 提示（没有锚点退回行内 diff），句子级用行内 diff，
 * 段落级用隔离卡（可翻候选历史与只存档）。
 */
function RewriteSuggestionView({
  suggestion,
  rewrite,
}: {
  suggestion: MarkdownRewriteSuggestion;
  rewrite: NonNullable<ComponentProps<typeof MarkdownEditor>["rewrite"]>;
}) {
  if (suggestion.scope === "word") {
    return suggestion.anchorRect ? (
      <GhostTextOverlay
        anchorRect={suggestion.anchorRect}
        suggestionText={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    ) : (
      <InlineDiffSpan
        before={suggestion.before}
        after={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    );
  }
  if (suggestion.scope === "sentence") {
    return (
      <InlineDiffSpan
        before={suggestion.before}
        after={suggestion.after}
        onAccept={() => rewrite.onAccept?.(suggestion.after)}
        onReject={() => rewrite.onReject?.()}
      />
    );
  }
  const candidate = suggestion.candidate ?? { id: "rewrite-current", text: suggestion.after };
  return (
    <RewriteIsolationCard
      sourceText={suggestion.before}
      candidate={candidate}
      candidates={suggestion.candidates}
      onAccept={rewrite.onAccept}
      onAcceptEdited={rewrite.onAccept}
      onStoreOnly={rewrite.onStoreOnly}
      onDiscard={rewrite.onDiscard}
    />
  );
}
