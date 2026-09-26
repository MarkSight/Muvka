"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export function ScrollToBottomButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  const label = t.scrollToBottom;
  return (
    <button
      type="button"
      // §5.2 icon button: a localized accessible name AND a visible tooltip.
      title={label}
      aria-label={label}
      className="btn-ghost btn-xs shadow-menu"
      onClick={onClick}
      data-scroll-to-bottom
    >
      {label}
    </button>
  );
}
