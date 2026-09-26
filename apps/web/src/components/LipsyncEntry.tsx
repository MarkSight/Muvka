"use client";

/**
 * 对口型入口：给一条已选中候选的轨道配一段音频资产，派发 `video_lipsync` 任务。
 *
 * 数据通道：角色类型、可用模型与音频资产列表都由父级查询后传入，提交经 `onSubmit` 回到父级（生产页发
 * POST `/tracks/{trackId}/lipsync`）；本组件不发请求。
 * 边界：provider 能力与音频时长上限在 worker 里判，模型缺失由路由返回 409；本组件只做前置门控。
 * 状态集合：整块在「角色资产或可用口型模型缺失」时不渲染；提交中（`pending`）、未选音频或无选中候选时
 * 按钮禁用。没有 loading / error 展示。
 * 响应式：下拉 `flex-1 min-w-0` 加按钮同排，窄屏自适应。动画：无。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/**
 * 渲染对口型入口。
 *
 * 提交时把「当前选中的候选 id」一并交给父级（`expectedSelectedCandidateId`）：服务端拿它和提交那一刻的
 * 选中态比对，不一致返回 400 `stale_selection`，避免给一条已经被改选的轨道配口型。这一并发守卫是本组件
 * 唯一需要传递的状态。
 */
export function LipsyncEntry({
  characterAssetTypes,
  availableLipsyncModels,
  audioAssets,
  audioAssetId,
  selectedCandidateId,
  onAudioChange,
  onSubmit,
  pending = false,
}: {
  characterAssetTypes: string[];
  availableLipsyncModels: string[];
  audioAssets: { id: string; name: string }[];
  /** 已选音频资产；null 表示还没选，提交按钮保持禁用。 */
  audioAssetId: string | null;
  /** 轨道当前选中的视频候选；null 时不能提交（没有可配口型的画面）。 */
  selectedCandidateId: string | null;
  onAudioChange: (id: string) => void;
  /** 提交：带上音频 id 与提交那一刻的选中候选 id，后者用于服务端的选中态校验。 */
  onSubmit: (audioAssetId: string, expectedSelectedCandidateId: string | null) => void;
  /** 提交中：禁用按钮，避免重复派发。 */
  pending?: boolean;
}) {
  const { t } = useI18n();
  // 没有角色资产或没有可用口型模型时整块不渲染：这两项缺一不可，显示一个必然失败的按钮没有意义。
  if (!characterAssetTypes.includes("character") || availableLipsyncModels.length === 0)
    return null;
  return (
    <section className="space-y-2" data-testid="lipsync-entry">
      <h3 className="text-xs font-medium text-fg-muted">{t.lipsync}</h3>
      <div className="flex gap-2">
        <select
          className="input min-w-0 flex-1"
          value={audioAssetId ?? ""}
          onChange={(event) => onAudioChange(event.target.value)}
        >
          <option value="">{t.audio}</option>
          {audioAssets.map((asset) => (
            <option key={asset.id} value={asset.id}>
              {asset.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={pending || !audioAssetId || !selectedCandidateId}
          onClick={() => audioAssetId && onSubmit(audioAssetId, selectedCandidateId)}
        >
          {t.lipsync}
        </button>
      </div>
    </section>
  );
}
