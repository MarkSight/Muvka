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
      className="space-y-2 rounded-xl border border-edge bg-panel p-3"
      aria-label={t.agentProposalAccept}
    >
      {/* §2.4 diff singleton: `--mal-diff-*` has no Tailwind semantic name in
          tailwind.config.ts, and §2.7 forbids hex/rgb literals, so the two
          sides consume the registered token directly via inline style. */}
      <div
        className="whitespace-pre-wrap rounded-lg p-2 text-12 line-through"
        style={{ backgroundColor: "var(--mal-diff-del-bg)", color: "var(--mal-diff-del-fg)" }}
      >
        {before}
      </div>
      <div
        className="whitespace-pre-wrap rounded-lg p-2 text-14"
        style={{ backgroundColor: "var(--mal-diff-add-bg)", color: "var(--mal-diff-add-fg)" }}
      >
        {after}
      </div>
      <div className="flex gap-1">
        <button type="button" className="btn btn-sm" onClick={onAccept}>
          {t.agentProposalAccept}
        </button>
        <button
          type="button"
          className="btn-ghost btn-sm"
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
