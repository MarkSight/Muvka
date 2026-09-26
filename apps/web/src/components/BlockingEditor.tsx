"use client";

import { useI18n } from "@/lib/i18n/provider";
import {
  BLOCKING_MAX_ACTORS,
  BLOCKING_STAGE_LIMITS,
  type BlockingActor,
  type PopulatedStoryboardBlocking,
  type StoryboardBlocking,
} from "@markartland/shared";
import { useState } from "react";

const SHOT_SIZES = [
  "extreme_wide",
  "wide",
  "full",
  "medium",
  "medium_close",
  "close_up",
  "extreme_close_up",
] as const;

/** Default layout offered when the shot has no blocking yet (`{}`). */
export function defaultBlocking(): PopulatedStoryboardBlocking {
  return {
    version: 1,
    stage: { widthM: 10, depthM: 8 },
    actors: [],
    camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
  };
}

/** Clamp a marker to the stage bounds — origin is the stage center (A-1). */
export function clampActorPosition(
  position: { x: number; y: number },
  stage: { widthM: number; depthM: number },
): { x: number; y: number } {
  const halfWidth = stage.widthM / 2;
  const halfDepth = stage.depthM / 2;
  return {
    x: Math.min(halfWidth, Math.max(-halfWidth, position.x)),
    y: Math.min(halfDepth, Math.max(-halfDepth, position.y)),
  };
}

/** Move (drag) one actor marker, clamped to the stage. Never mutates the input. */
export function moveActor(
  blocking: PopulatedStoryboardBlocking,
  actorId: string,
  position: { x: number; y: number },
): PopulatedStoryboardBlocking {
  const clamped = clampActorPosition(position, blocking.stage);
  return {
    ...blocking,
    actors: blocking.actors.map((actor) =>
      actor.id === actorId ? { ...actor, x: clamped.x, y: clamped.y } : actor,
    ),
  };
}

export type AddActorResult =
  | { ok: true; blocking: PopulatedStoryboardBlocking }
  | { ok: false; reason: "actor_limit_reached" };

/** Add an actor marker, rejecting once BLOCKING_MAX_ACTORS is reached (no silent truncation). */
export function addActor(
  blocking: PopulatedStoryboardBlocking,
  actor: BlockingActor,
): AddActorResult {
  if (blocking.actors.length >= BLOCKING_MAX_ACTORS) {
    return { ok: false, reason: "actor_limit_reached" };
  }
  return { ok: true, blocking: { ...blocking, actors: [...blocking.actors, actor] } };
}

export function removeActor(
  blocking: PopulatedStoryboardBlocking,
  actorId: string,
): PopulatedStoryboardBlocking {
  return { ...blocking, actors: blocking.actors.filter((actor) => actor.id !== actorId) };
}

function isPopulated(value: StoryboardBlocking): value is PopulatedStoryboardBlocking {
  return "version" in value;
}

function percent(value: number, span: number): number {
  return ((value + span / 2) / span) * 100;
}

export interface BlockingEditorProps {
  /** Controlled value — `{}` means "no blocking yet" (A-D1). */
  value: StoryboardBlocking;
  onChange: (next: StoryboardBlocking) => void;
}

/**
 * Top-down (2.5D) blocking editor: stage + actor markers (drag to move,
 * facing dial, shot size) and the camera pose/motion. D-010. No 3D, no
 * skeletal pose, no multi-keyframe path (see design differences ledger).
 */
