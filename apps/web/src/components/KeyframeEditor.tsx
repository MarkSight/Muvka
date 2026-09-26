"use client";

/**
 * 多关键帧编排面板：为一条轨道排 2–10 帧，每帧选来源、填来源 id、写分段提示词并设停留时长。
 *
 * 数据通道：受控组件，帧数组由父级持有，任何改动都 `onChange` 上抛整份新数组；保存经 `onSave` 交回父级
 * （生产页发 PUT `/tracks/{trackId}/keyframes` 做全量替换）。组件内不发请求。
 * 边界：帧来源的资产选择器不存在——`sourceId` 是手工输入的 id；服务端还会再校验一遍范围。
 * 状态集合：无 loading / empty / error；模型不支持多帧时只加一条警告文案，不阻止编辑与保存。
 * 响应式：每行 `sm:grid-cols-[8rem_1fr_5rem]`，窄屏堆叠。动画：无。
 * 不变量：帧数 2–10、停留时长 1–6 秒（设计裁决，见 docs/designs/2026-08-12-镜头控制与候选回填.md）；
 * 超出范围时保存按钮禁用，`holdSec` 输入即时夹取。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 一个关键帧的输入值；顺序即时间线顺序。 */
export interface KeyframeValue {
  /** 来源类型：项目资产 / 衍生资产 / 分镜图。 */
  sourceKind: "asset" | "derived_asset" | "storyboard_image";
  /** 来源对象 id，目前手工填写。 */
  sourceId: string;
  /** 本帧停留时长，单位秒，取值 1–6。 */
  holdSec: number;
  /** 本帧的分段提示词（该段画面的内容/运镜说明）。 */
  segmentNote: string;
}

/**
 * 渲染关键帧编辑面板。
 *
 * 受控：帧数组完全来自 `keyframes`，本组件不存副本；新增帧给一份默认值（asset 来源、停留 1 秒）。保存时机
 * 与失败回滚都在父级——这里只在帧数越界时禁用保存按钮，避免发出必然被服务端拒绝的请求。
 */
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
  // 新帧给默认值，用户再改；上限由下面的按钮禁用挡住。
  const add = () =>
    onChange([...keyframes, { sourceKind: "asset", sourceId: "", holdSec: 1, segmentNote: "" }]);
  return (
    <section className="space-y-2" data-testid="keyframe-editor">
      <h3 className="text-xs font-medium text-fg-muted">{t.keyframes}</h3>
      {!modelSupportsMultiKeyframe && (
        <p className="text-xs text-status-warning-fg">{t.modelDoesNotSupportKeyframes}</p>
      )}
      <div className="space-y-2">
        {keyframes.map((frame, index) => (
          <div
            className="grid gap-2 rounded-lg border border-line p-2 sm:grid-cols-[8rem_1fr_5rem]"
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
            <label className="text-11 text-fg-subtle">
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
                            // 即时夹到 1–6 秒；空输入按 1 处理，避免 NaN 传到服务端。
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
          className="btn-ghost btn-xs"
          // 到 10 帧就不能再加；少于 2 帧等于不使用多关键帧，保存按钮同样禁用。
          disabled={keyframes.length >= 10}
          onClick={add}
        >
          {t.addKeyframe}
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={keyframes.length < 2 || keyframes.length > 10}
          onClick={onSave}
        >
          {t.save}
        </button>
      </div>
    </section>
  );
}
