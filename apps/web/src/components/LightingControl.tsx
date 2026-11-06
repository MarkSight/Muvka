"use client";

/**
 * 光影参数选择控件：预设 chip 行 + 主光方向九宫 + 高度 / 质感 / 轮廓光 / 色温 / 反差分段。
 *
 * 数据通道：受控——取值来自 `value`，任一改动经 `onChange` 整份 `LightingSpec` 上抛；组件内不发请求、
 * 不落库（保存归父级：精修对话框直接提交，资产页保存为场景光影基准）。
 * 规则：选预设整体填入预设字段；手调任一字段预设标签随即变 `custom`（`lightingWithEdit`）。
 * 状态集合：无 loading / empty / error，选中态由当前值与枚举比较得出。
 * 响应式：九宫固定 3×3，其余分段按宽度折行。动画：无。
 */
import { lightingWithEdit, lightingWithPreset } from "@/components/imageRefineModel";
import { useI18n } from "@/lib/i18n/provider";
import { LightingPresetSchema, type LightingSpec } from "@muvka/shared";

const PRESETS = LightingPresetSchema.options.filter(
  (preset): preset is Exclude<typeof preset, "custom"> => preset !== "custom",
);

/** 九宫格行优先排列；中心格是镜头本身，不可选。 */
const DIRECTION_GRID: (LightingSpec["key"]["direction"] | null)[] = [
  "front_left",
  "front",
  "front_right",
  "left",
  null,
  "right",
  "back_left",
  "back",
  "back_right",
];

const HEIGHTS = ["low", "eye", "high"] as const;
const QUALITIES = ["soft", "medium", "hard"] as const;
const RIM_SIDES = ["left", "right", "both"] as const;
const RIM_STRENGTHS = ["subtle", "strong"] as const;
const TEMPS = [2700, 3200, 4300, 5600, 6500, 8000] as const;
const CONTRASTS = ["low", "medium", "high"] as const;

/** 一排互斥按钮；选中态用 secondary，其余 ghost（与 `CameraPresetControl` 同形态）。 */
function Segment<T extends string | number>({
  label,
  values,
  current,
  text,
  onPick,
}: {
  label: string;
  values: readonly T[];
  current: T | null;
  text: (value: T) => string;
  onPick: (value: T) => void;
}) {
  return (
    <div className="space-y-1">
      <h4 className="text-12 font-medium text-fg-muted">{label}</h4>
      <div className="flex flex-wrap gap-1">
        {values.map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={value === current}
            className={value === current ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
            onClick={() => onPick(value)}
          >
            {text(value)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function LightingControl({
  value,
  onChange,
}: {
  value: LightingSpec;
  onChange: (next: LightingSpec) => void;
}) {
  const { t } = useI18n();
  const word = (key: string) => (t as Record<string, string>)[key] ?? key;
  return (
    <section className="space-y-3" data-testid="lighting-control">
      <div className="space-y-1">
        <h4 className="text-12 font-medium text-fg-muted">{t.lightingPresetLabel}</h4>
        <div className="flex flex-wrap gap-1">
          {PRESETS.map((preset) => (
            <button
              type="button"
              key={preset}
              aria-pressed={value.preset === preset}
              className={value.preset === preset ? "btn btn-secondary btn-xs" : "btn-ghost btn-xs"}
              onClick={() => onChange(lightingWithPreset(preset))}
            >
              {word(`lightingPreset_${preset}`)}
            </button>
          ))}
          {value.preset === "custom" && (
            <span className="chip bg-chip text-12 text-fg-muted">{t.lightingPreset_custom}</span>
          )}
        </div>
      </div>
      <div className="space-y-1">
        <h4 className="text-12 font-medium text-fg-muted">{t.lightingKeyDirection}</h4>
        <div className="grid w-36 grid-cols-3 gap-1">
          {DIRECTION_GRID.map((direction, index) =>
            direction ? (
              <button
                type="button"
                key={direction}
                title={word(`lightingKeyDirection_${direction}`)}
                aria-label={word(`lightingKeyDirection_${direction}`)}
                aria-pressed={value.key.direction === direction}
                className={
                  value.key.direction === direction
                    ? "btn btn-secondary btn-xs justify-center"
                    : "btn-ghost btn-xs justify-center"
                }
                onClick={() =>
                  onChange(lightingWithEdit(value, { key: { ...value.key, direction } }))
                }
              >
                {index + 1}
              </button>
            ) : (
              <span key="center" aria-hidden="true" className="block" />
            ),
          )}
        </div>
      </div>
      <Segment
        label={t.lightingKeyHeight}
        values={HEIGHTS}
        current={value.key.height}
        text={(height) => word(`lightingKeyHeight_${height}`)}
        onPick={(height) => onChange(lightingWithEdit(value, { key: { ...value.key, height } }))}
      />
      <Segment
        label={t.lightingKeyQuality}
        values={QUALITIES}
        current={value.key.quality}
        text={(quality) => word(`lightingKeyQuality_${quality}`)}
        onPick={(quality) => onChange(lightingWithEdit(value, { key: { ...value.key, quality } }))}
      />
      <Segment
        label={t.lightingRim}
        values={["off", ...RIM_SIDES] as const}
        current={value.rim?.side ?? "off"}
        text={(side) => word(`lightingRim_${side}`)}
        onPick={(side) =>
          onChange(
            lightingWithEdit(value, {
              rim: side === "off" ? null : { side, strength: value.rim?.strength ?? "subtle" },
            }),
          )
        }
      />
      {value.rim && (
        <Segment
          label={t.lightingRim}
          values={RIM_STRENGTHS}
          current={value.rim.strength}
          text={(strength) => word(`lightingRimStrength_${strength}`)}
          onPick={(strength) =>
            onChange(
              lightingWithEdit(value, { rim: value.rim ? { ...value.rim, strength } : null }),
            )
          }
        />
      )}
      <Segment
        label={t.lightingColorTemp}
        values={TEMPS}
        current={value.colorTempK}
        text={(kelvin) => `${kelvin}K`}
        onPick={(colorTempK) => onChange(lightingWithEdit(value, { colorTempK }))}
      />
      <Segment
        label={t.lightingContrast}
        values={CONTRASTS}
        current={value.contrast}
        text={(contrast) => word(`lightingContrast_${contrast}`)}
        onPick={(contrast) => onChange(lightingWithEdit(value, { contrast }))}
      />
    </section>
  );
}
