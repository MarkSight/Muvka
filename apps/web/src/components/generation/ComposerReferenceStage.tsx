"use client";

/**
 * Reference stage (首页生成卡重设计 2026-09-24).
 *
 * Renders the references the current creation route needs as *visual slots*
 * instead of a text list: frame routes show named frame slots (首帧 / 尾帧 /
 * 源视频) that are filled by clicking them; the multi-reference route shows a
 * thumbnail pool with a live `count / max` from the mode capability. Every
 * tile is a real button with an i18n accessible name; reordering keeps the
 * ReferenceTray button contract (no drag-only affordance).
 *
 * Inputs whose role the route does not use (e.g. left over after a route
 * switch) are still shown — marked `data-orphan` — so nothing disappears
 * silently (D-009); the composer's confirmed-removal flow explains them.
 */

import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type { GenerationInputRole, GenerationRecipeInput } from "@markartland/shared";
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Clapperboard,
  ImagePlus,
  Library,
  Plus,
  X,
} from "lucide-react";
import { referenceRoleLabel } from "./ReferenceTray";
import { type ReferenceSlotPlan, referenceKindOf } from "./creationCatalogModel";
import { referenceInputKey } from "./creationComposerModel";

export function frameSlotLabel(t: Dict, role: GenerationInputRole): string {
  if (role === "first_frame") return t.generationComposerSlotFirstFrame;
  if (role === "last_frame") return t.generationComposerSlotLastFrame;
  if (role === "edit_target") return t.generationComposerSlotEditTarget;
  return referenceRoleLabel(t, role);
}

function ReferenceThumb({ input }: { input: GenerationRecipeInput }) {
  const kind = referenceKindOf(input);
  if (kind === "image") {
    return (
      <img
        className="gc-ref-media"
        src={mediaVersionUrl(input.mediaVersionId)}
        alt=""
        loading="lazy"
      />
    );
  }
  if (kind === "video") {
    return (
      <span className="gc-ref-media gc-ref-media-icon" aria-hidden="true">
        <Clapperboard size={20} />
      </span>
    );
  }
  return (
    <span className="gc-ref-media gc-ref-media-icon" aria-hidden="true">
      <AudioLines size={20} />
    </span>
  );
}

export interface ComposerReferenceStageProps {
  inputs: readonly GenerationRecipeInput[];
  plan: ReferenceSlotPlan;
  /** Keys flagged by the conflict flow (outlined). */
  conflictKeys: ReadonlySet<string>;
  uploadPending?: boolean;
  /**
   * Open the file dialog for a frame slot (`role`) or the pool (`undefined`).
   * Absent when no upload transport is wired: references still render, the
   * empty slots and the add tile do not pretend to be pickers.
   */
  onPick?: (role?: GenerationInputRole) => void;
  onOpenLibrary?: () => void;
  onRemove: (key: string) => void;
  onMove: (ordinal: number, delta: -1 | 1) => void;
}

export function ComposerReferenceStage(props: ComposerReferenceStageProps) {
  const { t } = useI18n();
  const ordered = [...props.inputs].sort((a, b) => a.ordinal - b.ordinal);
  const frameRoles = new Set(props.plan.frames);
  const pool = ordered.filter((input) => !frameRoles.has(input.role));
  const poolFull = pool.length >= props.plan.pool.max;

  const removeButton = (input: GenerationRecipeInput, name: string) => (
    <button
      type="button"
      className="gc-ref-remove"
      aria-label={`${t.generationComposerReferenceRemove} · ${name}`}
      onClick={() => props.onRemove(referenceInputKey(input))}
    >
      <X size={12} aria-hidden="true" />
    </button>
  );

  return (
    <div className="gc-stage" data-reference-tray="true">
      {props.plan.frames.map((role, index) => {
        const filled = ordered.find((input) => input.role === role);
        const name = frameSlotLabel(t, role);
        return (
          <div key={role} className="gc-slot-wrap">
            {index > 0 && <span className="gc-slot-link" aria-hidden="true" />}
            <div
              className="gc-slot"
              data-slot={role}
              data-filled={filled ? "true" : undefined}
              data-reference-role={filled?.role}
              data-conflict={
                filled && props.conflictKeys.has(referenceInputKey(filled)) ? "true" : undefined
              }
            >
              <button
                type="button"
                className="gc-slot-button"
                aria-label={interpolateMessage(t.generationComposerSlotUpload, { slot: name })}
                disabled={props.uploadPending === true || !props.onPick}
                onClick={() => props.onPick?.(role)}
              >
                {filled ? (
                  <ReferenceThumb input={filled} />
                ) : (
                  <ImagePlus size={20} aria-hidden="true" />
                )}
              </button>
              <span className="gc-slot-label">{name}</span>
              {filled && removeButton(filled, name)}
            </div>
          </div>
        );
      })}

      {(props.plan.pool.max > 0 || pool.length > 0) && (
        <ul className="gc-pool" aria-label={t.generationComposerReferencesLabel}>
          {pool.map((input, index) => {
            const name = `${referenceRoleLabel(t, input.role)} #${input.ordinal + 1}`;
            return (
              <li
                key={referenceInputKey(input)}
                className="gc-ref"
                data-reference-role={input.role}
                data-orphan={props.plan.pool.max === 0 ? "true" : undefined}
                data-conflict={
                  props.conflictKeys.has(referenceInputKey(input)) ? "true" : undefined
                }
              >
                <ReferenceThumb input={input} />
                <span className="gc-ref-badge">{index + 1}</span>
                {removeButton(input, name)}
                {pool.length > 1 && (
                  <span className="gc-ref-order">
                    <button
                      type="button"
                      aria-label={t.generationComposerReferenceMoveUp}
                      disabled={index === 0}
                      onClick={() => props.onMove(input.ordinal, -1)}
                    >
                      <ArrowLeft size={11} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={t.generationComposerReferenceMoveDown}
                      disabled={index === pool.length - 1}
                      onClick={() => props.onMove(input.ordinal, 1)}
                    >
                      <ArrowRight size={11} aria-hidden="true" />
                    </button>
                  </span>
                )}
              </li>
            );
          })}
          {props.onPick && props.plan.pool.max > 0 && !poolFull && (
            <li className="gc-ref gc-ref-add">
              <button
                type="button"
                className="gc-slot-button"
                aria-label={t.generationComposerPoolAdd}
                disabled={props.uploadPending === true}
                onClick={() => props.onPick?.()}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            </li>
          )}
          {props.plan.pool.max > 0 && (
            <li className="gc-pool-count" aria-hidden="true">
              {interpolateMessage(t.generationComposerPoolCount, {
                count: String(pool.length),
                max: String(props.plan.pool.max),
              })}
            </li>
          )}
        </ul>
      )}

      {props.onOpenLibrary && (
        <button type="button" className="gc-library" onClick={props.onOpenLibrary}>
          <Library size={14} aria-hidden="true" />
          <span>{t.generationComposerFromLibrary}</span>
        </button>
      )}
    </div>
  );
}
