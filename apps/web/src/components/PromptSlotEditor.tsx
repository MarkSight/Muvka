"use client";

/**
 * D-010~D-012: structured-slot <-> free-text editor aid. `textToSlots` is
 * heuristic; when it fails the slot view is disabled and the free-text view
 * stays authoritative (no half-baked slots are ever produced). Editing any
 * field re-renders a read-only preview through `slotsToText`; only "apply"
 * writes back to the caller, after which free text is the single source of truth.
 */

import { useI18n } from "@/lib/i18n/provider";
import {
  PROMPT_SLOT_KEYS,
  type PromptSlotKey,
  type PromptSlots,
  slotsToText,
  textToSlots,
} from "@markartland/shared";
import { useEffect, useState } from "react";

const SLOT_LABEL_KEY: Record<PromptSlotKey, keyof ReturnType<typeof useI18n>["t"]> = {
  subject: "slotSubject",
  action: "slotAction",
  scene: "slotScene",
  camera: "slotCamera",
  style: "slotStyle",
  audio: "slotAudio",
};

export function PromptSlotEditor({
  text,
  onApply,
}: {
  text: string;
  onApply: (text: string) => void;
}) {
  const { t } = useI18n();
  const parsed = textToSlots(text);
  const [slots, setSlots] = useState<PromptSlots>(parsed.slots ?? {});

  useEffect(() => {
    const next = textToSlots(text);
    setSlots(next.slots ?? {});
  }, [text]);

  if (!parsed.ok) {
    return <p className="text-xs text-zinc-500">{t.genBarSlotsUnparseable}</p>;
  }

  const preview = slotsToText(slots);

  return (
    <div className="space-y-2 rounded-xl border border-line bg-panel p-3">
      <div className="grid grid-cols-2 gap-2">
        {PROMPT_SLOT_KEYS.map((key) => (
          <label key={key} className="flex flex-col gap-1 text-xs">
            <span className="text-zinc-500">{t[SLOT_LABEL_KEY[key]]}</span>
            <input
              className="input w-full rounded-full border border-line bg-black/20 px-2 py-1 text-zinc-200"
              value={slots[key] ?? ""}
              onChange={(event) => setSlots((prev) => ({ ...prev, [key]: event.target.value }))}
            />
          </label>
        ))}
      </div>
      <div className="text-xs text-zinc-400">
        <p className="mb-1 text-zinc-500">{t.genBarEnhanceLabel}:</p>
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap text-zinc-300">
          {preview || "—"}
        </pre>
      </div>
      <button
        type="button"
        className="w-full rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
        onClick={() => onApply(preview)}
      >
        {t.genBarApplySlots}
      </button>
    </div>
  );
}
