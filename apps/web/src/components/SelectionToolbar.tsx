"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import type { RewriteScope } from "./rewriteTierPolicy";

export function SelectionToolbar({
  scope,
  onRequest,
}: {
  scope: RewriteScope;
  onRequest: (scope: Exclude<RewriteScope, "none">) => void;
}) {
  const { t } = useI18n();
  if (scope === "none") return null;
  const label =
    scope === "word"
      ? t.rewriteScopeWord
      : scope === "sentence"
        ? t.rewriteScopeSentence
        : t.rewriteScopeParagraph;
  return (
    <div
      className="flex items-center gap-1 rounded-full border border-line bg-panel p-1"
      role="toolbar"
    >
      <span className="px-1 text-10 text-zinc-500">{label}</span>
      <button
        type="button"
        className="btn-ghost px-2 py-1 text-xs"
        onClick={() => onRequest(scope)}
      >
        {t.rewriteAccept}
      </button>
    </div>
  );
}
