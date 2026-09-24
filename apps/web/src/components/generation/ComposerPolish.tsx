"use client";

/**
 * AI 润色 symbol (首页生成卡 2026-09-24).
 *
 * Deliberately a *symbol*, not a labelled button: a bare sparkle glyph beside
 * the prompt (same visual weight as the idea-row glyph). Pressing it bursts a
 * ring of tiny multi-colored stars (CSS only, `prefers-reduced-motion`
 * respected), then shimmers while the parent's text-model call runs. It is
 * still a real <button> with an accessible name and `aria-busy`, so keyboard
 * and screen-reader users get the same action.
 */

import { useI18n } from "@/lib/i18n/provider";
import { Undo2, WandSparkles } from "lucide-react";
import type { CSSProperties } from "react";

const SPARK_COUNT = 10;

export interface ComposerPolishProps {
  pending: boolean;
  /** Increments on every press; each value remounts one burst. */
  burst: number;
  canUndo: boolean;
  onPolish: () => void;
  onUndo: () => void;
}

export function ComposerPolish(props: ComposerPolishProps) {
  const { t } = useI18n();
  return (
    <span className="gc-polish-wrap">
      <button
        type="button"
        className="gc-polish"
        data-polish-state={props.pending ? "pending" : "idle"}
        aria-label={props.pending ? t.generationComposerPolishing : t.generationComposerPolish}
        aria-busy={props.pending}
        title={props.pending ? t.generationComposerPolishing : t.generationComposerPolish}
        onClick={() => {
          if (!props.pending) props.onPolish();
        }}
      >
        <WandSparkles size={16} aria-hidden="true" />
        {props.burst > 0 && (
          <span key={props.burst} className="gc-sparks" aria-hidden="true">
            {Array.from({ length: SPARK_COUNT }, (_, index) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed decorative ring, order never changes
                key={index}
                className="gc-spark"
                style={{ "--spark-i": index, "--spark-n": SPARK_COUNT } as CSSProperties}
              />
            ))}
          </span>
        )}
      </button>
      {props.canUndo && !props.pending && (
        <button
          type="button"
          className="gc-polish-undo"
          aria-label={t.generationComposerPolishUndo}
          title={t.generationComposerPolishUndo}
          onClick={props.onUndo}
        >
          <Undo2 size={13} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
