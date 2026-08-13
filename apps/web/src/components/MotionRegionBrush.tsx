"use client";

import { useI18n } from "@/lib/i18n/provider";
import type { MotionRegion } from "@markartland/shared";
import React from "react";

const AXIS = [-100, -50, 0, 50, 100];
export function MotionRegionBrush({
  regions,
  onChange,
  maxRegions = 5,
}: { regions: MotionRegion[]; onChange: (regions: MotionRegion[]) => void; maxRegions?: number }) {
  const { t } = useI18n();
  const add = () =>
    onChange([
      ...regions,
      {
        id: `region-${regions.length + 1}`,
        label: "",
        anchor: { x: 0.5, y: 0.5 },
        horizontal: 0,
        vertical: 0,
        proximity: 0,
      },
    ]);
  return (
    <section className="space-y-2" data-testid="motion-region-brush">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-medium text-zinc-300">{t.motionRegions}</h3>
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-[11px]"
          disabled={regions.length >= maxRegions}
          onClick={add}
        >
          {t.addMotionRegion} ({regions.length}/{maxRegions})
        </button>
      </div>
      {regions.map((region, index) => (
        <div key={region.id} className="rounded border border-edge p-2">
          <div className="flex gap-2">
            <input
              className="input min-w-0 flex-1"
              value={region.label}
              placeholder={t.nameLabel}
              onChange={(event) =>
                onChange(
                  regions.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, label: event.target.value } : item,
                  ),
                )
              }
            />
            <button
              type="button"
              className="btn-ghost px-2 py-1 text-[11px]"
              onClick={() => onChange(regions.filter((_, itemIndex) => itemIndex !== index))}
            >
              {t.removeMotionRegion}
            </button>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2">
            {(["horizontal", "vertical", "proximity"] as const).map((axis) => (
              <label className="text-[11px] text-zinc-500" key={axis}>
                {t[axis]}
                <select
                  className="input mt-1 w-full"
                  value={region[axis]}
                  onChange={(event) =>
                    onChange(
                      regions.map((item, itemIndex) =>
                        itemIndex === index
                          ? { ...item, [axis]: Number(event.target.value) }
                          : item,
                      ),
                    )
                  }
                >
                  {AXIS.map((value) => (
                    <option key={value} value={value}>
                      {value > 0 ? `+${value}` : value}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
