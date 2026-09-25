"use client";

/**
 * D-014/D-015: prompt presets and per-targetKind history, backed by
 * `genBarHistory.ts` (localStorage only - no server table). Presets are
 * user-named and overwrite on the same name; history is a rolling window
 * written only after a successful generation/accept. This panel only reads and
 * offers the entries back through `onUseText` - it never edits the prompt itself.
 */

import {
  type PromptPreset,
  deletePreset,
  listHistory,
  listPresets,
  savePreset,
} from "@/lib/client/genBarHistory";
import { useI18n } from "@/lib/i18n/provider";
import type { PromptTargetKind } from "@markartland/shared";
import { useEffect, useState } from "react";

export function PromptPresetPanel({
  projectId,
  targetKind,
  currentText,
  onUseText,
}: {
  projectId: string;
  targetKind: PromptTargetKind;
  currentText?: string;
  onUseText: (text: string) => void;
}) {
  const { t } = useI18n();
  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [presetName, setPresetName] = useState("");

  useEffect(() => {
    setPresets(listPresets(projectId));
    setHistory(listHistory(projectId, targetKind));
  }, [projectId, targetKind]);

  // Mutations write localStorage directly, then re-read into state here.
  function reload() {
    setPresets(listPresets(projectId));
    setHistory(listHistory(projectId, targetKind));
  }

  function handleSave() {
    if (!currentText) return;
    savePreset(projectId, presetName, currentText);
    setPresetName("");
    reload();
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <input
          className="input min-w-0 flex-1 rounded-full border border-line bg-black/20 px-2 py-1 text-zinc-200"
          placeholder={t.genBarPresetName}
          value={presetName}
          onChange={(event) => setPresetName(event.target.value)}
        />
        <button
          type="button"
          className="chip bg-accent/20 text-accent hover:bg-accent/30"
          disabled={!currentText || !presetName.trim()}
          onClick={handleSave}
        >
          {t.genBarSavePreset}
        </button>
      </div>

      <div>
        <p className="mb-1 uppercase tracking-wide text-zinc-500">{t.genBarPresets}</p>
        {presets.length === 0 ? (
          <p className="text-zinc-600">{t.genBarHistoryEmpty}</p>
        ) : (
          <ul className="space-y-1">
            {presets.map((preset) => (
              <li key={preset.name} className="flex items-center gap-2">
                <button
                  type="button"
                  className="flex-1 truncate rounded-full border border-line bg-black/20 px-2 py-1 text-left text-zinc-300 hover:bg-accent/10"
                  title={preset.text}
                  onClick={() => onUseText(preset.text)}
                >
                  {preset.name}
                </button>
                <button
                  type="button"
                  className="text-zinc-600 hover:text-status-danger-fg"
                  onClick={() => {
                    deletePreset(projectId, preset.name);
                    reload();
                  }}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <p className="mb-1 uppercase tracking-wide text-zinc-500">{t.genBarHistory}</p>
        {history.length === 0 ? (
          <p className="text-zinc-600">{t.genBarHistoryEmpty}</p>
        ) : (
          <ul className="space-y-1">
            {history.map((entry, index) => (
              <li key={`${index}-${entry.slice(0, 8)}`}>
                <button
                  type="button"
                  className="w-full truncate rounded-full border border-line bg-black/20 px-2 py-1 text-left text-zinc-300 hover:bg-accent/10"
                  title={entry}
                  onClick={() => onUseText(entry)}
                >
                  {entry}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