export function BlockingEditor({ value, onChange }: BlockingEditorProps) {
  const { t } = useI18n();
  const [addActorError, setAddActorError] = useState<string | null>(null);
  const [draggingActorId, setDraggingActorId] = useState<string | null>(null);

  if (!isPopulated(value)) {
    return (
      <div className="panel space-y-3 p-4 text-sm text-zinc-300">
        <p>{t.blockingEmptyHint}</p>
        <button type="button" className="btn" onClick={() => onChange(defaultBlocking())}>
          {t.blockingAdd}
        </button>
      </div>
    );
  }

  const blocking = value;
  const { widthM, depthM } = blocking.stage;

  function handleAddActor() {
    const result = addActor(blocking, {
      id: `actor_${Date.now()}_${blocking.actors.length}`,
      assetId: null,
      label: t.blockingActorDefaultLabel.replace("{index}", String(blocking.actors.length + 1)),
      x: 0,
      y: 0,
      facingDeg: 0,
    });
    if (!result.ok) {
      setAddActorError(t.blockingActorLimitError.replace("{max}", String(BLOCKING_MAX_ACTORS)));
      return;
    }
    setAddActorError(null);
    onChange(result.blocking);
  }

  function stagePointToMeters(event: React.PointerEvent<HTMLDivElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratioX = (event.clientX - rect.left) / rect.width;
    const ratioY = (event.clientY - rect.top) / rect.height;
    return { x: ratioX * widthM - widthM / 2, y: ratioY * depthM - depthM / 2 };
  }

  return (
    <div className="panel space-y-4 p-4">
      <div className="flex items-center justify-between text-sm text-zinc-300">
        <span>
          {t.blockingStageLabel
            .replace("{width}", String(widthM))
            .replace("{depth}", String(depthM))
            .replace("{min}", String(BLOCKING_STAGE_LIMITS.minM))
            .replace("{max}", String(BLOCKING_STAGE_LIMITS.maxM))}
        </span>
        <button type="button" className="btn-ghost" onClick={() => onChange({})}>
          {t.blockingClear}
        </button>
      </div>

      <div
        aria-label={t.blockingStageAria}
        className="relative aspect-[5/4] w-full rounded-xl border border-line bg-panel"
        onPointerMove={(event) => {
          if (!draggingActorId) return;
          onChange(moveActor(blocking, draggingActorId, stagePointToMeters(event)));
        }}
        onPointerUp={() => setDraggingActorId(null)}
        onPointerLeave={() => setDraggingActorId(null)}
      >
        {blocking.actors.map((actor) => (
          <button
            key={actor.id}
            type="button"
            title={actor.label}
            aria-label={t.blockingActorAria.replace("{label}", actor.label)}
            className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border border-status-success-border bg-status-success/70 text-10 text-white"
            style={{
              left: `${percent(actor.x, widthM)}%`,
              top: `${percent(actor.y, depthM)}%`,
              transform: `translate(-50%, -50%) rotate(${actor.facingDeg}deg)`,
            }}
            onPointerDown={() => setDraggingActorId(actor.id)}
          />
        ))}
        <div
          aria-label={t.blockingCameraAria}
          className="absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-keycap border border-accent bg-accent/70"
          style={{
            left: `${percent(blocking.camera.x, widthM)}%`,
            top: `${percent(blocking.camera.y, depthM)}%`,
          }}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-sm text-zinc-300">
            {t.blockingActorsCount
              .replace("{count}", String(blocking.actors.length))
              .replace("{max}", String(BLOCKING_MAX_ACTORS))}
          </span>
          <button type="button" className="btn-ghost" onClick={handleAddActor}>
            {t.blockingAddActor}
          </button>
        </div>
        {addActorError && <p className="text-xs text-status-danger-fg">{addActorError}</p>}
        <ul className="space-y-1">
          {blocking.actors.map((actor) => (
            <li key={actor.id} className="flex items-center gap-2 text-xs text-zinc-300">
              <span className="min-w-0 flex-1 truncate">{actor.label}</span>
              <span>
                ({actor.x.toFixed(1)}, {actor.y.toFixed(1)})
              </span>
              <span>{actor.facingDeg}°</span>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => onChange(removeActor(blocking, actor.id))}
              >
                {t.blockingRemoveActor}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2 text-xs text-zinc-300">
        <p className="text-sm text-zinc-200">{t.blockingCameraSectionTitle}</p>
        <label className="flex items-center gap-2">
          {t.blockingShotSizeLabel}
          <select
            className="input"
            value={blocking.camera.shotSize}
            onChange={(event) =>
              onChange({
                ...blocking,
                camera: {
                  ...blocking.camera,
                  shotSize: event.target.value as (typeof SHOT_SIZES)[number],
                },
              })
            }
          >
            {SHOT_SIZES.map((size) => (
              <option key={size} value={size}>
                {t[`shotSize_${size}` as keyof typeof t] ?? size}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          {t.blockingFacingLabel}
          <input
            type="range"
            min={0}
            max={359}
            value={blocking.camera.facingDeg}
            onChange={(event) =>
              onChange({
                ...blocking,
                camera: { ...blocking.camera, facingDeg: Number(event.target.value) },
              })
            }
          />
          {blocking.camera.facingDeg}°
        </label>
      </div>
    </div>
  );
}
