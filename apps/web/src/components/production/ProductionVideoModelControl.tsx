"use client";

/**
 * 制作页视频入口默认按素材选档；模型和工作流只在高级选项里手动指定。
 * 缓存引用仅作草稿，手动开关由页面内存持有，不能让历史选择静默覆盖自动模式。
 */
import { ModelParameterFields } from "@/components/generation/ModelParameterFields";
import { ModelPicker } from "@/components/settings/ModelPicker";
import {
  pickerValueToStoredTextModel,
  storedTextModelToPickerValue,
} from "@/components/settings/modelPickerState";
import { api } from "@/lib/api";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  type ModelParameterValues,
  type VisibleModelParameterSpec,
  pruneModelParameters,
} from "@muvka/shared";
import { useEffect, useRef, useState } from "react";

export function ProductionVideoModelControl({
  projectId,
  value,
  manual,
  onChange,
  onManualChange,
  parameters,
  onParametersChange,
  specs: explicitSpecs,
}: {
  projectId?: string;
  value: string | null;
  manual: boolean;
  onChange: (value: string | null) => void;
  onManualChange: (manual: boolean) => void;
  parameters?: ModelParameterValues;
  onParametersChange?: (params: ModelParameterValues) => void;
  specs?: readonly VisibleModelParameterSpec[];
}) {
  const { t } = useI18n();
  const [droppedCount, setDroppedCount] = useState<number | null>(null);
  const [fetchedSpecs, setFetchedSpecs] = useState<VisibleModelParameterSpec[]>([]);

  useEffect(() => {
    if (!projectId || !manual || !value || explicitSpecs) {
      setFetchedSpecs([]);
      return;
    }
    let cancelled = false;
    api<{ modelParameters?: VisibleModelParameterSpec[] }>(
      `/api/projects/${projectId}/generation-capabilities?target=video_track&modelRef=${encodeURIComponent(value)}`,
    )
      .then((res) => {
        if (!cancelled && res?.modelParameters) {
          setFetchedSpecs(res.modelParameters);
        }
      })
      .catch(() => {
        if (!cancelled) setFetchedSpecs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, manual, value, explicitSpecs]);

  const specs = explicitSpecs ?? fetchedSpecs;

  const prevModelRef = useRef<string | null>(value);
  useEffect(() => {
    if (prevModelRef.current !== value) {
      prevModelRef.current = value;
      if (parameters && Object.keys(parameters).length > 0) {
        const { kept, droppedKeys } = pruneModelParameters(parameters, specs, null);
        if (droppedKeys.length > 0) {
          setDroppedCount(droppedKeys.length);
          onParametersChange?.(kept);
        }
      }
    }
  }, [value, specs, parameters, onParametersChange]);

  const handleManualChange = (checked: boolean) => {
    if (!checked) {
      onParametersChange?.({});
      setDroppedCount(null);
    }
    onManualChange(checked);
  };

  return (
    <div className="min-w-0 space-y-2">
      <p className="text-12 text-fg-muted">
        {manual ? t.productionVideoManual : t.productionVideoAuto}
      </p>
      <details className="rounded-lg border border-line bg-panel p-2">
        <summary className="cursor-pointer text-12 text-fg-muted">
          {t.productionVideoAdvanced}
        </summary>
        <div className="mt-2 space-y-2">
          <p className="text-12 text-fg-muted">{t.productionVideoAutoHint}</p>
          <label className="flex items-center gap-2 text-12 text-fg">
            <input
              type="checkbox"
              checked={manual}
              onChange={(event) => handleManualChange(event.target.checked)}
            />
            {t.productionVideoManual}
          </label>
          {manual && (
            <ModelPicker
              kind="video"
              selectFirstWhenEmpty
              scope="owner"
              ariaLabel={t.productionVideoWorkflow}
              value={storedTextModelToPickerValue(value)}
              onChange={(next) => onChange(pickerValueToStoredTextModel(next))}
            />
          )}
          {manual && specs.length > 0 && (
            <div className="mt-2 space-y-2" data-testid="production-video-model-parameters">
              <div className="text-11 font-medium text-fg">
                {(t as Record<string, string>)["generation.modelParams.chip"] ?? "Model settings"}
              </div>
              <ModelParameterFields
                specs={specs}
                values={parameters ?? {}}
                density="compact"
                onChange={(next) => {
                  setDroppedCount(null);
                  onParametersChange?.(next);
                }}
              />
            </div>
          )}
          {droppedCount !== null && droppedCount > 0 && (
            <div
              className="flex items-center justify-between text-11 text-fg-muted px-2 py-1 bg-surface border border-line rounded-lg mt-1"
              data-testid="production-model-params-dropped-hint"
            >
              <span>
                {interpolateMessage(
                  (t as Record<string, string>)["generation.modelParams.dropped"] ??
                    "{count} model settings were removed because the selected model doesn't support them.",
                  { count: droppedCount },
                )}
              </span>
              <button
                type="button"
                className="cursor-pointer text-fg-subtle hover:text-fg ml-2"
                onClick={() => setDroppedCount(null)}
                aria-label={t.close ?? "Close"}
              >
                ×
              </button>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
