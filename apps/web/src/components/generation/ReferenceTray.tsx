"use client";

/**
 * Reference tray (首页会话式生成与项目选择 D-002 #2/D-014, T-E06-F06-036).
 *
 * Extracted verbatim from GenerationComposer's reference block so the tray is
 * a named owner (D-012 tree) wired to the composer's existing reference state
 * (`recipe.inputs`) — the composer keeps the state, the tray only renders it
 * and reports `onMove(ordinal, delta)` / `onRemove(key)`. The DOM/class/aria
 * contract is unchanged (role label + ordinal, 44px up/down reorder buttons —
 * drag-and-drop is deliberately not implemented, buttons are the a11y-first
 * ordering affordance — and an explicit remove button).
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { referenceInputKey } from "./creationComposerModel";

/** i18n label for a reference role (shared with the asset picker cards). */
export function referenceRoleLabel(t: Dict, role: GenerationInputRole): string {
  switch (role) {
    case "first_frame":
      return t.generationComposerRoleFirstFrame;
    case "last_frame":
      return t.generationComposerRoleLastFrame;
    case "reference_image":
      return t.generationComposerRoleReferenceImage;
    case "reference_video":
      return t.generationComposerRoleReferenceVideo;
    case "reference_audio":
      return t.generationComposerRoleReferenceAudio;
    case "edit_target":
      return t.generationComposerRoleEditTarget;
  }
}

export interface ReferenceTrayProps {
  /** The draft's reference inputs (composer-owned state, D-016). */
  inputs: readonly GenerationRecipeInput[];
  /** One-slot reorder request (-1 up / +1 down); the parent recomputes. */
  onMove: (ordinal: number, delta: -1 | 1) => void;
  /** Remove request by identity key (`versionId:role`); the parent recomputes. */
  onRemove: (key: string) => void;
}

export function ReferenceTray(props: ReferenceTrayProps) {
  const { t } = useI18n();
  const ordered = [...props.inputs].sort((a, b) => a.ordinal - b.ordinal);
  if (ordered.length === 0) return null;

  return (
    <div className="generation-composer-references" data-reference-tray="true">
      <span className="generation-composer-field-label">{t.generationComposerReferencesLabel}</span>
      <ul className="generation-composer-reference-list">
        {ordered.map((input, index) => (
          <li
            key={referenceInputKey(input)}
            className="generation-composer-reference"
            data-reference-role={input.role}
          >
            <span className="min-w-0 flex-1 break-words">
              {input.label ?? input.mediaVersionId}
            </span>
            <span className="shrink-0 text-xs text-zinc-400">
              {referenceRoleLabel(t, input.role)} · #{input.ordinal + 1}
            </span>
            <button
              type="button"
              aria-label={t.generationComposerReferenceMoveUp}
              disabled={index === 0}
              onClick={() => props.onMove(input.ordinal, -1)}
            >
              <ArrowUp size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t.generationComposerReferenceMoveDown}
              disabled={index === ordered.length - 1}
              onClick={() => props.onMove(input.ordinal, 1)}
            >
              <ArrowDown size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t.generationComposerReferenceRemove}
              onClick={() => props.onRemove(referenceInputKey(input))}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
