"use client";

import { useI18n } from "@/lib/i18n/provider";
import { CameraMovement, ShotSize } from "@muvka/shared/enums";
import { useRef } from "react";

export interface StoryboardShotPatch {
  visualPrompt?: string;
  characterAction?: string;
  durationSec?: number;
  shotSize?: ShotSize;
  cameraMovement?: CameraMovement;
}

export function StoryboardShotEditor({
  row,
  busy,
  error,
  shotSizeLabel,
  cameraMovementLabel,
  onSave,
  onCancel,
}: {
  row: {
    visualPrompt: string;
    durationSec: number;
    videoDesc?: { characterAction?: string; shotSize?: string; cameraMovement?: string };
  };
  busy: boolean;
  error?: string;
  shotSizeLabel: (value: string) => string;
  cameraMovementLabel: (value: string) => string;
  onSave: (patch: StoryboardShotPatch) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  // Compare against the values that opened the editor, not subsequent polling results.
  const original = useRef(row).current;
  const action = original.videoDesc?.characterAction ?? "";
  const size = ShotSize.safeParse(original.videoDesc?.shotSize);
  const movement = CameraMovement.safeParse(original.videoDesc?.cameraMovement);
  return (
    <form
      className="production-shot-editor"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const visualPrompt = String(form.get("visualPrompt") ?? "");
        const characterAction = String(form.get("characterAction") ?? "");
        const durationSec = Number(form.get("durationSec"));
        const shotSize = ShotSize.safeParse(form.get("shotSize"));
        const cameraMovement = CameraMovement.safeParse(form.get("cameraMovement"));
        if (!Number.isFinite(durationSec) || durationSec <= 0) return;
        const patch: StoryboardShotPatch = {};
        if (visualPrompt !== original.visualPrompt) patch.visualPrompt = visualPrompt;
        if (characterAction !== action) patch.characterAction = characterAction;
        if (durationSec !== original.durationSec) patch.durationSec = durationSec;
        if (shotSize.success && shotSize.data !== original.videoDesc?.shotSize)
          patch.shotSize = shotSize.data;
        if (cameraMovement.success && cameraMovement.data !== original.videoDesc?.cameraMovement)
          patch.cameraMovement = cameraMovement.data;
        if (Object.keys(patch).length) onSave(patch);
        else onCancel();
      }}
    >
      <label className="production-editor-wide">
        {t.visualPrompt}
        <textarea
          className="input"
          name="visualPrompt"
          rows={4}
          defaultValue={original.visualPrompt}
        />
      </label>
      <label className="production-editor-wide">
        {t.textField_storyboard_videoDesc_characterAction}
        <textarea className="input" name="characterAction" rows={2} defaultValue={action} />
      </label>
      <label>
        {t.duration}
        <input
          className="input"
          name="durationSec"
          type="number"
          step="any"
          min="0.001"
          required
          defaultValue={original.durationSec}
        />
      </label>
      <label>
        {t.shotSize}
        <select className="input" name="shotSize" defaultValue={size.success ? size.data : ""}>
          <option value="" disabled>
            {t.empty}
          </option>
          {ShotSize.options.map((value) => (
            <option key={value} value={value}>
              {shotSizeLabel(value)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.cameraMovement}
        <select
          className="input"
          name="cameraMovement"
          defaultValue={movement.success ? movement.data : ""}
        >
          <option value="" disabled>
            {t.empty}
          </option>
          {CameraMovement.options.map((value) => (
            <option key={value} value={value}>
              {cameraMovementLabel(value)}
            </option>
          ))}
        </select>
      </label>
      <div className="production-editor-wide production-card-actions">
        <button type="submit" className="btn btn-xs" disabled={busy}>
          {t.save}
        </button>
        <button type="button" className="btn btn-outline btn-xs" disabled={busy} onClick={onCancel}>
          {t.cancel}
        </button>
      </div>
      {error && (
        <p role="alert" className="production-editor-wide text-13 text-status-danger-fg">
          {error}
        </p>
      )}
    </form>
  );
}
