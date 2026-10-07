"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useRef, useState } from "react";

/**
 * 「复制 ID」小按钮：内部 id（材料、候选、重生成节点）不再作为可见文字，需要排障时一键复制。
 *
 * 剪贴板不可用（非安全上下文、权限被拒）时静默无事发生，不弹错：id 仍在 `data-copy-id` 上。
 */
export function CopyIdButton({ id }: { id: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      return;
    }
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      type="button"
      className="btn-ghost btn-xs"
      data-copy-id={id}
      aria-label={t.visualContinuityCopyId}
      title={t.visualContinuityCopyId}
      onClick={() => void onCopy()}
    >
      {copied ? t.visualContinuityCopied : t.visualContinuityCopyId}
    </button>
  );
}
