"use client";

/**
 * 镜头运动预设与强度的选择控件。
 *
 * 数据通道：受控 —— 当前取值来自 props，改动经 `onChange` 整对（movement + intensity）上抛；组件内
 * 不发请求、不落库，生成参数的拼装与提交归父级。
 * 边界：走位编排归 `BlockingEditor`，关键帧归 `KeyframeEditor`，本组件只管这两组枚举的选择。
 * 状态集合：无 loading / empty / error；选中态由当前值与枚举比较得出。
 * 响应式：预设网格 `grid-cols-3 sm:grid-cols-5`——窄屏三列、≥640px 五列。动画：无。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 运镜预设的取值域。 */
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
/** 预设的渲染顺序，必须覆盖 `CameraPreset` 的全部取值——`shotControlComponents.test.ts` 逐个核对这
 * 些字面量，漏一个就失败。 */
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

/**
 * 运镜控件：一行强度按钮 + 一组预设按钮。
 *
 * 选中态与强度都从 props 判定，不保存内部副本；点击任一按钮都会把另一维度的当前值一起带回，
 * 因此父级拿到的一直是完整的 `{ movement, intensity }` 对。
 * 文案走 `cameraMovement_*` / `cameraIntensity_*` 字典键；缺键时预设按钮回落显示枚举值。
 */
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
        <h3 className="text-12 font-medium text-fg-muted">{t.cameraMovement}</h3>
        <div className="flex gap-1">
          {(["low", "medium", "high"] as const).map((value) => (
            <button
              type="button"
              key={value}
              className={value === intensity ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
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
            className={value === movement ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
            onClick={() => onChange({ movement: value, intensity })}
          >
            {t[`cameraMovement_${value}` as keyof typeof t] ?? value}
          </button>
        ))}
      </div>
    </section>
  );
}
