"use client";

/**
 * 提升候选的提交前并排审阅面板：按空行分段做逐段接受/保留，或一键全接受/全保留。
 *
 * UI owner：审阅面板的分段展示与勾选状态；候选文本由生成流提供，写回由调用方负责。
 * 数据通道：`before`（当前字段文本）、`after`（候选文本，生成中会持续增长）、`status` 由调用方传入；
 * 本组件的唯一副作用是确认时的单次 `onAccept(finalText)`。
 * 渲染状态：`status === "generating"` 时只显示实时预览与加载圆环，不出现勾选控件——候选还没定稿。
 * 行为契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 D-008（组件）与 D-009（逐段写回）。
 * 响应式：单列铺满容器宽度，无断点分支。
 * 动画：生成中用 `animate-spin` 转圈；`globals.css` 的 `prefers-reduced-motion` 块只关掉侧栏过渡与
 * 校验提示动画，未覆盖这个圆环，减少动态偏好下它仍会转。纯装饰，不影响功能。
 */

import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useMemo, useState } from "react";

/** 一段 diff。`index` 是段在原文里的序号，`-1` 表示整篇一段（见 `segmentPromptDiff`）。 */
export interface PromptDiffSegment {
  /** 段序号；段数不一致时退化成整篇一段，此值为 `-1`（见 `segmentPromptDiff`）。 */
  index: number;
  beforeText: string;
  afterText: string;
  accepted: boolean;
}

/** `generating` 表示候选还在流式增长，此时不接受勾选操作。 */
export type PromptDiffStatus = "generating" | "ready";

/** 段落分隔：连续两个以上换行；单换行算同一段内的换行。 */
const SEGMENT_SEPARATOR = /\n{2,}/;
/** 合并时统一用空行连接，保持 markdown 段落语义。 */
const SEGMENT_JOIN = "\n\n";

/** 按空行切段；末尾的分隔符不产生空段，否则会多出一段空内容参与勾选。 */
function splitSegments(text: string): string[] {
  const parts = text.split(SEGMENT_SEPARATOR);
  return parts[parts.length - 1] === "" ? parts.slice(0, -1) : parts;
}

/**
 * 把原文与候选切成可逐段勾选的段。
 *
 * 段数相同则按下标一一对应；段数不同（模型改了结构）退化成整篇一段，`index` 为 -1，
 * 避免错位配对把不相干的段拼在一起。初始全部接受。
 */
export function segmentPromptDiff(before: string, after: string): PromptDiffSegment[] {
  const beforeParts = splitSegments(before);
  const afterParts = splitSegments(after);
  if (beforeParts.length !== afterParts.length) {
    return [{ index: -1, beforeText: before, afterText: after, accepted: true }];
  }
  return beforeParts.map((beforeText, index) => ({
    index,
    beforeText,
    afterText: afterParts[index] ?? "",
    accepted: true,
  }));
}

/**
 * 按勾选状态拼出最终文本：接受段取候选文本，未接受段保留原文，段间统一用空行连接。
 */
export function mergePromptDiff(segments: PromptDiffSegment[]): string {
  return segments
    .map((segment) => (segment.accepted ? segment.afterText : segment.beforeText))
    .join(SEGMENT_JOIN);
}

/**
 * 渲染审阅面板。
 *
 * 勾选状态是本组件的局部状态，初始全接受；`before`/`after` 变化（换了一个候选）时按新分段重置，
 * 否则上一候选的勾选会套到新文本上。
 * 确认按钮只调用 `onAccept`，不自己写库；生成中的分支提前返回，此时不渲染任何勾选控件。
 */
