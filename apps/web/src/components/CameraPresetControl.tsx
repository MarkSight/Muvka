"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export type CameraPreset =
  | "static"
  | "pan_left"
  | "pan_right"
  | "tilt_up"
  | "tilt_down"
  | "push_in"
  | "pull_out"
  | "tracking"
  | "handheld"
  | "crane"
  | "orbit"
  | "zoom_in"
  | "zoom_out";
const PRESETS: CameraPreset[] = [
  "static",
  "pan_left",
  "pan_right",
  "tilt_up",
  "tilt_down",
  "push_in",
  "pull_out",
  "tracking",
  "handheld",
  "crane",
  "orbit",
  "zoom_in",
  "zoom_out",
];

export function CameraPresetControl({
  movement,
  intensity,
  onChange,
}: {
  movement: CameraPreset;
  intensity: "low" | "medium" | "high";
  onChange: (value: { movement: CameraPreset; intensity: "low" | "medium" | "high" }) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="space-y-2" data-testid="camera-preset-control">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium text-zinc-300">{t.cameraMovement}</h3>
        <div className="flex gap-1">
          {(["low", "medium", "high"] as const).map((value) => (
            <button
              type="button"
              key={value}
              className={
                value === intensity
                  ? "btn px-2 py-1 text-[11px]"
                  : "btn-ghost px-2 py-1 text-[11px]"
              }
              onClick={() => onChange({ movement, intensity: value })}
            >
              {t[`cameraIntensity_${value}`]}
            </button>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
        {PRESETS.map((value) => (
          <button
            type="button"
            key={value}
            className={
              value === movement ? "btn px-2 py-1 text-[11px]" : "btn-ghost px-2 py-1 text-[11px]"
            }
            onClick={() => onChange({ movement: value, intensity })}
          >
            {t[`cameraMovement_${value}` as keyof typeof t] ?? value}
          </button>
        ))}
      </div>
    </section>
  );
}
