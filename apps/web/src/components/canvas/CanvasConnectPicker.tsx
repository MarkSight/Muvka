"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useMemo, useState } from "react";
import { type CanvasNodeKind, compatibleCreateKinds, connectionPayload } from "./canvasGraph";

/*
 * Waterfall's connection entry point (D-019): the waterfall has no port
 * drag, so a card's "connect to…" secondary action opens this picker
 * instead. It only lists legal targets (double-judged the same way the graph
 * view's port-drag does) and hands the resulting payload back to the caller
 * — the existing link mutation in InfiniteCanvas.tsx does the actual write.
 * canvasGraph.ts's connection contract is read-only here, never modified.
 */

export interface CanvasConnectCandidate {
  id: string;
  kind: CanvasNodeKind;
  refId: string;
  title: string;
}

export interface CanvasConnectSource {
  id: string;
  kind: CanvasNodeKind;
  refId: string;
  title: string;
}

export interface CanvasConnectPickerProps {
  source: CanvasConnectSource;
  /** the full candidate pool (e.g. all nodes in the episode); this component narrows it itself */
  candidates: CanvasConnectCandidate[];
  onConnect: (payload: Record<string, unknown>) => void;
  onClose: () => void;
}

export function CanvasConnectPicker({
  source,
  candidates,
  onConnect,
  onClose,
}: CanvasConnectPickerProps) {
  const { t } = useI18n();
  const [keyword, setKeyword] = useState("");

  const legalTargets = useMemo(() => {
    const allowedKinds = new Set(compatibleCreateKinds(source.kind));
    return candidates.filter(
      (candidate) =>
        candidate.id !== source.id &&
        allowedKinds.has(candidate.kind as ReturnType<typeof compatibleCreateKinds>[number]) &&
        connectionPayload(source, candidate) !== null,
    );
  }, [source, candidates]);

  const filtered = keyword.trim()
    ? legalTargets.filter((candidate) =>
        candidate.title.toLowerCase().includes(keyword.trim().toLowerCase()),
      )
    : legalTargets;

  return (
    <div
      data-testid="canvas-connect-picker"
      className="absolute z-40 w-64 space-y-2 rounded-xl border border-line bg-raised p-2 shadow-menu"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="truncate text-13 font-medium text-fg-heading" title={source.title}>
          {t.canvasConnectTo}
        </p>
        <button
          type="button"
          className="btn-ghost btn-xs"
          onClick={onClose}
          aria-label={t.close}
          title={t.close}
        >
          ×
        </button>
      </div>
      <input
        className="input text-13"
        placeholder={t.canvasSearchPlaceholder}
        value={keyword}
        onChange={(event) => setKeyword(event.target.value)}
      />
      <div className="max-h-64 space-y-1 overflow-y-auto">
        {filtered.length === 0 && <p className="px-1 text-11 text-fg-subtle">{t.empty}</p>}
        {filtered.map((candidate) => {
          const payload = connectionPayload(source, candidate);
          return (
            <button
              key={candidate.id}
              type="button"
              className="btn-ghost btn-sm w-full justify-start truncate rounded-lg"
              onClick={() => payload && onConnect(payload)}
            >
              {candidate.title}
            </button>
          );
        })}
      </div>
    </div>
  );
}
