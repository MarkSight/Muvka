"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";

/**
 * A promise-based confirmation gate for destructive (re)generation that would
 * overwrite existing good content. `confirm(message)` resolves true only after
 * the user accepts; render `dialog` once in the component tree. Callers gate
 * overwrites with `if (!(await confirm(msg))) return;` and skip it entirely for
 * first-time runs so a fresh generation never prompts.
 */
export function useConfirm() {
  const [pending, setPending] = useState<{
    message: string;
    resolve: (ok: boolean) => void;
  } | null>(null);
  const confirm = (message: string) =>
    new Promise<boolean>((resolve) => setPending({ message, resolve }));
  const settle = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
  };
  const dialog = pending ? (
    <ConfirmDialog
      message={pending.message}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;
  return { confirm, dialog };
}

/** Minimal confirm overlay reused for every overwrite guard. */
export function ConfirmDialog({
  message,
  onCancel,
  onConfirm,
}: {
  message: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/70"
        onClick={onCancel}
        aria-label={t.cancel}
      />
      <div className="panel relative z-10 w-full max-w-sm space-y-4 p-4">
        <p className="text-sm text-zinc-200">{message}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onCancel}>
            {t.cancel}
          </button>
          <button type="button" className="btn" onClick={onConfirm}>
            {t.confirmAction}
          </button>
        </div>
      </div>
    </div>
  );
}
