"use client";

import { MediaCandidateStrip } from "@/components/MediaCandidateStrip";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { ArrowRight } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";

export function nextStepLabel(t: Dict, action: string) {
  return interpolateMessage(t.productionNextAction, { action });
}

export function ProductionStep({
  step,
  title,
  children,
}: {
  step: 1 | 2 | 3 | 4 | 5;
  title: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const position = interpolateMessage(t.productionStepPosition, { step, total: 5 });
  return (
    <section
      aria-label={title}
      data-testid="production-next-step"
      className="production-step-guidance panel flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <p className="production-step-position text-11 tabular-nums text-fg-subtle">{position}</p>
        <h2 className="text-14 font-medium text-fg-heading">{title}</h2>
      </div>
      {children}
    </section>
  );
}

export function NextAction({
  label,
  onClick,
  disabled,
}: { label: string; onClick: () => void; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <button type="button" className="btn production-next-key" disabled={disabled} onClick={onClick}>
      {nextStepLabel(t, label)}
      <ArrowRight size={14} aria-hidden="true" />
    </button>
  );
}

type CandidateStripProps = ComponentProps<typeof MediaCandidateStrip>;

/** Keep the creator's choice in the current step, including when only one candidate exists. */
export function NextCandidate({
  name,
  label,
  ...props
}: Pick<
  CandidateStripProps,
  "projectId" | "kind" | "ratio" | "candidates" | "onSelect" | "onPreview"
> & { name: string; label?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const action = label ?? interpolateMessage(t.productionChooseCandidate, { name });
  return (
    <>
      <button
        type="button"
        className="btn production-next-key"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {nextStepLabel(t, action)}
        <ArrowRight size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="w-full border-t border-line pt-2">
          <MediaCandidateStrip {...props} size="sm" />
        </div>
      )}
    </>
  );
}

/** Persisted images also cover imports and older projects without candidate records. */
export function imageStepState(
  hasImage: boolean,
  candidates: CandidateStripProps["candidates"],
  busy: boolean,
): "ready" | "review" | "waiting" | "missing" {
  const usable = candidates.filter(
    (item) =>
      item.state === "succeeded" &&
      item.filePath &&
      item.gateStatus !== "fail" &&
      item.gateStatus !== "stale",
  );
  if (usable.some((item) => item.selected)) return "ready";
  if (usable.length) return "review";
  if (hasImage && !candidates.some((item) => item.selected)) return "ready";
  return busy ? "waiting" : "missing";
}
