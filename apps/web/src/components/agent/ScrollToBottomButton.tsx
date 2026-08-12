"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export function ScrollToBottomButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="btn-ghost text-xs" onClick={onClick} data-scroll-to-bottom>
      {t.scrollToBottom}
    </button>
  );
}
