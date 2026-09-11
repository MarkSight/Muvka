"use client";

import type { MediaCandidate } from "@/components/MediaCandidateStrip";
import { PromptDiffReview } from "@/components/PromptDiffReview";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";

export function candidatePrompt(candidate: MediaCandidate): string | null {
  if (candidate.prompt != null) return candidate.prompt;
  if (!candidate.generationSnapshotRef) return null;
  try {
    const snapshot: unknown = JSON.parse(candidate.generationSnapshotRef);
    if (!snapshot || typeof snapshot !== "object" || !("prompt" in snapshot)) return null;
    const prompt = snapshot.prompt;
    return prompt &&
      typeof prompt === "object" &&
      "final" in prompt &&
      typeof prompt.final === "string"
      ? prompt.final
      : null;
  } catch {
    return null;
  }
}

export function CanvasCandidateDetails({
  candidates,
  prompt,
  onApply,
}: {
  candidates: MediaCandidate[];
  prompt: string;
  onApply: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const [candidateId, setCandidateId] = useState("");
  const candidate = candidates.find((item) => item.id === candidateId);
  if (!candidates.length) return null;
  const historical = candidate ? candidatePrompt(candidate) : null;
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-xs">
        <span>{t.canvasCandidateDetails}</span>
        <select
          className="input w-full"
          value={candidateId}
          onChange={(event) => setCandidateId(event.target.value)}
        >
          <option value="">{t.canvasComparePrompt}</option>
          {candidates.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1} · {item.model ?? item.remoteModel ?? t.canvasUnknownModel}
              {item.selected ? " ✓" : ""}
            </option>
          ))}
        </select>
      </label>
      {candidate && (
        <>
          <p className="break-all text-[10px] text-zinc-400">
            {candidate.model ??
              ([candidate.remoteProviderId, candidate.remoteModel].filter(Boolean).join("::") ||
                t.canvasUnknownModel)}
          </p>
          {historical !== null ? (
            <PromptDiffReview
              before={prompt}
              after={historical}
              status="ready"
              onAccept={(value) => {
                onApply(value);
                setCandidateId("");
              }}
              onDiscard={() => setCandidateId("")}
            />
          ) : (
            <p className="text-xs text-zinc-500">{t.canvasNoPromptSnapshot}</p>
          )}
        </>
      )}
    </div>
  );
}
