"use client";

import type { ConfirmFn } from "@/components/ConfirmDialog";
import { api } from "@/lib/api";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useRef } from "react";

interface BatchQuote {
  units: number;
  requestCount: number;
  credits: number | null;
  balance: number;
  models: string[];
  personal: boolean;
}

export function useStoryboardBatch(projectId: string, confirm: ConfirmFn) {
  const { t } = useI18n();
  const busy = useRef(false);
  return async (
    kind: "image" | "tts",
    ids: string[],
    model: string | null,
    overwrite: boolean,
    submit: () => Promise<unknown>,
    batch = true,
  ) => {
    if (!ids.length || busy.current) return false;
    busy.current = true;
    try {
      if (batch) {
        const quote = await api<BatchQuote>(`/api/projects/${projectId}/storyboards/quote`, {
          method: "POST",
          json: { kind, storyboardIds: ids, model },
        }).catch(() => null);
        const parts = [
          interpolateMessage(kind === "image" ? t.batchImagesSummary : t.batchAudioSummary, {
            count: ids.length,
            lines: quote?.requestCount ?? "?",
            units: quote?.units ?? "?",
            model: quote?.models?.join(", ") || model || t.batchDefaultModel,
          }),
        ];
        parts.push(
          quote?.credits != null
            ? interpolateMessage(t.batchCreditsEstimate, {
                credits: quote.credits,
                balance: quote.balance,
              })
            : t.batchPriceUnknown,
        );
        if (quote?.personal) parts.push(t.batchPersonalCharges);
        if (overwrite) parts.push(t.regenerateConfirm);
        if (!(await confirm({ title: t.batchGenerationTitle, message: parts.join(" ") })))
          return false;
      } else if (overwrite && !(await confirm(t.regenerateConfirm))) return false;
      await submit();
      return true;
    } finally {
      busy.current = false;
    }
  };
}
