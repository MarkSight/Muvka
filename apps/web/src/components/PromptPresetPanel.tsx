"use client";

/**
 * 提示词预设与按 `targetKind` 分桶的历史记录面板。
 *
 * 数据通道：全部走 `lib/client/genBarHistory.ts` 的 localStorage（键 `mal:preset:<projectId>`、
 * `mal:prompthistory:<projectId>:<targetKind>`），没有服务端表；预设同名覆盖，历史是最近 20 条滚动窗口，
 * 相邻重复只留一条，且只在生成/接受成功后写入。
 * UI owner：列表展示与「用这条」的回传；本组件不改提示词本身，落库由调用方的 `onUseText` 决定。
 * 渲染状态：预设与历史各自为空时显示 `t.genBarHistoryEmpty`；没有 `currentText` 时保存按钮不可用。
 * 响应式：纵向堆叠，长文本靠 `truncate` 收窄，无断点分支；无动画。
 * 契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 D-014。
 */

import {
  type PromptPreset,
  deletePreset,
  listHistory,
  listPresets,
  savePreset,
} from "@/lib/client/genBarHistory";
import { useI18n } from "@/lib/i18n/provider";
import type { PromptTargetKind } from "@markartland/shared";
import { useEffect, useState } from "react";

/**
 * 渲染预设与历史两个列表。
 *
 * 列表状态不是事实来源：每次改动后都从 localStorage 重新读一遍（`reload`），
 * 所以这里不需要维护局部增删逻辑，也不会与 storage 里的内容分叉。
 */
export function PromptPresetPanel({
  projectId,
  targetKind,
  currentText,
  onUseText,
}: {
  projectId: string;
  targetKind: PromptTargetKind;
  currentText?: string;
  onUseText: (text: string) => void;
}) {
  const { t } = useI18n();
  const [presets, setPresets] = useState<PromptPreset[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [presetName, setPresetName] = useState("");

  useEffect(() => {
    setPresets(listPresets(projectId));
    setHistory(listHistory(projectId, targetKind));
  }, [projectId, targetKind]);

  // 变更直接写 localStorage，之后重读而不是在内存里维护两份列表。
  function reload() {
    setPresets(listPresets(projectId));
    setHistory(listHistory(projectId, targetKind));
  }

  /** 保存当前文本为同名预设（同名即覆盖）；没有文本或名字为空时不提交。 */
  function handleSave() {
    if (!currentText) return;
    savePreset(projectId, presetName, currentText);
    setPresetName("");
    reload();
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center gap-2">
        <input
          className="input min-w-0 flex-1 rounded-full border border-line bg-black/20 px-2 py-1 text-zinc-200"
          placeholder={t.genBarPresetName}
          value={presetName}
          onChange={(event) => setPresetName(event.target.value)}
        />
        <button
          type="button"
          className="chip bg-accent/20 text-accent hover:bg-accent/30"
          disabled={!currentText || !presetName.trim()}
          onClick={handleSave}
        >
          {t.genBarSavePreset}
        </button>
      </div>

      <div>
        <p className="mb-1 uppercase tracking-wide text-zinc-500">{t.genBarPresets}</p>
        {presets.length === 0 ? (
          <p className="text-zinc-600">{t.genBarHistoryEmpty}</p>
        ) : (
          <ul className="space-y-1">
            {presets.map((preset) => (
              <li key={preset.name} className="flex items-center gap-2">
                <button
                  type="button"
                  className="flex-1 truncate rounded-full border border-line bg-black/20 px-2 py-1 text-left text-zinc-300 hover:bg-accent/10"
                  title={preset.text}
                  onClick={() => onUseText(preset.text)}
                >
                  {preset.name}
                </button>
                <button
                  type="button"
                  className="text-zinc-600 hover:text-status-danger-fg"
                  onClick={() => {
                    deletePreset(projectId, preset.name);
                    reload();
                  }}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <p className="mb-1 uppercase tracking-wide text-zinc-500">{t.genBarHistory}</p>
        {history.length === 0 ? (
          <p className="text-zinc-600">{t.genBarHistoryEmpty}</p>
        ) : (
          <ul className="space-y-1">
            {history.map((entry, index) => (
              // 历史去重只挡相邻重复，同一段文本可能再次出现，key 里带下标才不会撞。
              <li key={`${index}-${entry.slice(0, 8)}`}>
                <button
                  type="button"
                  className="w-full truncate rounded-full border border-line bg-black/20 px-2 py-1 text-left text-zinc-300 hover:bg-accent/10"
                  title={entry}
                  onClick={() => onUseText(entry)}
                >
                  {entry}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
