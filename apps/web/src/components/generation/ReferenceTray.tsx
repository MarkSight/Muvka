"use client";

/**
 * Reference tray (首页会话式生成与项目选择 D-002 #2/D-014, T-E06-F06-036;
 * 20260925 输入卡重设计：行式列表改为缩略图条; 20260925 反馈 图2/图3:
 * 缩略图条改为重叠牌堆).
 *
 * Per the reference screenshots the upload spot itself becomes the compressed
 * previews: each reference renders as a small thumbnail tile beside the upload
 * box instead of a text row. Image inputs show the stored media through the
 * authorized media entry (`/api/media-versions/[id]`, browser-scaled); video
 * and audio inputs render a kind tile. The role label and one-based ordinal
 * stay available as the tile's accessible text; drag-and-drop reordering is
 * deliberately not offered — the composer keeps its reference state
 * (`recipe.inputs`) and the tray only renders it and reports `onRemove(key)`.
 *
 * 图2/图3 deck behaviour: the tiles overlap as a card deck (top card fully
 * visible, later cards peeking a sliver to the right) instead of stacking as a
 * column. Hovering or focusing the deck fans it into a row, and hovering one
 * tile lifts a non-interactive detail preview with the role tag above it.
 * 20260925 反馈: the deck displays at most five cards — references beyond the
 * fifth stay hidden (CSS `visibility`), so neither the deck nor its hover fan
 * ever grows with the reference count. The deck geometry itself lives in
 * creationHome.css via the `--ref-*` custom properties set here.
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import { Film, Music, X } from "lucide-react";
import type { CSSProperties } from "react";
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
  /** Remove request by identity key (`versionId:role`); the parent recomputes. */
  onRemove: (key: string) => void;
}

/** Display kind of a tile, derived from the reference role. */
function inputMediaKind(role: GenerationInputRole): "image" | "video" | "audio" {
  if (role === "reference_video") return "video";
  if (role === "reference_audio") return "audio";
  return "image";
}

/*
 * 图2/图3 deck geometry, shared with the composer: the attachments column and
 * the tray root both carry these custom properties so the upload chip (a tray
 * sibling) can ride the fan-out via CSS.
 *
 * 20260925 反馈: the deck shows at most FIVE cards — the CSS hides the sixth
 * and later tiles outright (`.generation-composer-thumb:nth-child(n + 6)`), so
 * the cascade cap of 4 below is both the layout cap and the visibility cap,
 * and `--ref-last` (the chip's fan-ride anchor) is capped to the same 4: the
 * chip rides to the 5th card, never past it. Because only five cards ever
 * fan out, the fan gap is a constant 72px (the old 640/count shrink only
 * existed to keep unbounded rows on the card).
 *
 * The cascade cap of 4 must also stay in sync with the CSS gutter that
 * reserves the deck's final 104px footprint (`--ref-sliver-max` on
 * `.generation-composer-body`) — growing `--ref-cascade`/`--ref-last` beyond
 * it would move the prompt again.
 */
export function referenceDeckStyle(inputs: readonly GenerationRecipeInput[]): CSSProperties {
  const count = inputs.length;
  const cascade = Math.min(Math.max(count - 1, 0), 4);
  return {
    "--ref-cascade": cascade,
    "--ref-last": cascade,
    "--ref-fan": "72px",
  } as CSSProperties;
}

export function ReferenceTray(props: ReferenceTrayProps) {
  const { t } = useI18n();
  const ordered = [...props.inputs].sort((a, b) => a.ordinal - b.ordinal);
  if (ordered.length === 0) return null;

  return (
    <div
      className="generation-composer-references"
      data-reference-tray="true"
      style={referenceDeckStyle(props.inputs)}
    >
      <ul className="generation-composer-thumb-list">
        {ordered.map((input, index) => {
          const label = input.label ?? input.mediaVersionId;
          const kind = inputMediaKind(input.role);
          const meta = `${referenceRoleLabel(t, input.role)} · #${input.ordinal + 1}`;
          return (
            <li
              key={referenceInputKey(input)}
              className="generation-composer-thumb"
              data-reference-role={input.role}
              data-reference-thumb="true"
              title={`${label} · ${meta}`}
              style={{ "--ref-i": index } as CSSProperties}
            >
              {kind === "image" ? (
                <img
                  src={mediaVersionUrl(input.mediaVersionId)}
                  alt={`${label} ${meta}`}
                  loading="lazy"
                />
              ) : (
                <span className="generation-composer-thumb-kind" aria-hidden="true">
                  {kind === "video" ? <Film size={20} /> : <Music size={20} />}
                </span>
              )}
              {/* 图3: non-interactive detail preview floating above the card
                  while it is hovered or keyboard-focused. */}
              <span
                className="generation-composer-thumb-zoom"
                data-reference-zoom="true"
                aria-hidden="true"
              >
                {kind === "image" ? (
                  <img src={mediaVersionUrl(input.mediaVersionId)} alt="" loading="lazy" />
                ) : (
                  <span className="generation-composer-thumb-zoom-kind" aria-hidden="true">
                    {kind === "video" ? <Film size={36} /> : <Music size={36} />}
                  </span>
                )}
                <span className="generation-composer-thumb-zoom-tag">{meta}</span>
              </span>
              <span className="sr-only">{meta}</span>
              <button
                type="button"
                className="generation-composer-thumb-remove"
                aria-label={t.generationComposerReferenceRemove}
                onClick={() => props.onRemove(referenceInputKey(input))}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
