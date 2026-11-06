"use client";

/**
 * 模型专属参数通用表单：根据模型声明的参数规格渲染四种类型（enum / boolean / integer / number）。
 *
 * 规则（docs/designs/2026-11-05-模型专属参数与配音剪辑.md D-1209）：
 * - 纯受控：`values` 只含用户覆盖的值；恢复默认时删除该键，不写入默认值。
 * - 规格渲染：enum ≤4 项渲染为分段控件，>4 项渲染为下拉；boolean 为开关；数值为滑杆 + 数字框（夹取并对齐 step）。
 * - 视觉：只使用既有 semantic tokens（无裸色值，Dark/Light 两套值由 token 层提供）。
 */
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import type {
  GenerationCapabilityConflict,
  ModelParameterValues,
  VisibleModelParameterSpec,
} from "@muvka/shared";
import type React from "react";

interface EnumOption {
  value: string;
  labelKey: string;
}

interface EnumParamSpec extends VisibleModelParameterSpec {
  type: "enum";
  options: readonly EnumOption[];
  default: string;
}

interface NumericParamSpec extends VisibleModelParameterSpec {
  type: "integer" | "number";
  min: number;
  max: number;
  step: number;
  default: number;
}

export function ModelParameterFields(props: {
  specs: readonly VisibleModelParameterSpec[];
  values: ModelParameterValues;
  conflicts?: readonly GenerationCapabilityConflict[];
  density: "comfortable" | "compact";
  onChange: (next: ModelParameterValues) => void;
}): React.JSX.Element {
  const { t } = useI18n();

  if (props.specs.length === 0) {
    return <></>;
  }

  const updateValue = (key: string, val: string | number | boolean) => {
    props.onChange({
      ...props.values,
      [key]: val,
    });
  };

  const resetField = (key: string) => {
    const next = { ...props.values };
    delete next[key];
    props.onChange(next);
  };

  const resetAll = () => {
    props.onChange({});
  };

  const hasAnyOverride = Object.keys(props.values).length > 0;
  const isCompact = props.density === "compact";

  return (
    <div
      className={`min-w-0 ${isCompact ? "space-y-2 text-11" : "space-y-3 text-12"}`}
      data-testid="model-parameter-fields"
    >
      {props.specs.map((spec) => {
        const override = props.values[spec.key];
        const hasOverride = override !== undefined;
        const currentValue = hasOverride ? override : spec.default;
        const conflict = props.conflicts?.find(
          (c) =>
            c.path[c.path.length - 1] === spec.key ||
            (c.path.length >= 2 && c.path[1] === spec.key),
        );
        const label = (t as Record<string, string>)[spec.labelKey] ?? spec.key;
        const defaultText = interpolateMessage(
          (t as Record<string, string>)["generation.modelParams.modelDefault"] ??
            "Model default: {value}",
          { value: String(spec.default) },
        );

        return (
          <div
            key={spec.key}
            className={`rounded-lg border p-2.5 transition-colors ${
              conflict
                ? "border-[var(--mal-status-warning-border)] bg-panel"
                : "border-line bg-panel"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-fg">{label}</span>
              {hasOverride && (
                <button
                  type="button"
                  className="cursor-pointer text-11 text-fg-muted hover:text-fg underline"
                  onClick={() => resetField(spec.key)}
                >
                  {(t as Record<string, string>)["generation.modelParams.resetField"] ??
                    "Reset to default"}
                </button>
              )}
            </div>

            {/* 枚举类型 */}
            {spec.type === "enum" &&
              (() => {
                const enumSpec = spec as unknown as EnumParamSpec;
                return (
                  <div className="mt-2">
                    {enumSpec.options.length <= 4 ? (
                      <div
                        className="flex flex-wrap items-center gap-1 rounded-lg border border-line bg-surface p-0.5"
                        role="radiogroup"
                        aria-label={label}
                      >
                        {enumSpec.options.map((opt) => {
                          const selected = currentValue === opt.value;
                          const optLabel = (t as Record<string, string>)[opt.labelKey] ?? opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              // biome-ignore lint/a11y/useSemanticElements: 分段单选控件使用按钮呈现
                              role="radio"
                              aria-checked={selected}
                              className={`rounded-lg px-2.5 py-1 text-center font-medium transition-colors ${
                                selected
                                  ? "bg-chip text-fg-heading shadow-xs"
                                  : "text-fg-muted hover:text-fg"
                              }`}
                              onClick={() => updateValue(spec.key, opt.value)}
                            >
                              {optLabel}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <select
                        className="input w-full"
                        value={String(currentValue)}
                        onChange={(event) => updateValue(spec.key, event.target.value)}
                      >
                        {enumSpec.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {(t as Record<string, string>)[opt.labelKey] ?? opt.value}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                );
              })()}

            {/* 布尔类型 */}
            {spec.type === "boolean" && (
              <div className="mt-2">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={Boolean(currentValue)}
                    onChange={(event) => updateValue(spec.key, event.target.checked)}
                  />
                  <span className="text-fg-subtle">{label}</span>
                </label>
              </div>
            )}

            {/* 整数 / 小数数值类型 */}
            {(spec.type === "integer" || spec.type === "number") &&
              (() => {
                const numSpec = spec as unknown as NumericParamSpec;
                return (
                  <div className="mt-2 space-y-1.5">
                    <div className="flex items-center gap-3">
                      <input
                        type="range"
                        className="range flex-1"
                        min={numSpec.min}
                        max={numSpec.max}
                        step={numSpec.step}
                        value={Number(currentValue)}
                        onChange={(event) => {
                          const raw = Number(event.target.value);
                          const stepAligned =
                            numSpec.type === "integer"
                              ? Math.round(raw)
                              : Math.round(raw / numSpec.step) * numSpec.step;
                          updateValue(spec.key, stepAligned);
                        }}
                      />
                      <input
                        type="number"
                        className="input w-20 text-right"
                        min={numSpec.min}
                        max={numSpec.max}
                        step={numSpec.step}
                        value={Number(currentValue)}
                        onChange={(event) => {
                          const raw = Number(event.target.value);
                          if (Number.isFinite(raw)) {
                            const clamped = Math.min(Math.max(raw, numSpec.min), numSpec.max);
                            const stepAligned =
                              numSpec.type === "integer"
                                ? Math.round(clamped)
                                : Math.round(clamped / numSpec.step) * numSpec.step;
                            updateValue(spec.key, stepAligned);
                          }
                        }}
                      />
                    </div>
                  </div>
                );
              })()}

            <div className="mt-1 flex items-center justify-between text-11 text-fg-subtle">
              <span>{defaultText}</span>
              {conflict && (
                <span className="text-status-warning font-medium">
                  {(t as Record<string, string>)[conflict.messageKey] ?? conflict.code}
                </span>
              )}
            </div>
          </div>
        );
      })}

      {hasAnyOverride && (
        <div className="flex justify-end pt-1">
          <button
            type="button"
            className="cursor-pointer text-11 text-fg-muted hover:text-fg underline"
            onClick={resetAll}
          >
            {(t as Record<string, string>)["generation.modelParams.resetAll"] ??
              "Reset all to default"}
          </button>
        </div>
      )}
    </div>
  );
}
