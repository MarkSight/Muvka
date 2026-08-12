"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export interface KeyframeValue {
  sourceKind: "asset" | "derived_asset" | "storyboard_image";
  sourceId: string;
  holdSec: number;
  segmentNote: string;
}

export function KeyframeEditor({
  keyframes,
  onChange,
  onSave,
  modelSupportsMultiKeyframe,
}: {
  keyframes: KeyframeValue[];
  onChange: (keyframes: KeyframeValue[]) => void;
  onSave: () => void;
  modelSupportsMultiKeyframe: boolean;
}) {
  const { t } = useI18n();
  const add = () =>
    onChange([...keyframes, { sourceKind: "asset", sourceId: "", holdSec: 1, segmentNote: "" }]);
  return (
    <section className="space-y-2" data-testid="keyframe-editor">
      <h3 className="text-xs font-medium text-zinc-300">{t.keyframes}</h3>
      {!modelSupportsMultiKeyframe && (
        <p className="text-xs text-amber-400">{t.modelDoesNotSupportKeyframes}</p>
      )}
      <div className="space-y-2">
        {keyframes.map((frame, index) => (
          <div
            className="grid gap-2 rounded border border-edge p-2 sm:grid-cols-[8rem_1fr_5rem]"
            key={`${frame.sourceId}-${index}`}
          >
            <select
              className="input"
              value={frame.sourceKind}
              onChange={(event) =>
                onChange(
                  keyframes.map((item, itemIndex) =>
                    itemIndex === index
                      ? { ...item, sourceKind: event.target.value as KeyframeValue["sourceKind"] }
                      : item,
                  ),
                )
              }
            >
              <option value="asset">asset</option>
              <option value="derived_asset">derived</option>
              <option value="storyboard_image">storyboard</option>
            </select>
            <div className="space-y-1">
              <input
                className="input w-full"
                value={frame.sourceId}
                placeholder={t.prompt}
                onChange={(event) =>
                  onChange(
                    keyframes.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, sourceId: event.target.value } : item,
                    ),
                  )
                }
              />
              <input
                className="input w-full"
                value={frame.segmentNote}
                placeholder={t.segmentPrompt}
                onChange={(event) =>
                  onChange(
                    keyframes.map((item, itemIndex) =>
                      itemIndex === index ? { ...item, segmentNote: event.target.value } : item,
                    ),
                  )
                }
              />
            </div>
            <label className="text-[11px] text-zinc-500">
              {t.holdDuration}
              <input
                className="input mt-1 w-full"
                type="number"
                min={1}
                max={6}
                value={frame.holdSec}
                onChange={(event) =>
                  onChange(
                    keyframes.map((item, itemIndex) =>
                      itemIndex === index
                        ? {
                            ...item,
                            holdSec: Math.max(1, Math.min(6, Number(event.target.value) || 1)),
                          }
                        : item,
                    ),
                  )
                }
              />
            </label>
          </div>
        ))}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-xs"
          disabled={keyframes.length >= 10}
          onClick={add}
        >
          {t.addKeyframe}
        </button>
        <button
          type="button"
          className="btn px-2 py-1 text-xs"
          disabled={keyframes.length < 2 || keyframes.length > 10}
          onClick={onSave}
        >
          {t.save}
        </button>
      </div>
    </section>
  );
}
