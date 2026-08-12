"use client";

import { useI18n } from "@/lib/i18n/provider";
import React, { useState } from "react";

export function AgentProposalDiffCard({
  before,
  after,
  onAccept,
  onReject,
}: {
  before: string;
  after: string;
  onAccept: () => void;
  onReject: () => void;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <section
      className="space-y-2 rounded border border-edge bg-panel p-3"
      aria-label={t.agentProposalAccept}
    >
      <div className="whitespace-pre-wrap text-xs text-zinc-500 line-through">{before}</div>
      <div className="whitespace-pre-wrap rounded bg-emerald-400/10 p-2 text-sm text-emerald-100">
        {after}
      </div>
      <div className="flex gap-1">
        <button type="button" className="btn text-xs" onClick={onAccept}>
          {t.agentProposalAccept}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          onClick={() => {
            onReject();
            setDismissed(true);
          }}
        >
          {t.agentProposalReject}
        </button>
      </div>
    </section>
  );
}
