"use client";
import { useI18n } from "@/lib/i18n/provider";
import React, { useState } from "react";
export function ContinueFromEndEntry({
  continuityAvailable,
  lastFrameRef,
  unavailableReason,
  onContinue,
}: {
  continuityAvailable: boolean;
  lastFrameRef: string | null;
  unavailableReason?: string;
  onContinue: (lastFrameRef: string, durationSec: number, segmentNote: string) => void;
}) {
  const { t } = useI18n();
  const available = continuityAvailable && lastFrameRef !== null;
  const [durationSec, setDurationSec] = useState(3);
  const [segmentNote, setSegmentNote] = useState("");
  return (
    <div data-testid="continue-from-end-entry" className="space-y-2">
      {available && (
        <div className="grid gap-2 sm:grid-cols-[8rem_1fr]">
          <label className="text-xs text-zinc-400">
            {t.duration}
            <input
              className="input mt-1 w-full"
              type="number"
              min={1}
              max={6}
              value={durationSec}
              onChange={(event) =>
                setDurationSec(Math.max(1, Math.min(6, Number(event.target.value) || 1)))
              }
            />
          </label>
          <label className="text-xs text-zinc-400">
            {t.prompt}
            <input
              className="input mt-1 w-full"
              value={segmentNote}
              onChange={(event) => setSegmentNote(event.target.value)}
            />
          </label>
        </div>
      )}
      <button
        type="button"
        className="btn-ghost px-2 py-1 text-xs"
        disabled={!available}
        title={!available ? (unavailableReason ?? t.notConfigured) : undefined}
        onClick={() => available && onContinue(lastFrameRef, durationSec, segmentNote)}
      >
        {t.continueFromEnd}
      </button>
      {!available && (
        <p className="mt-1 text-xs text-zinc-500">{unavailableReason ?? t.notConfigured}</p>
      )}
    </div>
  );
}
