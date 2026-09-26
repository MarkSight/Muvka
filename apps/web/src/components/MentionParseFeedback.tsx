"use client";

/**
 * `@` 提及解析结果的反馈行：把没解析到的提及与「看起来像漏写的提及」摆出来。
 *
 * UI owner：提示行的展示；解析本身归 `parseAssetMentions`（唯一解析 owner），本组件只消费它的输出，
 * 外加一点「像不像漏写提及」的启发式判断（结果由调用方传入）。
 * 数据通道：`result` 由调用方从 `parseAssetMentions` 的结果拼出，本组件不发请求、不重复解析。
 * 渲染状态：`result` 为 null 或两类问题都为空时整行不渲染（没有徽标就没有噪声）；
 * 有未解析项时红色 chip 带 title，疑似漏写项是可点的黄色 chip（点了转成正式提及）。
 * 响应式：`flex-wrap` 自动换行，无断点分支；无动画。
 * 契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 D-013。
 */

import { useI18n } from "@/lib/i18n/provider";

/** 解析结果的展示视图：已解析数、未解析的 token、疑似漏写的 token。 */
export interface MentionParseResult {
  /** 成功解析的提及条数，仅用于调用方判断是否需要提示。 */
  resolved: number;
  /** 结构化提及里找不到对应资产的 token（不带 `@`）。 */
  unresolved: string[];
  /** 裸 `@word` 里看起来本想写成提及的 token（不带 `@`）。 */
  looksLikeMissedMention: string[];
}

/**
 * 渲染反馈行。
 *
 * 计数徽标统计两类问题之和；未解析项不可点（没有可转的目标），疑似漏写项可点，
 * 由 `onTurnIntoMention` 决定怎么改写文本。
 */
export function MentionParseFeedback({
  result,
  onTurnIntoMention,
}: {
  result: MentionParseResult | null;
  onTurnIntoMention?: (token: string) => void;
}) {
  const { t } = useI18n();
  if (!result) return null;
  const { unresolved, looksLikeMissedMention } = result;
  const problemCount = unresolved.length + looksLikeMissedMention.length;
  if (problemCount === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 px-1 text-xs">
      {problemCount > 0 && (
        <span className="chip bg-status-danger-soft text-status-danger-fg">
          {t.mentionNUnrecognized.replace("{count}", String(problemCount))}
        </span>
      )}
      {unresolved.map((token) => (
        <span
          key={`u-${token}`}
          className="chip bg-status-danger-soft text-status-danger-fg"
          title={t.mentionUnresolved}
        >
          @{token}
        </span>
      ))}
      {looksLikeMissedMention.map((token) => (
        <button
          key={`m-${token}`}
          type="button"
          className="chip bg-status-warning-soft text-status-warning-fg hover:bg-status-warning-border"
          title={t.mentionLooksLikeMissed}
          onClick={() => onTurnIntoMention?.(token)}
        >
          @{token}
        </button>
      ))}
    </div>
  );
}
