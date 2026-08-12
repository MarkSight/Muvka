"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export function ShotAudioPanel({
  characterBindings,
  bgm,
  sfx,
  onCharacterVoiceChange,
  onBgmChange,
  onSfxChange,
  ttsProviderAvailable,
}: {
  characterBindings: { character: string; voice: string }[];
  bgm: string | null;
  sfx: string[];
  onCharacterVoiceChange: (character: string, voice: string) => void;
  onBgmChange: (assetId: string | null) => void;
  onSfxChange: (assetIds: string[]) => void;
  ttsProviderAvailable: boolean;
}) {
  const { t } = useI18n();
  return (
    <section className="space-y-2" data-testid="shot-audio-panel">
      <h3 className="text-xs font-medium text-zinc-300">{t.shotAudio}</h3>
      <div className="space-y-1">
        {characterBindings.map((binding) => (
          <div className="flex items-center gap-2 text-xs" key={binding.character}>
            <span className="min-w-0 flex-1 truncate">{binding.character}</span>
            <button
              type="button"
              className="btn-ghost px-2 py-1 text-[11px]"
              disabled={!ttsProviderAvailable}
              onClick={() => onCharacterVoiceChange(binding.character, binding.voice)}
            >
              {binding.voice || t.audio}
            </button>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-xs"
          onClick={() => onBgmChange(bgm)}
        >
          {t.audio}
        </button>
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-xs"
          onClick={() => onSfxChange(sfx)}
        >
          {t.audio}
        </button>
      </div>
      {!ttsProviderAvailable && <p className="text-xs text-zinc-500">{t.notConfigured}</p>}
    </section>
  );
}
