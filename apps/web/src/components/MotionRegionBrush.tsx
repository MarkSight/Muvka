"use client";

/**
 * 镜头运动区域的编辑控件：增删区域并设置三个方向强度。
 *
 * UI owner：运动区域的增删与方向选择；区域数据落在分镜的 `storyboardVideoDesc.motionRegions` 里，
 * 保存由调用方（生产页）负责，本组件只回传新数组。
 * 数据通道：`regions`/`onChange` 受控 props，无请求、无缓存；`maxRegions` 默认 5，与
 * `MotionRegionSchema` 的数组上限一致，改上限要同步 `packages/shared/src/storyboard.ts`。
 * 边界：本组件只编辑标签与三个方向值——锚点固定为画面中心 `(0.5, 0.5)`，没有指针画刷或锚点编辑入口。
 * 渲染状态：区域列表（可为空，只剩「新增」按钮）；达到上限后新增按钮禁用并显示 `n/max`。
 * 响应式：三个方向控件恒为三列栅格，窄屏不折叠，无断点分支；无动画。
 */
import { useI18n } from "@/lib/i18n/provider";
import type { MotionRegion } from "@markartland/shared";
import React from "react";

/** 方向强度可选项，与 `MotionRegionSchema` 的 `multipleOf(50)` 取值域一致（-100～100）。 */
const AXIS = [-100, -50, 0, 50, 100];

/**
 * 渲染运动区域编辑器。
 *
 * 新增的区域以画面中心为锚点、三个方向都是 0，标签为空；id 按当前数量生成（`region-N`），
 * 删除后新增可能复用已删 id，所以外部不要把 id 当作长期标识。
 */
export function MotionRegionBrush({
  regions,
  onChange,
  maxRegions = 5,
}: { regions: MotionRegion[]; onChange: (regions: MotionRegion[]) => void; maxRegions?: number }) {
  const { t } = useI18n();
  /** 追加一个空区域；上限由按钮的 disabled 与 `maxRegions` 控制，函数本身不校验。 */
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
        <h3 className="text-12 font-medium text-fg-muted">{t.motionRegions}</h3>
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-11"
          disabled={regions.length >= maxRegions}
          onClick={add}
        >
          {t.addMotionRegion} ({regions.length}/{maxRegions})
        </button>
      </div>
      {regions.map((region, index) => (
        <div key={region.id} className="rounded-xl border border-line p-2">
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
              className="btn-ghost px-2 py-1 text-11"
              onClick={() => onChange(regions.filter((_, itemIndex) => itemIndex !== index))}
            >
              {t.removeMotionRegion}
            </button>
          </div>
          <div className="mt-2 grid grid-cols-3 gap-2">
            {(["horizontal", "vertical", "proximity"] as const).map((axis) => (
              <label className="text-11 text-fg-subtle" key={axis}>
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