export function PromptDiffReview({
  before,
  after,
  status,
  onAccept,
  onDiscard,
}: {
  before: string;
  after: string;
  status: PromptDiffStatus;
  onAccept: (finalText: string) => void;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const segments = useMemo(() => segmentPromptDiff(before, after), [before, after]);
  const [checked, setChecked] = useState<boolean[]>(() => segments.map((s) => s.accepted));

  // 换了候选（before/after 变了）就重算勾选，上一轮的勾选不留给新文本。
  useEffect(() => {
    setChecked(segments.map((s) => s.accepted));
  }, [segments]);

  if (status === "generating") {
    return (
      <div className="rounded-xl border border-line bg-panel p-3">
        <div className="flex items-center gap-2 text-xs text-zinc-400">
          <span className="h-3 w-3 animate-spin rounded-full border border-zinc-600 border-t-zinc-300" />
          <span>{t.genBarEnhanceLabel}…</span>
        </div>
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-zinc-300">
          {after}
        </pre>
      </div>
    );
  }

  const first = segments[0];
  // 整篇一段（index 为 -1）时用「新段落」文案，避免显示「第 0 段」。
  const degenerate = segments.length === 1 && !!first && first.index === -1;
  // 用 checked 覆盖分段的默认 accepted，得到当前界面真正会提交的文本。
  const effective = segments.map((s, i) => ({ ...s, accepted: checked[i] ?? s.accepted }));
  const finalText = mergePromptDiff(effective);

  return (
    <div className="rounded-xl border border-line bg-panel p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-xs uppercase tracking-wide text-zinc-500">{t.genBarEnhanceLabel}</p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="chip bg-accent/20 text-accent hover:bg-accent/30"
            onClick={() => {
              // 先把勾选全置真再按全接受合并，免得界面勾选与提交内容不一致。
              setChecked(segments.map(() => true));
              onAccept(mergePromptDiff(segments.map((s) => ({ ...s, accepted: true }))));
            }}
          >
            {t.reviewAcceptAll}
          </button>
          <button
            type="button"
            className="chip bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
            onClick={onDiscard}
          >
            {t.reviewKeepAll}
          </button>
        </div>
      </div>

      <div className="space-y-2">
        {segments.map((segment, i) => (
          <SegmentRow
            key={segment.index}
            label={degenerate ? t.reviewNewGroup : `${t.reviewPerSegment} ${segment.index + 1}`}
            checked={checked[i] ?? segment.accepted}
            onToggle={() => setChecked((prev) => prev.map((v, idx) => (idx === i ? !v : v)))}
            text={segment.afterText}
            keepLabel={t.reviewKeepOriginal}
            keepChecked={!(checked[i] ?? segment.accepted)}
            onKeep={() => setChecked((prev) => prev.map((v, idx) => (idx === i ? false : v)))}
          />
        ))}
      </div>

      <button
        type="button"
        className="mt-3 w-full rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
        onClick={() => onAccept(finalText)}
      >
        {t.reviewAccept}
      </button>
    </div>
  );
}

/**
 * 一段候选的展示行。
 *
 *「接受这段」与「保留原文」是同一个勾选状态的两面：`checked` 与 `keepChecked` 必须互补，
 * 点任一侧都只改本段，不影响其他段。
 */
function SegmentRow({
  label,
  checked,
  onToggle,
  text,
  keepChecked,
  keepLabel,
  onKeep,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
  text: string;
  keepChecked: boolean;
  keepLabel: string;
  onKeep: () => void;
}) {
  return (
    <div className="rounded-lg border border-line bg-black/20 p-2">
      <div className="mb-1 flex items-center gap-3">
        <button
          type="button"
          className={`text-xs ${checked ? "text-accent" : "text-zinc-500"}`}
          onClick={onToggle}
        >
          <span className="mr-1">{checked ? "☑" : "☐"}</span>
          {label}
        </button>
        <button
          type="button"
          className={`text-xs ${keepChecked ? "text-zinc-300" : "text-zinc-500"}`}
          onClick={onKeep}
        >
          {keepLabel}
        </button>
      </div>
      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs text-zinc-300">{text}</pre>
    </div>
  );
}
