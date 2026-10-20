"use client";

/**
 * 制作页视频入口默认按素材选档；模型和工作流只在高级选项里手动指定。
 * 缓存引用仅作草稿，手动开关由页面内存持有，不能让历史选择静默覆盖自动模式。
 */
import { ModelPicker } from "@/components/settings/ModelPicker";
import {
  pickerValueToStoredTextModel,
  storedTextModelToPickerValue,
} from "@/components/settings/modelPickerState";
import { useI18n } from "@/lib/i18n/provider";

export function ProductionVideoModelControl({
  value,
  manual,
  onChange,
  onManualChange,
}: {
  value: string | null;
  manual: boolean;
  onChange: (value: string | null) => void;
  onManualChange: (manual: boolean) => void;
}) {
  const { t } = useI18n();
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
              onChange={(event) => onManualChange(event.target.checked)}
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
        </div>
      </details>
    </div>
  );
}
