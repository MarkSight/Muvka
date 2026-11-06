"use client";

/**
 * 视角参数选择控件：水平角 / 俯仰角滑杆（15° 步进）+ 景别 / 焦距分段。
 *
 * 数据通道：受控——取值来自 `value`，改动经 `onChange` 整份 `ViewAngleSpec` 上抛；组件内不发请求，
 * 提交到 derive-view 路由由承载它的对话框（资产页）负责。
 * 边界：取值域与服务端 `ViewAngleSpecSchema` 一致（方位 ±180、俯仰 ±60、步进 15）。
 * 状态集合：无 loading / empty / error。响应式：单列堆叠，不随视口分栏。动画：无。
 */
import { useI18n } from "@/lib/i18n/provider";
import type { ViewAngleSpec } from "@muvka/shared";

const SHOT_SIZES = ["extreme_close_up", "close_up", "medium", "full", "wide"] as const;
const LENSES = [24, 35, 50, 85, 135] as const;

export function ViewAngleControl({
  value,
  onChange,
}: {
  value: ViewAngleSpec;
  onChange: (next: ViewAngleSpec) => void;
}) {
  const { t } = useI18n();
  const word = (key: string) => (t as Record<string, string>)[key] ?? key;
  return (
    <section className="space-y-3" data-testid="view-angle-control">
      <label className="block space-y-1">
        <span className="flex items-center justify-between text-12 font-medium text-fg-muted">
          {t.viewAngleAzimuth}
          <span className="tabular-nums">{value.azimuthDeg}°</span>
        </span>
        <input
          type="range"
          min={-180}
          max={180}
          step={15}
          value={value.azimuthDeg}
          className="w-full"
          onChange={(event) => onChange({ ...value, azimuthDeg: Number(event.target.value) })}
        />
      </label>
      <label className="block space-y-1">
        <span className="flex items-center justify-between text-12 font-medium text-fg-muted">
          {t.viewAngleElevation}
          <span className="tabular-nums">{value.elevationDeg}°</span>
        </span>
        <input
          type="range"
          min={-60}
          max={60}
          step={15}
          value={value.elevationDeg}
          className="w-full"
          onChange={(event) => onChange({ ...value, elevationDeg: Number(event.target.value) })}
        />
      </label>
      <div className="space-y-1">
        <h4 className="text-12 font-medium text-fg-muted">{t.viewAngleShotSize}</h4>
        <div className="flex flex-wrap gap-1">
          {SHOT_SIZES.map((shotSize) => (
            <button
              type="button"
              key={shotSize}
              aria-pressed={value.shotSize === shotSize}
              className={
                value.shotSize === shotSize ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"
              }
              onClick={() => onChange({ ...value, shotSize })}
            >
              {word(`viewShotSize_${shotSize}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <h4 className="text-12 font-medium text-fg-muted">{t.viewAngleLens}</h4>
        <div className="flex flex-wrap gap-1">
          {LENSES.map((lensMm) => (
            <button
              type="button"
              key={lensMm}
              aria-pressed={value.lensMm === lensMm}
              className={value.lensMm === lensMm ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
              onClick={() => onChange({ ...value, lensMm })}
            >
              {lensMm}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
