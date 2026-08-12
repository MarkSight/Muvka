"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
export function LipsyncEntry({
  characterAssetTypes,
  availableLipsyncModels,
  audioAssets,
  audioAssetId,
  selectedCandidateId,
  onAudioChange,
  onSubmit,
  pending = false,
}: {
  characterAssetTypes: string[];
  availableLipsyncModels: string[];
  audioAssets: { id: string; name: string }[];
  audioAssetId: string | null;
  selectedCandidateId: string | null;
  onAudioChange: (id: string) => void;
  onSubmit: (audioAssetId: string, expectedSelectedCandidateId: string | null) => void;
  pending?: boolean;
}) {
  const { t } = useI18n();
  if (!characterAssetTypes.includes("character") || availableLipsyncModels.length === 0)
    return null;
  return (
    <section className="space-y-2" data-testid="lipsync-entry">
      <h3 className="text-xs font-medium text-zinc-300">{t.lipsync}</h3>
      <div className="flex gap-2">
        <select
          className="input min-w-0 flex-1"
          value={audioAssetId ?? ""}
          onChange={(event) => onAudioChange(event.target.value)}
        >
          <option value="">{t.audio}</option>
          {audioAssets.map((asset) => (
            <option key={asset.id} value={asset.id}>
              {asset.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn px-2 py-1 text-xs"
          disabled={pending || !audioAssetId || !selectedCandidateId}
          onClick={() => audioAssetId && onSubmit(audioAssetId, selectedCandidateId)}
        >
          {t.lipsync}
        </button>
      </div>
    </section>
  );
}
