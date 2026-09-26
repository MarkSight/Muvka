"use client";

/**
 * 结构化槽位与自由文本之间的编辑辅助：把提示词拆成六个槽位来回填，改完再拼回自由文本。
 *
 * 数据通道：`text` 是调用方持有的自由文本（事实来源），本组件不改它；只有「应用」按钮经 `onApply`
 * 把拼好的文本交回调用方。解析与拼装都来自 `@markartland/shared` 的 `textToSlots`/`slotsToText`。
 * 边界：解析失败（段落数超过槽位数）时不显示槽位视图，只提示不可解析——自由文本仍是唯一来源，
 * 不产出「填了一半」的槽位。
 * 渲染状态：不可解析的提示、可编辑的六槽位 + 实时预览；无 loading/error。
 * 响应式：槽位在窄屏也是两列栅格（不做单列折叠），无断点分支；无动画。
 * 契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 D-010～D-012。
 */

import { useI18n } from "@/lib/i18n/provider";
import {
  PROMPT_SLOT_KEYS,
  type PromptSlotKey,
  type PromptSlots,
  slotsToText,
  textToSlots,
} from "@markartland/shared";
import { useEffect, useState } from "react";

/** 槽位键到 i18n 标签键的映射；新增槽位时两个类型会同时报错，不会漏配。 */
const SLOT_LABEL_KEY: Record<PromptSlotKey, keyof ReturnType<typeof useI18n>["t"]> = {
  subject: "slotSubject",
  action: "slotAction",
  scene: "slotScene",
  camera: "slotCamera",
  style: "slotStyle",
  audio: "slotAudio",
};

/**
 * 渲染槽位编辑器。
 *
 * 槽位初值来自 `text` 的启发式解析，之后以本地状态为准；`text` 变化（换了一条提示词）时整组槽位重解析，
 * 避免把上一条的槽位应用到新文本上。
 */
export function PromptSlotEditor({
  text,
  onApply,
}: {
  text: string;
  onApply: (text: string) => void;
}) {
  const { t } = useI18n();
  const parsed = textToSlots(text);
  const [slots, setSlots] = useState<PromptSlots>(parsed.slots ?? {});

  // text 换了（切到另一条提示词）就重解析，不沿用上一条的槽位。
  useEffect(() => {
    const next = textToSlots(text);
    setSlots(next.slots ?? {});
  }, [text]);

  if (!parsed.ok) {
    return <p className="text-xs text-zinc-500">{t.genBarSlotsUnparseable}</p>;
  }

  const preview = slotsToText(slots);

  return (
    <div className="space-y-2 rounded-xl border border-line bg-panel p-3">
      <div className="grid grid-cols-2 gap-2">
        {PROMPT_SLOT_KEYS.map((key) => (
          <label key={key} className="flex flex-col gap-1 text-xs">
            <span className="text-zinc-500">{t[SLOT_LABEL_KEY[key]]}</span>
            <input
              className="input w-full rounded-full border border-line bg-black/20 px-2 py-1 text-zinc-200"
              value={slots[key] ?? ""}
              onChange={(event) => setSlots((prev) => ({ ...prev, [key]: event.target.value }))}
            />
          </label>
        ))}
      </div>
      <div className="text-xs text-zinc-400">
        <p className="mb-1 text-zinc-500">{t.genBarEnhanceLabel}:</p>
        <pre className="max-h-24 overflow-auto whitespace-pre-wrap text-zinc-300">
          {preview || "—"}
        </pre>
      </div>
      <button
        type="button"
        className="w-full rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white hover:opacity-90"
        onClick={() => onApply(preview)}
      >
        {t.genBarApplySlots}
      </button>
    </div>
  );
}
