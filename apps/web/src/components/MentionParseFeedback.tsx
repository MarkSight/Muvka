"use client";

/**
 * D-013: visual feedback for `@` mention parsing. Reuses the parse output from
 * `parseAssetMentions` (the only parser owner) plus a light
 * looks-like-a-missed-mention heuristic. Unresolved structured mentions render
 * red with a title; bare `@word` render as weak "maybe you meant a mention"
 * chips. When nothing is amiss the row renders nothing (no badge = no noise).
 */

import { useI18n } from "@/lib/i18n/provider";

export interface MentionParseResult {
  resolved: number;
  unresolved: string[];
  looksLikeMissedMention: string[];
}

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
