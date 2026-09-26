"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
export interface BackfillCandidate {
  id: string;
  trackId: string;
  state: string;
  filePath: string | null;
  sourceCandidateId?: string | null;
}
export function CandidateBackfillPicker({
  candidates,
  currentTrackId,
  onPick,
}: {
  candidates: BackfillCandidate[];
  currentTrackId: string;
  onPick: (candidateId: string) => void;
}) {
  const { t } = useI18n();
  const available = candidates.filter(
    (candidate) =>
      candidate.trackId !== currentTrackId &&
      candidate.state === "succeeded" &&
      !!candidate.filePath &&
      candidate.sourceCandidateId !== candidate.id,
  );
  return (
    <section className="space-y-2" data-testid="candidate-backfill-picker">
      <h3 className="text-xs font-medium text-fg-muted">{t.backfillCandidate}</h3>
      <p className="text-xs text-fg-subtle">{t.backfillNoCompute}</p>
      {available.length === 0 ? (
        <p className="text-xs text-fg-subtle">{t.empty}</p>
      ) : (
        available.map((candidate) => (
          <button
            type="button"
            key={candidate.id}
            className="btn-ghost btn-xs block w-full text-left"
            onClick={() => onPick(candidate.id)}
          >
            {candidate.id}
          </button>
        ))
      )}
    </section>
  );
}
